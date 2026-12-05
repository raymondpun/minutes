# Contract: Who's speaking (#19)

**Created by:** Orchestrator · **Date:** 2026-12-05 · **Status:** Final (as built)

Branch `feature/issue-19-whos-speaking`, from `develop`. Express server in `server/src`, React + Vite web app in
`web/src`. No shared types package: server types go in `server/src/types.ts`, and the web app mirrors them in
`web/src/types.ts`. Error responses keep the existing shape `{ error: string }` (thrown `BadInput` → 400).
No route needs a login (the app has none yet).

## Overview

The screen shown at status `awaiting_speakers` lets the person checking names hear each speaker (3–4 clips and
talk time), see and hear the AI's evidence, merge two labels that are one person, mark a voice as not a
participant, and fill a name by tapping an expected attendee. Uploaded recordings always stop at this screen.
Roll call stays skipped for uploads. No voiceprints: everything is derived from the text transcript.

## 1. Types (`server/src/types.ts`, mirrored in `web/src/types.ts`)

```ts
export interface SpeakerIdentification {
  // ...existing fields unchanged: speakerId, name, role?, confidence, evidence?, evidenceTime?, segmentCount
  /**
   * NEW. Set by the person confirming: this label is the same person as `sameAs` (another speakerId).
   * Always points at a speaker that is not itself merged (chains are flattened on save).
   * Absent on speakers.json written before #19, and on speakers that are not merged.
   */
  sameAs?: string;
  /**
   * NEW. Set by the person confirming: this voice is not a member of the meeting (a video, a waiter,
   * a passer-by). Its `name`, if any, is a description such as "Video clip". Absent = participant.
   * Never set together with `sameAs`.
   */
  notParticipant?: true;
}

/** NEW. Worked out from transcript.json on each GET; never stored. */
export interface SpeakerClip {
  /** Seconds from the start; also the `at` passed to /clip. */
  start: number;
  end: number;
  /** The sentence's verbatim text. */
  text: string;
}

/** NEW. */
export interface SpeakerSample {
  speakerId: string;
  /** Sum of (end - start) of this label's own segments, in seconds, never negative. */
  talkSeconds: number;
  /** Up to 4, in time order. */
  clips: SpeakerClip[];
}
```

Saved `speakers.json` writes `sameAs` / `notParticipant` only when set, so an unmerged participant's entry
keeps exactly today's shape.

## 2. Routes

### GET /api/meetings/:id (changed)

Response adds:

```ts
speakerSamples: SpeakerSample[] | null   // array while meta.status === 'awaiting_speakers', else null
```

One entry per distinct `speaker` label in `transcript.json`, ordered like `speakers` (numeric label order).
Computed by a pure function `speakerSamples(transcript)` in `server/src/pipeline/identify.ts`. Clip choice:
- only that label's own segments with finite `start <= end`;
- prefer segments 2–20 s long; prefer segments that do not overlap another label's segment;
- spread across the meeting (e.g. pick from evenly spaced positions of the eligible list), not the first four;
- fall back to whatever that label has (shorter / overlapping) when it has fewer than 4 preferred ones;
- at most 4, returned in time order.
A malformed or missing transcript gives `[]`, never a 500.

### PUT /api/meetings/:id/speakers (changed)

Request: `{ speakers: Array<{ speakerId: string; name?: string; role?: string; sameAs?: string | null; notParticipant?: boolean }> }`

Existing behaviour unchanged (status check, cold-instance 409, name/role length limit → 400, missing `name`
clears the name, a typed name that differs becomes `confidence: 'high'`). New rules:
- `sameAs` must be a string naming another speakerId in the saved list. Unknown or self → 400
  `{ error: "..." }`. Absent / null / '' → not merged.
- Chains are flattened (C→B, B→A saves C→A). A cycle → 400.
- A merged entry keeps its own `speakerId`, `segmentCount`, `evidence`; its `name` is cleared to null,
  `notParticipant` is removed, and `role` follows the normal rule (a sent role, else the saved one). A merged
  entry is left out of the minutes roster, so its role is never used. Its target is what counts.
- `notParticipant`: `true` → stored as `true`; anything else → absent.
- If, after merging, no unmerged speaker is a participant → 400 `"At least one speaker must be a participant."`.
  (Only when the saved list is non-empty.)
- Response 200 `{ speakers: SpeakerIdentification[] }` (the saved list), then drafting starts as today.

### GET /api/meetings/:id/clip?at= (unchanged on the server)

