# Contract: recordings survive interruptions (#27), live text stays bounded in an outage (#22)

**Created by:** Orchestrator
**Date:** 2026-12-06
**Status:** Final

#7 (outdated docs) is already done on this branch (b33e60c) and is not part of this contract.

## Failing tests that must pass, unweakened

- **#27:** `web/scripts/recorder-interruptions.test.mjs` (6b402f2). It drives the real
  `web/src/lib/recorder.ts` under plain Node 24 with fake browser objects. The one exception is the
  page-hidden case, which changes by decision D2 below. The new hidden checks must be at least as
  strict as the old ones.
- **#22:** `server/scripts/spend.mjs` section `9b` (60a533b): three checks, covering memory held
  during a 1 h outage, `idle()` not waiting for a backlog, and nothing left queued after the socket
  closes.

## Decisions made by the orchestrator

The owner can reverse any of these. Each is listed in the PR.

- **D1. Mute and suspend keep the mic.**
  - On `muted`, `suspended` or `interrupted`, the recorder keeps its capture graph and the mic, so
    it can see the cause clear.
  - When the cause clears and the AudioContext is `running`, recording continues by itself.
  - Otherwise the person taps **Continue recording** once.
  - `ended` and `stalled` release everything, exactly like Pause. One tap goes through the existing
    resume path, which asks for the mic again.
- **D2. The page going hidden does not pause by itself.**
  - On Android, capture keeps working in the background, so pausing then would stop a good
    recording every time the chair switched apps.
  - On iPhone, a hidden page whose capture stops is caught by `statechange`, `mute` or the
    watchdog. The watchdog also runs a check at once when the page becomes visible again.
  - The recorder reports hidden and visible to the app as a notice: `onVisibility(hidden)`. It
    keeps passing audio while hidden.
  - The test's hidden case changes to:
    - hidden with frames still arriving: no `onInterrupted`, and audio keeps reaching `onAudio`;
    - hidden with frames stopped: `onInterrupted('stalled')`, at the latest when the page is
      visible again, or after about 3 s if timers run.
- **D3. Two attempts for each live chunk**, not 4. At most one chunk waits behind the one in flight.
- **D4. Dropped live text is not saved** in `live.jsonl`. The person sees a gap line in the live
  view. Nothing changes for the timestamp code that reads `live.jsonl`.
- **D5. A gap in the recording shows wherever the transcript is shown or exported, and the minutes
  prompt is told about it.** The data already exists in `meta.pauses`; nothing reads it today.
- **D6. A small on-screen event log behind `?debug=1`** on the recording screen. It is for the
  owner's checks on a phone, and is off by default.

Deferred, with filed issues:
- a request timeout for live calls;
- the upload replay stopping its live calls after repeated failures;
- booking ambiguous failures at full cost;
- a closed tab stranding a recording meeting;
- the uplink dropping its oldest audio without a word after 5 minutes queued;
- the server's "Failed to save audio" message being ignored by the client.

## Shared types

There is no `src/types/` folder. The server and web keep parallel copies in `server/src/types.ts`
and `web/src/types.ts`, and both must change identically.

```ts
/** Why capture stopped. 'hidden' is a notice only (D2) and never a pause reason. */
export type InterruptionReason = 'ended' | 'muted' | 'suspended' | 'interrupted' | 'stalled';
export type PauseReason = 'manual' | InterruptionReason;

// MeetingMeta.pauses, extended. Every new field is optional, so old meta.json files still load.
pauses: Array<{
  at: number;                 // recording-seconds where capture stopped (unchanged)
  label?: string;             // unchanged, unused
  reason?: PauseReason;       // absent on old entries = 'manual'
  pausedAt?: string;          // ISO wall time of the pause
  resumedAt?: string;         // ISO wall time of the resume; absent while paused, or if the meeting ended paused
  resumeTo?: 'recording' | 'roll_call'; // the phase to return to
}>;

// Live socket server → client, added to the existing union in web/src/types.ts:
| { type: 'live_gap'; start: number; end: number }   // recording-seconds with no live text
```

## API

