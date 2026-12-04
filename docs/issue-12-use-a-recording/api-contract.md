# Contract: Use a recording (#12), with #3 and #11

Branch `feature/issue-12-use-a-recording`, from `develop`. Express server in `server/src`, React + Vite web app in
`web/src`. The project has no shared types package: server types go in `server/src/types.ts`, and the web app
mirrors them in `web/src/types.ts`. Error responses keep the existing shape `{ error: string }`.

No route needs a login: the app has none yet and is kept private (see README).

## 1. Meeting fields and statuses

`server/src/types.ts` and `web/src/types.ts`:

```ts
export type MeetingStatus =
  | 'setup' | 'roll_call' | 'recording' | 'paused'
  | 'uploaded'     // NEW: file received and checked, waiting for the user to confirm
  | 'converting'   // NEW: ffmpeg is turning the file into the microphone's format
  | 'replaying'    // NEW: the live steps are running over the converted audio
  | 'transcribing' | 'identifying' | 'awaiting_speakers' | 'drafting' | 'complete' | 'failed';

export type MeetingSource = 'microphone' | 'upload';

export interface UploadInfo {
  /** As the browser reported it. Display only: never used to build a path. Max 200 chars, control chars removed. */
  fileName: string;
  /** Declared by the first upload request. */
  totalBytes: number;
  receivedBytes: number;
  /** Set by finish, from ffprobe. */
  durationSeconds?: number;
  /** How far the live steps have got through the converted audio. */
  replayedSeconds?: number;
}

export interface MeetingMeta {
  // ...existing fields...
  /** Absent on meetings from before this change: treat as 'microphone'. */
  source?: MeetingSource;
  upload?: UploadInfo;
  /** Set when live text stopped at a spending limit during a replay. Transcript and minutes still run. */
  liveLimit?: SpendScope;
}

export type FailedStage = 'converting' | 'transcribing' | 'identifying' | 'drafting'; // 'converting' is NEW
```

## 2. Routes

### POST /api/meetings (changed)

Request adds `source?: 'upload' | 'microphone'` (default `'microphone'`). Anything else → 400. Response unchanged
(201, the meta). An upload meeting starts in `setup`.

### PUT /api/meetings/:id/upload?offset=N&total=T&name=FILE (new)

- Body: raw bytes, `Content-Type: application/octet-stream`, at most **8 MiB** per request (`UPLOAD_CHUNK_BYTES`).
  Parsed with `express.raw` on this route only.
- Requires `source === 'upload'` and status `setup`, else 409 `{ error }`.
- `total` must be 1..`UPLOAD_MAX_BYTES` (default 500 MB), else 413 `{ error }`. The first request fixes `total` and
  `name`; a later request with a different `total` → 409.
- `offset` must equal `upload.receivedBytes`, else 409 `{ error, receivedBytes }`. This is how a client resumes.
  `offset + body.length` must not exceed `total` → 413.
- Appends to `upload.src` in the meeting folder (never a name built from `name`). 200 `{ receivedBytes, totalBytes }`.

### POST /api/meetings/:id/upload/finish (new)

- Requires `receivedBytes === totalBytes > 0` and status `setup`, else 409.
- Runs `ffprobe` on the file. Accepted only if the detected container is one of: mov/mp4/m4a/3gp, mp3, wav,
  ogg, matroska/webm, flac, aac, **and** it has at least one audio stream, **and** duration is 1 s ..
  `UPLOAD_MAX_SECONDS` (default 10800 = 3 h). Otherwise 422 `{ error }` with a plain-English reason. Playlists
  and any format that can reference other files or URLs (hls, concat, etc.) are refused.
- `ffprobe`/`ffmpeg` not installed → 503 `{ error: 'ffmpeg is not installed on the server, so recordings cannot be converted.' }`.
- On success: status `uploaded`, `upload.durationSeconds` set. 200:

```ts
{ meta: MeetingMeta; maxUsd: number; blockedBy: SpendBlock | null }
```

`maxUsd` is the most the whole meeting can cost for that duration: live text over the whole recording (no roll
call) plus transcript, names and minutes, capped by the meeting and month limits, as `RetryOffer.maxUsd` is.
`blockedBy` as in `RetryOffer`.

### GET /api/meetings/:id/upload/offer (new)

Same 200 body as finish, for a meeting in `uploaded` (the confirm screen after a page reload). Other statuses → 409.

### POST /api/meetings/:id/upload/process (new)

- Body `{ consent: true }`. Missing or not exactly `true` → 400 `{ error: 'Confirm that everyone recorded agreed to it.' }`.
- Requires status `uploaded`, else 409. Two runs already going → 429 (existing `TooManyRuns`). Spending blocked → 409
  with the blocking limit named.
- Starts a run under the existing claim / slot / lease machinery and returns 200 with the meta. The run:
  1. `converting`: `ffmpeg` to 16 kHz mono s16le into `audio.pcm` (temp file, then rename). Progress in
     `meta.progress`. Deletes `upload.src` once `audio.pcm` is complete. Sets `durationSeconds`.
  2. `replaying`: feeds `audio.pcm` through the same live code a microphone meeting uses (live text + summaries),
     **without roll call** (`rollCallEndedAt` stays unset, no roll-call model calls). As fast as the model answers:
     each live chunk waits for the previous chunk's transcription. Live chunk sizes as for a live meeting
     (`liveChunkBytes`). Writes `live.jsonl`/`digest.jsonl` exactly as a live meeting does, and
     `upload.replayedSeconds` plus `progress` ("Reading through the recording: 34 of 120 min") at least every
     10 seconds. A live spending limit sets `liveLimit` and skips the rest of the live steps; it is not a failure.
     A failed live call is skipped, as in a live meeting.
  3. Then the existing transcription → names → minutes path, exactly as after Stop.