Already accepts a fractional `at`. The web client's `api.clipUrl` changes from whole seconds to one decimal
place (`Math.round(at * 10) / 10`), so a clip at a sentence's start picks that sentence and not an overlapping
neighbour. No new audio route.

## 3. Pipeline

### Identify step (`runPipeline` in `server/src/index.ts`)

After `identifySpeakers`, when `meta.source === 'upload'` the run always goes to `awaiting_speakers`, even when
every speaker is named with medium/high confidence. Progress text in that case: `"Check who was speaking"`
(uncertain counts keep today's text). Microphone meetings (source absent or `'microphone'`) keep today's rule.

### What the minutes step receives (`runDrafting`)

New pure function in `server/src/pipeline/identify.ts`:

```ts
export function resolveSpeakers(speakers: SpeakerIdentification[]): SpeakerIdentification[]
```

Returns the roster the minutes step sees: merged entries removed; each target's `segmentCount` is the sum of
its own and its merged labels'. A `sameAs` that points at an unknown label (hand-edited file) is ignored, i.e.
treated as unmerged. Output for a list with no `sameAs`/`notParticipant` is identical to the input.

`applySpeakerNames(transcript, speakers)` resolves merges: a segment from a merged label gets the target's name,
or the target's label when the target has no name. A not-participant segment gets its `name` (description) if
set, else its label. Unchanged for old-format lists.

`runDrafting` calls `draftMinutes(meta, applySpeakerNames(raw, speakers), resolveSpeakers(speakers))`.

### Minutes prompt (`minutesPrompt` in `server/src/prompts.ts`)

Roster line for a not-participant: `  Speaker 4 = Video clip -- NOT A PARTICIPANT` (or
`  Speaker 4 = NOT A PARTICIPANT` with no description). Other lines unchanged. When at least one roster entry is
a not-participant, one extra paragraph follows the roster telling the model: such a voice is not a member of
the meeting; never list it in present or in attendance; never attribute a proposal, seconding, vote, decision
or action to it; mention what it said only where it matters to the discussion (e.g. "a video was shown"). With
no not-participants, the prompt text is byte-identical to today's.

### `backfill` (`server/src/pipeline/minutes.ts`)

Receives the resolved roster. For a not-participant: no "never identified" / "inferred" flag; excluded from
the fallback `present`; its name (when set) is removed from the model's `present` and `inAttendance` by exact
match, unless a participant in the roster has the same name. Participants: unchanged.

## 4. Meetings that already have confirmed names

`speakers.json` without the new fields resolves to exactly today's roster, named transcript and prompt.
Finished minutes are read from `minutes.json` and do not depend on `speakers.json`. `speakerSamples` is computed
from `transcript.json`, so a meeting already waiting at `awaiting_speakers` gets clips without re-processing.

## 5. Frontend expectations (`web/src`)

- `screens/Speakers.tsx` rewritten. Props add `samples: SpeakerSample[] | null`, `meetingId: string`,
  `audioAvailable: boolean`, `source: MeetingSource` (from `meta.source ?? 'microphone'`).
- Per speaker card: label, talk time (e.g. "2 min 30 s"), up to 4 clip buttons each with its sentence (truncated);
  the AI's guess: badge (confidence / "not identified"), evidence quote with a play button at `evidenceTime`
  when set; name input; expected attendees as tap-to-fill buttons (names used by another card dimmed but still
  tappable); "Same person as…" select of the other unmerged speakers; "Not a participant" toggle.
- Merged card collapses to "Same person as Speaker 1 · Undo" (clips still playable); the target shows combined
  talk time. Not-participant card dims; name placeholder "What was it? (optional)".
- Unnamed-speaker warning counts unmerged participants only.
- No play buttons when `audioAvailable` is false (text still shown). One clip plays at a time across the screen.
- Upload subtitle does not mention introductions; microphone keeps the current wording.
- `onConfirm` sends every speaker with `speakerId, name, role, sameAs (or null), notParticipant`.
- New `components/ClipButton.tsx` shared with `MinutesView` (replaces its inline player); stops any other
  playing clip when started. `lib/api.ts` `clipUrl` sends one decimal place.
- `App.tsx` passes the new props; the snapshot type gains `speakerSamples`.
- Styling in `styles.css`, matching existing classes (`speaker-card`, `badge`, `evidence`, `clip-play`).

## 6. Test expectations (`server/scripts/*.mjs`, Gemini stubbed, no network)

- `speakerSamples`: ≤4 clips, own segments only, time order, spread, prefers 2–20 s and non-overlapping,
  fallback, talkSeconds, malformed transcript → [].
- `resolveSpeakers` / `applySpeakerNames`: merge to named target, merge to unnamed target, not-participant
  with/without description, unknown `sameAs` ignored, old-format list unchanged.
- Minutes step input: the stubbed `draft-minutes` call's prompt text shows the merged label under the target's
  name and only the target in the roster; a not-participant roster line and rule paragraph; old-format prompt
  has no NOT A PARTICIPANT text.
- `backfill`: no flags for merged/not-participant, not-participant removed from present/inAttendance, kept when
  a participant shares the name.
- PUT: unknown target 400, self 400, chain flattened, cycle 400, all non-participants 400, merged entry's name
  cleared, old fields still work.
- Upload with all-confident names stops at `awaiting_speakers` ("Check who was speaking"); microphone with
  all-confident names still drafts. Roll call still skipped for uploads (existing check kept).
- GET `speakerSamples` present at `awaiting_speakers`, null at `complete`.
- Existing `upload.mjs` checks that expected `complete` now confirm speakers (PUT) and then wait for `complete`;
  no test removed.

## 7. Security notes

- Same trust model as today: no login; the confirm route is the existing one.
- `sameAs` must match an existing speakerId exactly; never used to build a path. Names/roles keep the
  `LIMITS.field` cap. `notParticipant` coerced to a boolean.
- Clip text is rendered as React text (no `dangerouslySetInnerHTML`).

## 8. Session rules for every agent

- Never send requests to ports 8080 or 5173 and never read `server/data` (the owner's dev server and real
  meetings). Tests use their own temporary data folders and ports.
- Tests: `cd server && env -u GCS_BUCKET npm test` (network blocked, no paid calls). Web: `npm -w web run build`.
- No Gemini calls, nothing that spends money, no cloud or deploy commands.

## Changes during build

Where the code differs from the text above. The sections above are left as planned.

- **Merge rules live in `server/src/pipeline/identify.ts`, not the route.** `mergeTarget` checks one `sameAs`
  (unknown, non-string or self) and `flattenMerges` flattens chains and refuses a circle. Both throw
  `MergeRefused`, which `PUT /speakers` turns into a 400 through a small `mergeRule` wrapper. Drafting uses the
  same link rules (`mergeLinks` / `chainEnd`), so confirming and drafting cannot disagree about a merge.
- **A saved self-merge counts as unmerged.** A `sameAs` equal to the entry's own `speakerId` (only a hand-edited
  file holds one) is ignored like an unknown label, at drafting and on save; other labels can still merge into
  that entry. A saved `sameAs` naming an unknown label is dropped on save and the entry keeps its
  `notParticipant`. A circle in a saved file counts as unmerged at drafting; saving refuses it.