### POST /api/meetings/:id/pause (changed)

**Request body (optional):** `{ reason?: PauseReason }`. A missing, empty or invalid body means
`'manual'`. An unknown string is not an error, but is never stored as is: it is stored as
`'manual'`.

**Allowed from** `recording` or `roll_call`, as today.
- It sets `status: 'paused'`.
- It appends `{ at, reason, pausedAt, resumeTo }`, where `resumeTo` is the status it paused from.

**Safe to repeat.** When the meeting is already `paused`, it answers 200 with the meta and adds no
entry. Any other status answers 409, as today.

**Response:** as today, the updated meta.

### POST /api/meetings/:id/resume (changed)

**Allowed from** `paused`.
- It sets `status` to the last entry's `resumeTo`. If that is missing, the status is
  `'recording'`.
- It sets `resumedAt` on the last entry.
- When the meeting returns to `roll_call`, the live session must treat the roll call as still
  running. Check `live-session.ts` around the roll-call state.

**Safe to repeat.** When the meeting is already `recording` or `roll_call`, it answers 200 with the
meta and changes nothing. Any other status answers 409.

### Live socket: `live_gap` (new event)

Sent once for each live chunk whose text will never come:
- after its last attempt fails;
- or when it is dropped, because a newer chunk replaced it while it waited (D3).

`start` and `end` are that chunk's recording-seconds. The client merges gaps that touch or overlap
into one line.

## Server behaviour (backend)

**#22, in `server/src/live-session.ts` and `server/src/gemini.ts`:**
- One live call in flight, and at most one chunk waiting.
  - A newer chunk replaces the waiting one.
  - The replaced chunk is reported with `live_gap`, and its audio is released.
- A `close()` (or an extended `discardPending()`) drops the waiting chunk and stops anything later
  from queuing. Call it when the socket closes (`index.ts`, the close handler) and anywhere else a
  live session is abandoned.
  - The call in flight may finish, but must not retry after close.
  - A reconnect's new session must not run alongside the old one's backlog.
- `generate()` takes a `maxAttempts` option, and live calls pass 2. Every other caller keeps
  today's 4.
  - `estimate.ts` `liveReplayCeiling` uses the live attempt count, not `MAX_ATTEMPTS`.
  - Update the ceiling checks in `pipeline.mjs` and `upload.mjs` to match.
- The upload replay paces itself and must keep working: one chunk at a time, waiting for each.

**#27, in `server/src/index.ts` and the pipeline:**
- **Pause and resume:** implement the routes as above.
- **The roll call:** a pause during it, then a resume, returns to the roll call.
  `rollCallEndedAt` must still be set correctly when it ends.
- **Gap rows in the transcript:** wherever the transcript is rendered to text for a person, insert
  a row at each pause's `at`, read from `meta.pauses`. Check `pipeline/docx.ts`, `minutes.md`
  rendering and any transcript export.
  - **Wording:** `Not recorded: <HH:MM>–<HH:MM> (<n> min) — <cause>`, using local wall times when
    `pausedAt` and `resumedAt` exist. Otherwise: `Recording paused here`.
  - **Causes:**
    - `manual`: "paused";
    - `muted`, `suspended` and `interrupted`: "the microphone was taken, probably by a call";
    - `ended`: "the microphone stopped";
    - `stalled`: "no sound reached the app".
  - `transcript.json`'s shape does not change.
- **The minutes prompt:** when the meeting has pauses, the drafting input gets one plain line per
  gap, such as "The recording was paused at 12:40 into the recording for about 4 minutes (the
  microphone was taken, probably by a call). Nothing said then was recorded." This keeps the
  minutes from presenting a splice as one continuous discussion. Do not change anything else in
  the prompt.

## Client behaviour (frontend)

**`web/src/lib/recorder.ts`:** meet the test's contract, with D2 applied.
- Track `ended` → `onInterrupted('ended')`, which replaces today's `onError`.
- Track `mute` and `unmute`.
- The context's `statechange`. Cast `ctx.state as string` to see `'interrupted'`.
- `visibilitychange` → `onVisibility`.
- A 1 s watchdog that reports `'stalled'` after more than 3 s without a frame. It uses
  `setInterval` and `Date.now`.