- Failure while converting → `failed`, `failedStage: 'converting'`. Try again (`POST /retry`) re-runs the
  conversion if `upload.src` still exists, then goes straight to transcription (no second replay: it would pay for
  live text twice); if `upload.src` is gone, the retry is not possible and the reason says to upload the file again.
- Interrupted during `replaying` (restart, cold start): resumes at transcription, never replays again.
  `STAGE_OF_STATUS` maps `replaying` → `transcribing` and `converting` → `converting`.

### GET /api/meetings/:id (changed)

Unchanged shape. `live` and `digest` fill in during a replay; the web app polls this every 2 s while the status is
`converting` or `replaying`.

### DELETE /api/meetings/:id (changed)

Also removes `upload.src`.

### GET /api/meetings/:id/clip?at= (changed, #11)

If `at` is inside a saved transcript segment, or within 1 s of one, serve from `segment.start - 1` to
`segment.end + 1`, at most 30 s from the start. Otherwise ±6 s as now. `pad` stays accepted.

## 3. Transcript timing (#11)

New `server/src/align.ts`, applied in `buildTranscript` before the transcript is returned, on every route that
has the audio locally (single pass, inline, segmented); the archived-only route is left as it is.

1. Speech activity from the PCM, streamed (never the whole file in memory): RMS per 100 ms, threshold relative to
   the recording's own level.
2. Fit: map the transcript's first start and last end onto the first and last speech in the audio the call
   covered (the whole file, or the segment's window), scaling linearly in between. Skipped when the implied scale is
   outside 0.8–1.25.
3. Snap: move each segment start to the nearest speech onset, and each end to the nearest speech offset, within
   1.5 s. Starts stay in order, and start < end.

Acceptance: synthetic audio of tone bursts separated by silences, with a transcript whose times are stretched 7%
and shifted 3 s, comes back with every boundary within 0.5 s of the truth.

## 4. Configuration and #3

- `UPLOAD_MAX_BYTES` (default 500000000), `UPLOAD_MAX_SECONDS` (default 10800), `FFMPEG_PATH` (default `ffmpeg`),
  `FFPROBE_PATH` (default `ffprobe`). In `config.ts` and `.env.example`.
- #3: `npm run dev` and `npm run check` read `.env` from the repo root, and still from `server/.env`. Values already
  in the environment win; where both files set a value, the root file wins. `check.mjs` loads it before it checks
  `GOOGLE_CLOUD_PROJECT`.
- Dockerfile runtime stage installs `ffmpeg` (`--no-install-recommends`).

## 5. ffmpeg safety

`spawn` with an argument array, never a shell. `-nostdin`, `-protocol_whitelist file`, the input format passed
explicitly with `-f` (the one ffprobe detected and the allowlist accepted), `-vn`, a time limit that kills the
process, and an output size cap of `UPLOAD_MAX_SECONDS` × 32000 bytes. The uploaded name never reaches a path or an
argument.

## 6. Web

- Setup: a choice between **Record now** and **Use a recording**. Use a recording keeps the meeting details form
  and adds a file picker (`audio/*` plus .m4a .mp3 .wav .aac .ogg .webm .flac). The roll call parts of setup are
  hidden for an upload.
- Upload: 8 MiB pieces with `PUT`, progress bar (MB and %), each piece retried up to 3 times; on a 409 with
  `receivedBytes` it continues from there. After a page reload, a meeting in `setup` with part of an upload asks for
  the same file again and continues if the size matches.
- Confirm (status `uploaded`): length, "AI cost: at most $X (estimated)", the blocking limit if any, and a
  checkbox "Everyone in this recording agreed to it being recorded and turned into minutes." **Process recording**
  is disabled until ticked.
- Processing (`converting`, `replaying`): the step, a progress bar from `replayedSeconds / durationSeconds`, and the
  live text and summary blocks as they arrive, by polling. With `liveLimit` set: "Live text stopped at the <limit>
  limit. The transcript and minutes still run."
- After that the existing screens, unchanged. Home list: uploaded meetings get a small "Uploaded" label.

## 7. Revision after testing (BUG-1, BUG-2)

Tests found that ffprobe's length is not reliable: a webm recorded in a browser has none (refused), and a VBR mp3
without a Xing header reported 33.8 s for 120 s of audio (priced for 34 s, charged for 120 s; and a file that
decodes past the limit was cut silently by `-t`). So the price must come from the converted audio, not the probe:

- **finish** checks the container with ffprobe as before (format allowlist, an audio stream; a missing duration is
  no longer a refusal), then answers **202** with the meta in status `converting` and converts in the background
  (free: no model call, no run slot needed beyond the existing claim). When `audio.pcm` is complete it sets
  `durationSeconds` and `upload.durationSeconds` from the PCM's real length and status `uploaded`, then deletes
  `upload.src`. A recording that decodes to more than `UPLOAD_MAX_SECONDS` is refused with a message giving the
  limit, never cut.
- The confirm screen's offer (`GET /upload/offer`) therefore prices the real length.
- **process** goes straight to `replaying` → transcription. `failedStage: 'converting'` now only arises before
  consent: Try again re-converts and returns to `uploaded`; it never starts a paid step.
- An interrupted conversion (restart) converts again from `upload.src` and returns to `uploaded`.
- Stale `audio.pcm.*.tmp` files in the meeting folder are removed when a conversion starts.
- `UPLOAD_MAX_SECONDS` default raised to 14400 (4 h), once #4 lets a bucket transcribe that much.
- Web: after finish answers 202, the app polls the meeting (status `converting` shows the Processing screen with an
  indeterminate bar) and moves to the confirm screen when the status becomes `uploaded`.