- **`draftMinutes` resolves the roster itself as well.** `runDrafting` passes `resolveSpeakers(...)` as planned;
  `draftMinutes` resolves again (a no-op on a resolved list) so a raw list cannot flag a merged label as never
  identified. The price estimate (`server/src/estimate.ts`) builds the minutes prompt from the resolved roster
  too. `backfill` is now exported for tests.
- **Overlap checks are capped.** `speakerSamples` compares each segment with at most 200 later-starting
  segments when marking talk-over, so a damaged transcript cannot make every GET quadratic. Real transcripts are
  unaffected. Clip choice runs in four tiers: 2–20 s and clean, other lengths and clean, 2–20 s talked over,
  anything; each tier spread across the meeting.
- **`clipUrl` rounds up to the tenth**, not to the nearest: `Math.ceil(at * 10 - 1e-9) / 10`. Rounding to the
  nearest could land just before a sentence's start, inside the previous speaker's sentence that ends there.
- **`oneLine` applies to typed and model names.** Names and roles sent to `PUT /speakers`, and names and roles
  returned by the identify model call, have whitespace runs and control characters collapsed to one space before
  the `LIMITS.field` check. A microphone meeting with confident names drafts without the confirm step, so the
  model's output needed the same rule.
- **The web keeps a merged card's typed name for Undo.** The screen's draft state holds the name and the
  not-participant toggle while a card is merged; `onConfirm` sends `name: ''` and `notParticipant: false` for a
  merged card, so nothing extra reaches the server.
- **`Speakers` no longer takes `transcript`.** Talk time and clips come from `samples`; the prop was dropped and
  `App.tsx` stopped passing it. The card is its own component, `web/src/components/SpeakerCard.tsx`.