- On an interruption:
  1. first pass on everything actually captured: flush the worklet and the partial second, as
     `stop()` does;
  2. then pass nothing until restored.
- Add `resumeContext(): Promise<boolean>` to the handle, for the one-tap path.
- `stop()` clears the watchdog and removes every listener.
- Any new module is imported with its `.ts` extension and uses only syntax Node can strip.

**`web/src/App.tsx`:**
- **Pausing:**
  - One pause core serves both the Pause button (`'manual'`) and an interruption (its reason).
  - Guard it against re-entry.
  - Retry the pause request until it succeeds, or the person acts.
  - Remember the phase the meeting paused from.
  - Call `navigator.vibrate?.(200)` when the pause is automatic.
- **Resuming:**
  - D1's auto-continue: on `onRestored`, if the context is `running`.
  - The one-tap **Continue recording**: `resumeContext()`, falling back to the full resume path.
  - Return to the remembered phase.
- **One recorder-callbacks factory** for both places that start a recorder.
- **The clock** counts audio captured (bytes passed on ÷ 32,000), not wall time. This also ends the
  flicker between wall time and `chunk_ack`.
- **If the mic is still in use** when the person taps Continue (`NotReadableError`), say: "The
  microphone is still in use. Finish the call, then tap Continue recording."
- **The wake-lock warning** follows the lock's real state. The lock is also tried again after a
  failed first attempt.

**`web/src/screens/Recording.tsx`:**
- **The paused screen** gets `role="alert"` and a headline for each reason:
  - muted, suspended or interrupted: "Recording paused: the phone's microphone was taken, probably
    by a call."
  - ended: "Recording paused: the microphone stopped. Another app may have taken it, or a headset
    was disconnected."
  - stalled: "Recording paused: no sound has reached the app for a few seconds."
  - manual: today's wording.
- **Under each automatic headline:** "Everything up to {mm:ss} is saved. Nothing is being recorded
  now." Then a **Continue recording** button.
- **After an automatic pause ends:** a banner saying "Recording continued. About {n} min were not
  recorded."
- **The live feed** gets a gap line at the pause, and merged `live_gap` lines, for example: "No live
  text for 12:00–13:00: the AI service isn't answering. Recording continues, and the full transcript
  is made from the recording when you stop."
- **The roll-call phase** gets a Pause button.
- **`?debug=1`:** shows the last 30 recorder events with times: track events, context states,
  visibility, watchdog, pause and resume requests.

**`web/src/screens/Preflight.tsx`:**
- On every phone: "Turn on Do Not Disturb or a Focus mode on this phone. A call can take the
  microphone."
- On iPhone, add: "On iPhone a call stops the recording until you come back to this page."

**Transcript view** (`MinutesView.tsx`, or wherever the transcript is listed): the same gap rows as
on the server, read from `meta.pauses`.

## Tests (test-engineer)

- **The web tests run in CI:**
  - add `web/package.json` `"test": "node --test 'scripts/*.test.mjs'"`;
  - change the root `"test"` to run the server tests, then the web tests;
  - both must pass in `npm test` at the repo root.
- **Server checks**, in the existing `check()` style, in the scripts that already have the
  fixtures:
  - pause with each reason, and an invalid one;
  - pause when already paused, and resume when already recording: 200, no new entry;
  - resume back to `roll_call`, then the roll call ending sets `rollCallEndedAt`;
  - gap rows in each transcript rendering;
  - the gap line in the minutes prompt input, checked through the stubbed generator's captured
    prompt;
  - a `live_gap` for a failed chunk and for a replaced one;
  - `close()` stopping a retry;
  - live calls use 2 attempts;
  - the replay ceiling.
- **Web checks** (plain Node, fakes):
  - the recorder cases above;
  - every pure helper the frontend adds, such as gap merging, the clock from bytes and the gap
    wording.
- No network, and no paid calls. `cd server && env -u GCS_BUCKET npm test` and
  `npm -w web run build` must pass.

