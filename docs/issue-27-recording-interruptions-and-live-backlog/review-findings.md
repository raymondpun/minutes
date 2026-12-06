# Review Findings: recordings survive interruptions (#27), live text stays bounded (#22), docs (#7)

The code reviewer and the security reviewer ran together in three rounds:

| Round | Commit reviewed | Code review | Security review |
|---|---|---|---|
| 1 | 15e1df9 | Approve, with 5 Should Fix | Conditionally approved, with 2 Low and 2 Informational |
| 2 | 3b75ac0, fixes only | Approve, with 2 Should Fix | Approved, with 2 Informational |
| 3 | c260032, fixes only | Approve, nothing to fix | Approved, with 2 Low and 1 Informational |

Every report quoted real `file:line` from the commit it reviewed, so none of them reviewed the wrong
base. Each round's full suite exited 0.

Before the reviews, the test engineer's round found 4 problems. They are listed at the end.

## Code Review

### 🔴 Must Fix
None in any round.

### 🟡 Should Fix

**Round 1**

- **SF1. Ending the meeting while paused left a false gap.**
  - What happened:
    - The worklet kept buffering while the gate was shut.
    - `stop()` after a mute then passed up to about 256 ms of audio captured after the
      interruption.
    - So `durationSeconds > at`, and the pause the meeting ended in showed as "Recording paused
      here", with a line in the minutes prompt.
  - Fixed in contract R1:
    - only the first flush answer passes;
    - `stop()` does not ask for the tail while gated;
    - the worklet is told to `'drop'`;
    - an unresumed last pause that has `pausedAt` is left out, on both the server and the web side.
  - Commits: 69fd9ff, c01a4d9, 42fbc00.
- **SF2. Gap rows showed wall-clock times in the server's time zone (UTC on Cloud Run) and the
  phone's zone, so the two disagreed.**
  - Fixed in R2: rows now say how long, with no clock times.
  - Commits: c01a4d9, 42fbc00.
  - The same UTC problem in the meeting's start and end times is filed as #33.
- **SF3. Tapping Continue before the server heard about the pause lost the gap.**
  - Fixed in R3: `/resume` carries a missed pause, which the server records.
  - Commits: 8923397, 3b75ac0.
- **SF4. A new recorder whose track was already muted went unnoticed.**
  - Fixed in R5. Commit: 69fd9ff.
- **SF5. The `spend.mjs` check "close() stops a retry" hung on regression instead of failing.**
  - Fixed in R5: it now fails by name in seconds. Commit: 78c03d2.

**Round 2**

- **SF1. A second resume carrying the same missed pause added an overlapping gap.**
  - Fixed in R6 (pause ids: f7177a6, e110d52) and R7 (the lower bound is the last resume: 0f28e3d).
  - Proven fixed by experiment in round 3.
- **SF2. A late `/pause` after the resume that reported it left a false gap. If its answer was lost,
  the server stayed paused while the phone recorded.**
  - Fixed in R6:
    - the server answers 200 with no change for a known id;
    - the client resumes after a lost answer (f7177a6, e110d52).
  - Proven fixed by experiment in round 3.

### 🟢 Suggestions

**Round 1**

- **The upload replay used 2 live attempts.**
  - The replay waits for each chunk and is not in a hurry, so it should keep 4.
  - Fixed: `REPLAY_LIVE_ATTEMPTS`, with the ceiling following it (78c03d2).
- **A roll call that ended while a resume was in flight.**
  - Fixed: the controller applies it after the phase is set (8923397).
- **`close()` did not guard `hold()` and `reached()`.**
  - Fixed: both now start with `if (closed) return;` (78c03d2).
- **Main-thread jank could look like a stall.**
  - Fixed:
    - the watchdog needs two quiet checks in a row;
    - the visible-again check runs with `setTimeout(0)`.
- **The clock counts only this page's bytes.**
  - If `/start` failed after audio was sent, gap positions are off by that amount.
  - Accepted as an edge case: it needs a failed start after audio was sent.
- **Malformed JSON on `/pause` gets a 400.**
  - Kept: the client never sends it. The contract wording was corrected in Revision 2.
- **File sizes.**
  - `DebugLog` and `Notices` moved to `web/src/components/` (22b707b).
  - Splitting `recorder.ts` and `pauseController.ts` is left to #26 (comment added there).
- **The gap wording is duplicated on the server and the web side.**
  - Kept. `gaps-parity.test.mjs` guards it, and the round-2 fuzz of 200,000 inputs found 0
    differences.
- **The root `engines` field said `>=20`.**
  - Fixed: it is now `>=22.18`, because the web tests need Node's type stripping (cd4cf49).
