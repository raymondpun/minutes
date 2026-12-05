# Contract: deleted meetings stay deleted (#9), abandoned uploads are cleared (#13)

**Created by:** Orchestrator
**Date:** 2026-12-05
**Status:** Final

## Overview

**#9.** Deleting a meeting removes everything stored for it, both on this server and in the bucket.
Nothing brings the meeting back: not a cold start, not opening its link, not automatic resume, and
not a pipeline stage that was still running when the delete happened. No paid model call is made
for it after the delete.

**#13.** An upload that has sat untouched for `UPLOAD_ABANDON_HOURS` has its large local files
removed by a sweep, which runs at start-up and every hour. The meeting itself stays.

The debugger reproduced #9 on 6cb47d4 as 7 failing checks in section 10b of
`server/scripts/spend.mjs` (commit 70c2462 on this branch). All 7 must pass. None of them may be
weakened.

## Shared types

No new shared types. The server is plain TypeScript in `server/src`; `src/types/` does not apply.
The new config field goes in `server/src/config.ts`:

```ts
/** Hours an upload may sit untouched before the sweep clears its files. 0 = never. */
uploadAbandonHours: number   // env UPLOAD_ABANDON_HOURS, default 24; unreadable or negative → 24
```

## API

### DELETE /api/meetings/:id (changed behaviour, same shape)

**Response 200:** `{ ok: true }`, the same as today.

**Response 503:** `{ error: string }` (the existing `HttpError` → `{ error }` path). This is sent
only when a bucket is configured and the tombstone could not be written. The local folder is then
left untouched, so the meeting still exists and the person can try again. The web app already
shows a failed request's `error`.

The steps happen in this order:

1. Add the id to an in-process set of deleted ids in `store`. Do this first, so that every writer
   already in flight sees it (see the guards below).
2. With a bucket, write the tombstone `deleted/<id>`, a small JSON object holding `{ deletedAt }`.
   It sits outside `meetings/`, so a prefix delete cannot remove it. The lifecycle rule matches
   only `audio.wav` suffixes, so it never expires the tombstone. If the write fails, remove the id
   from the set and answer 503.
3. Delete the local folder (`store.deleteMeeting`).
4. With a bucket, delete every object under `meetings/<id>/`: list them with `listUnder`, then
   delete each with `ignoreNotFound`. This covers the documents, `audio.wav`, `pieces/` and
   `transcript-pieces/`. Log a failure here, but do not fail the request: the tombstone already
   keeps the meeting deleted.
5. Do the same for local transcript pieces (`discardTranscriptPieces`), as today.

### DELETE /api/meetings/:id/audio

Unchanged.

## Guards that respect a deleted meeting

The **deleted set** lives in this process. The **tombstone** lives in the bucket. Both mean
"deleted".

| Place | Guard |
|---|---|
| `gcs.restoreIndex` (boot) | List `deleted/` once. Skip each `meetings/<id>/meta.json` whose id has a tombstone, and add those ids to the deleted set. The boot resume loop therefore never sees them |
| `gcs.restoreMeeting` (every call site in index.ts) | If the id is in the deleted set, or a tombstone exists for it, restore nothing and create no folder. The routes then 404 as for an unknown id |
| `resumeIfStalled` / `resumeDecision` | Never resume an id in the deleted set |
| `archive` / `archiveNow`, `restoreDocs` / `restoreStrict`, `uploadWav` / `uploadAudioFromFile`, `saveTranscriptPiece` | No-op for an id in the deleted set. Put each check in the gcs layer function itself, so every caller is covered |
| `store.writeTranscriptPiece` (its `mkdir`), and any other local writer that creates the meeting folder | Must not recreate the folder of a deleted id |
| `recordFailure` and the pipeline's failure paths | Return early for a deleted id. Never restore and never mark it complete |
| `generate()` / `generateJson()` (paid calls) | Refuse a call tagged with a deleted meeting's id before it reserves or sends anything. Throw an error that the pipeline treats as "meeting deleted", not as a failure to record or retry. Use the existing tag the ledger already receives |

Without a bucket, the deleted set and the local folder delete are the whole fix. The set is not
persisted: after a restart without a bucket the folder is gone, so nothing can come back.

## Sweep for abandoned uploads (#13)

**Decision: a sweep.** The alternative, cleaning up when an upload is abandoned or replaced, was
rejected. Walking away, the client's abort, never confirming and starting a new meeting for the
same file all reach the server as nothing at all (`Upload.tsx:84-86`, `upload.ts:247-267`). There
is no event to clean up on.

- **When:** once at start-up, after `restoreIndex`, then every hour on an `unref()`'d timer. The
  timer does not run when `uploadAbandonHours` is 0.
- **Never touch a meeting** that has any of these:
  - a status in `STAGE_OF_STATUS` (converting, replaying, transcribing, identifying, drafting);
  - a status in `RECORDING_STATUSES`;
  - an entry in `running`;
  - an active `uploadQueues` entry;
  - a lease held elsewhere;
  - an id in the deleted set.

  Re-read the meta just before acting.
- **"Untouched":** the file's mtime, and the meeting's last update, are both older than
  `uploadAbandonHours`.
- **`setup` or `failed` (at the converting stage) with `upload.src`:**
  - delete `upload.src`;
  - reset through the existing `startAgain(id, why)` path (`upload.ts:247`), with a new message
    such as "This upload was left unfinished for over N hours, so the part received was removed.
    Choose the same file again to upload it.";
  - run the whole thing inside the meeting's upload queue, so it cannot interleave with a piece
    being written.
- **`uploaded` with a local `audio.pcm`:** delete the local `audio.pcm` only when a bucket is
  configured and `gcs.audioMatchesFile` (`gcs.ts:275`) confirms the bucket copy. The status stays
  `uploaded`, and processing fetches the audio back from the bucket (`upload.ts:584-587`). With no
  bucket, or when the copy is unconfirmed or the check errors, leave the file alone.
- Log one line for each file removed. A failure for one meeting must not stop the sweep.

## Test expectations

- Section 10b of `spend.mjs`: all 7 checks pass.
- Extra #9 checks:
  - DELETE answers 503 and keeps the meeting when the tombstone write fails;
  - DELETE with no bucket still works;
  - a transcript piece saved after the delete does not recreate the folder or the bucket object.
- #13 checks (in `upload.mjs` or `spend.mjs`, whichever has the fixtures):
  - a stale `setup` upload goes back to setup with `receivedBytes` 0 and the message, and
    `upload.src` is gone;
  - a fresh one is untouched;
  - an `uploaded` meeting's `audio.pcm` is removed only with a confirmed bucket copy, and is kept
    with no bucket and with a mismatched copy;
  - converting, processing and recording meetings are untouched even when stale;
  - `UPLOAD_ABANDON_HOURS=0` disables the sweep;
  - after the sweep, processing an `uploaded` meeting fetches the audio from the bucket.
- Everything runs with `cd server && env -u GCS_BUCKET npm test`: no network, no paid calls.

## Security notes

- No new route and no new input. `:id` is already validated by the existing meeting-id checks, and
  the tombstone key is built from that validated id only.
- The tombstone holds no personal data, only the id and a timestamp.

## Open questions

- Should a GET of a deleted id answer 404 or 410? → **404**, the same as an unknown id. Nothing in
  the web app distinguishes them.