## Security notes

- `reason` is checked against a fixed list, and nothing from the request body is stored verbatim.
- No new route.
- `?debug=1` shows only event names and times: no audio, no transcript text, no ids beyond what
  the page already shows.

---

## Revision 2 (after the first code and security review)

Each change answers a review finding. Where it differs from the sections above, this section wins.

### R1. The pause the meeting ended in is not a gap (code review SF1)
- **Recorder:**
  - After an interruption, pass on only the **first** flush answer from the worklet. Drop any later
    flush answers while the gate is shut, and skip asking for the tail in `stop()` when the gate is
    shut.
  - Before `resumeContext()` opens the gate, tell the worklet to drop what it buffered while gated
    (a `'drop'` message).
  - Nothing captured after an interruption may reach `onAudio` before the resume.
- **Gap rules, identical in `server/src/pauses.ts` `gapsIn` and `web/src/lib/gaps.ts` `pauseRows`:**
  - Also leave out the final pause when it has `pausedAt` but no `resumedAt`. In the new format,
    that can only be the pause the meeting ended in.
  - Keep the `at >= durationSeconds` rule for old `{at}` entries.

### R2. No wall-clock times in gap rows (code review SF2; time zones filed as #33)
- **Both copies,** with identical wording:
  - `Not recorded for about <n> min — <cause>` when `pausedAt` and `resumedAt` give a valid span,
    where `n = max(1, round(minutes))`;
  - otherwise `Recording paused here`.
  - The row's position in the recording, already shown by the transcript, says where the gap is.
  - Cause wording is unchanged.
- **The minutes prompt line** already uses the position in the recording, not a clock time. Keep
  it.

### R3. A pause the server never heard about is recorded on resume (code review SF3)
- **`POST /resume`** accepts an optional body: `{ pause?: { reason: PauseReason, pausedAt: string } }`.
- **When the meeting is still `recording` or `roll_call`:** if `pause` is present, the server
  appends `{ at: recordedSeconds, reason, pausedAt, resumedAt: now, resumeTo: <current status> }`
  and answers 200.
  - `reason`: validated as for `/pause`. Anything invalid becomes `'manual'`.
  - `pausedAt`: parsed as a date. Anything unparseable, later than now, or earlier than the
    meeting's creation is clamped into that range. It is stored as the server's own
    `toISOString()`, never as the client's string.
  - With no `pause` in the body, today's behaviour is unchanged: 200 and nothing changes.
- **When the meeting is `paused`:** behaviour is unchanged, and any `pause` in the body is ignored.
- **The client:**
  - A tap still stops the pause retries.
  - If no pause attempt has succeeded, the client sends `/resume` with that `pause`, so the gap is
    kept.
  - This replaces "retry until the person acts" as the way a missed pause is recorded.

### R4. Pauses are bounded (security finding 1)
- **Merging:** if the last entry's `at` equals the new pause's `at` (no audio since), reuse that
  entry instead of appending:
  - update its `reason`;
  - keep its first `pausedAt`;
  - clear its `resumedAt`.

  The same rule applies to R3's appended entry: when its `at` equals the last entry's `at`, the
  last entry gets the new `resumedAt`.
- **Hard cap of 200 entries:** past it, the new pause folds into the last entry. A pause is never
  refused, because refusing one would stop a real recording from pausing.
- **The minutes prompt** gets at most 50 gap lines, then one line: `…and <K> further pauses.`

### R5. Small fixes
- **Recorder:** a new recorder whose track is already `muted` reports `interrupt('muted')` at once
  (code review SF4).
- **Watchdog:**
  - report `stalled` only after two checks in a row see no frame;
  - run the check on becoming visible again with `setTimeout(check, 0)`, so worklet messages
    already waiting are handled first.
- **Pause controller:** a `roll_call_ended` that arrives while a resume is in flight is applied
  after the phase is set.