- **`FFPROBE_PATH` and `CORS_ORIGINS` are missing from the "not passed" list.**
  - Fixed in the docs commit.

**Round 2**

- **The `'drop'` race: stale frames posted before the drop could pass after the gate opened.**
  - Fixed in R9: an epoch tag on every frame. A test now delivers stale frames after the gate
    opens (69b18ed).
- **Folding past the cap overstated the time lost.**
  - Fixed in R8: wall times are dropped on a fold at a different position (c260032).
- **The live feed did not merge gaps at the same position.**
  - Fixed in R9 (`addPause`, 67c888e).
- **A missed pause is placed by the server's position at the time of the resume.**
  - The gap row can therefore sit 1–2 s early.
  - Accepted as a limit of the design.
- **A redundant `tailAwaited = false`.**
  - Removed (69b18ed).

**Round 3**

- **A merge kept only the first pause id.**
  - Fixed: merged entries keep every id (`ids`, 30ba9fb). This was also security round 3, L1.
- **File sizes.**
  - Left to #26.

## Security Review

### 🔴 Critical
None in any round.

### 🟠 High
None in any round.

### 🟡 Medium
None in any round.

### 🔵 Low / Informational

**Round 1**

- **L1. `pauses` had no limit, and each entry is a line in the paid minutes prompt.**
  - Fixed in R4:
    - pauses at the same position merge;
    - the list is capped at 200;
    - the prompt holds at most 50 gap lines, then a count line.
  - Re-probed in round 2: 320 loops by every route stay at 200 entries.
- **L2. The live session's `hold()` and `reached()` ignored `closed`.**
  - Fixed: both now start with `if (closed) return;` (78c03d2).
  - Re-probed: 0 model calls after close.
- **I3. DEPLOY.md's fallback deploy makes the service public, with no reminder next to it.**
  - Fixed in the docs commit.
  - The workflow's health check that fails while the service is private is filed as #32.
- **I4. The message `deploy.sh` prints disagreed with its comment.**
  - Fixed in the docs commit.

**Round 2**

- **I1. The lower clamp was skipped when the meeting's creation time was unusable.**
  - Fixed in R7 (0f28e3d). Since e069547, when no bound can be used, the entry has no `pausedAt`.
- **I2. Gap lengths come from the phone's clock, and the fold past the cap overstated them.**
  - The fold was fixed in R8.
  - That the phone's clock is trusted, clamped to the meeting's own bounds, is a documented
    decision of R3.

**Round 3**

- **L1. A pause id lost in a same-position merge was no longer recognised.**
  - Fixed: the `ids` list, with at most 8 per entry (30ba9fb).
- **L2. The lower bound fell back to `createdAt` when the last entry had no `resumedAt`.**
  - Fixed: the last entry's `pausedAt` is now used, and with no usable bound the entry gets no
    `pausedAt` (e069547).
- **I1. Another client resuming the meeting makes the phone's retried pause a no-op.**
  - This needs a second actor, which the lack of login allows today.
  - Revisit with sign-in and access control (#16).

## Problems found before the reviews (test engineer round)

- **An automatic continue cancelled a pause request that had not reached the server.**
  - Fixed: the automatic continue waits for the pause request to finish. Commit: 5fb4593.
- **The web side worded a resume stamped before its pause differently from the server.**
  - Fixed. Commit: 76cdaf9.
- **The web side picked the trailing pause from an unsorted list, and kept an entry whose `at` was
  not a finite number.**
  - Fixed to match the server. Commit: fb84ec8.
- **The live feed's last-250-lines view dropped a gap just above its first line.**
  - Fixed. Commit: 77956c4.
- **The pause and resume logic in `App.tsx` could not be tested.**
  - Extracted to `web/src/lib/pauseController.ts`, with tests. Commit: 0674eba.
- **A race: Continue tapped during the drain could leave the server paused.**
  - Fixed: the pause id is made when the pause starts. Commit: 15e1df9.

## Deferred Items

| Item | Reason deferred | Issue |
|---|---|---|
| A request timeout for live calls; the upload replay giving up after repeated failures; ambiguous failures booked at full cost | Each changes spending behaviour, and needs its own decision | #29 |
| Reopening a meeting whose recording tab was closed shows only a spinner | A new flow: continue or end a stranded recording | #30 |
| The uplink queue drops its oldest audio silently; the server's "Failed to save audio" is ignored | User-visible behaviour outside this PR's triggers | #31 |
| The deploy workflow's health check fails while the service is private; DEPLOY.md says the repo is private | Workflow change and an owner decision | #32 |
| Meeting start and end times use the server's time zone (UTC on Cloud Run) | Needs a time zone stored on the meeting | #33 |
| Split `recorder.ts` and `pauseController.ts` | A refactor, with no change anyone would see | #26 |
