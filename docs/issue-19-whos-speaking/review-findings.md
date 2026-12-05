# Review Findings — Who's speaking (#19)

Both reviews ran in parallel on `git diff d2ed5c8..e7fd1e8` (develop to the end of the build), each in its
own worktree pinned to e7fd1e8. The code reviewer ran the full suite (EXIT=0, 988 checks, no network) and the
web build (EXIT=0), and mutation-checked eight places: each mutation failed the suite.

## Code Review

### 🔴 Must Fix
- None.

### 🟡 Should Fix
- **Clip position rounded to the nearest tenth could play the previous speaker** (`web/src/lib/api.ts`,
  `clipUrl`). The clip route prefers the segment that contains `at`; when `at` rounded down below a sentence's
  start and the previous speaker's sentence ended at that start, the previous speaker played. Probe:
  `[Speaker 2 6.0–12.34][Speaker 1 12.34–16.8]`, Speaker 1's clip sent `at=12.3` and played Speaker 2.
  → Fixed in d55ea6f: rounds up to the tenth.

### 🟢 Suggestions
- **The price estimate's use of the resolved roster was untested** (`server/src/estimate.ts`): reverting it
  left every script green. → Test added in the follow-up test commit (fails when reverted).
- **Merge-chain logic written three times with different rules** (route, drafting, web). → The two server
  copies now share one helper in `server/src/pipeline/identify.ts` (fc3b246). The web keeps its own copy,
  because it only has to keep the screen free of chains and the server re-checks everything. The edge the
  reviewer found (a saved `notParticipant` lost when a saved `sameAs` named an unknown label) is fixed in the
  same commit.
- **File size**: `web/src/screens/Speakers.tsx` grew past 400 lines. → Fixed in c9c7f3e: the card moved to
  `web/src/components/SpeakerCard.tsx` (186 + 235 lines). `server/src/index.ts` (already ~1,800 lines) no
  longer grows from the merge checks, which moved to `identify.ts` (fc3b246).
- **Duplicate React keys for duplicate transcript segments** (`ClipList`). → Fixed in 07b6093.

## Security Review

Verdict: approved. Every check the change replaced is still enforced; the new `sameAs` / `notParticipant`
writes sit behind the same run claim, status check and cold-instance guard as the existing save; nothing
user-supplied reaches a file path, `eval` or raw HTML.

### 🔴 Critical
- None.

### 🟠 High
- None.

### 🟡 Medium
- None.

### 🔵 Low / Informational
- **Low: speaker samples could take over a second per page load on a damaged transcript** (20,000 segments
  all ending at the meeting's end: ~1.4 s; 20,000 labels: ~1.8 s; run on every GET while names are checked).
  → Fixed in 85c7e79: one pass per transcript and at most 200 overlap comparisons per segment; both cases now
  ~80–90 ms, normal transcripts unchanged. Timing test added.
- **Low (existed before): a typed name or role could carry line breaks into the minutes prompt**, now also
  used for not-a-participant descriptions. → Fixed in 03edeab: whitespace runs and control characters
  collapse to one space before the length check. Tests added. The test pass then found the same gap in names
  and roles returned by the identify model call (a microphone meeting with confident names drafts without the
  confirm step). → Fixed in its own commit: the same `oneLine` rule now applies to model output, with a test.
- **Informational: a not-a-participant description equal to a real attendee's name removes that name from
  present / in attendance** when that attendee never spoke. → Won't fix: only the person confirming can do it,
  and a participant who spoke with the same name is already protected. It is a data-entry choice, not a
  security issue.
- **Informational: more uses of the owner's real name in test data.** → The lines added on this branch now
  use a made-up name (follow-up test commit). Lines that already existed on develop are unchanged.
- **Known and out of scope**: the app has no login (documented in the README). This change adds no route and
  does not widen it.

## Deferred Items
| Item | Reason deferred | Issue |
|------|----------------|-------|
| — | Nothing deferred | — |