- **Live session:**
  - `hold()` and `reached()` start with `if (closed) return;` (security finding 2);
  - the upload replay uses `MAX_ATTEMPTS` for its live calls, through an option on the live
    session, because the replay waits for each chunk and is not in a hurry;
  - live meetings keep 2 attempts;
  - `liveReplayCeiling` follows the replay's attempt count.
- **The `spend.mjs` 9c check** "after close(), the call out is not retried" fails by name within a
  few seconds instead of hanging (code review SF5).
- **The root `package.json` `engines`:** `>=22.18`.
- **`Recording.tsx`:** move `DebugLog` and `Notices` into `web/src/components/`.
- **`/pause` with malformed JSON** keeps Express's 400. The client never sends it, and this
  replaces the earlier "invalid body means manual" wording for unparseable JSON.

---

## Revision 3 (after the second code and security review)

Where it differs from the sections above, this section wins.

### R6. Each pause has an id, so a late or repeated report of it is recognised (code review 2, SF1 and SF2)

- **The client makes an id for each pause it starts:** 16 random characters from `[A-Za-z0-9_-]`,
  using `crypto.getRandomValues`.
  - It sends the id as `{ reason, pauseId }` on `/pause`, and as `{ pause: { reason, pausedAt, pauseId } }`
    on `/resume`.
  - It reuses that id for every retry, and for every report of the same pause.
- **The server accepts `pauseId`** only if it matches `^[A-Za-z0-9_-]{8,40}$`; otherwise it is
  ignored, as if absent. A valid one is stored as `id` on the entry. It is never rendered, sent to
  the model, or shown.
  - **On `/pause`:** if an entry with that id already exists, answer 200 with the meta unchanged.
    That covers a late `/pause` after a `/resume` that reported it, and a retry.
  - **On `/resume`:** if the reported pause's id already exists, add nothing, and resume or no-op as
    usual. That covers a resume carrying a missed pause that is sent twice.
  - A merge (R4, or a fold at the cap) keeps the existing entry's `id` when it has one; otherwise it
    takes the new one.
  - **Every merged id is kept:** the entry's `ids` holds the ids of the other pauses merged into it,
    each once and never its own `id`, at most 8 (the oldest dropped beyond that). "Already exists"
    above means an entry's `id` or one of its `ids`. Without this, a late `/pause` or a repeated
    `/resume` carrying the merged-away id would pause again or add a second entry.
- **Types,** in both copies: `Pause` gains `id?: string` and `ids?: string[]` (type only on the web).
- **Client:** in the catch of the pause request, when the token has changed (the person continued
  or ended) and the error is not a 4xx refusal, take the same path as a success that lands after a
  resume: once the resume task settles, send a resume if the screen is not paused. A resume with no
  body is a no-op on a meeting that is recording.

### R7. Clamping a reported pause (code review 2 SF1, security I1)
- The lower bound is the later of the meeting's `createdAt` and the last entry's `resumedAt`.
- If a last entry exists but its `resumedAt` cannot be used, that entry's `pausedAt` takes its place
  as the bound, when it can be used.
- A time cannot be used when it is missing, unparseable, or later than now.
- If no bound at all can be used, the reported entry gets no `pausedAt`, so it reads "Recording
  paused here". It is not set to now.
- With a bound, an unparseable reported time is now, and a time after now is now.

### R8. Folding past the cap (code review 2 suggestion, security I2)
- When a pause folds into the last entry at a **different** `at` (only possible at the cap), drop
  that entry's `pausedAt` and `resumedAt`, so it reads "Recording paused here" instead of
  overstating the time lost.
- A fold at the same `at` (R4) is unchanged.

### R9. Web details (code review 2 suggestions)
- **The live feed** merges a gap at the same position as the last gap, matching the server's R4.
- **Recorder, `'drop'`:** use an epoch instead of relying on message order.
  - The main thread sends `{ drop: epoch }`, and the worklet tags every frame and flush answer with
    its current epoch.
  - The main thread passes on only frames carrying the current epoch.
  - No acknowledgement is needed.
- **Remove the redundant `tailAwaited = false`** in `resumeContext()`.

Splitting `recorder.ts` and `pauseController.ts` is left to #26.
