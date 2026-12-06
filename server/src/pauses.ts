import type { MeetingMeta, Pause, PauseReason, TranscriptSegment } from './types.js';

/**
 * Pauses in a recording, as read back for people and for the minutes.
 *
 * Paused time does not exist in the audio, so the transcript runs straight
 * from the words before a pause to the words after it. Without a marker, two
 * halves of a discussion read as one, and nobody can tell that a vote, or the
 * end of an argument, was never recorded.
 */

/** Every reason a pause can be stored with. Anything else is stored as 'manual'. */
export const PAUSE_REASONS: readonly PauseReason[] = [
  'manual',
  'ended',
  'muted',
  'suspended',
  'interrupted',
  'stalled',
];

/**
 * The reason to store for a pause request. Nothing from the request is stored
 * as it came: a missing, unknown or non-string value is 'manual'.
 */
export function pauseReason(value: unknown): PauseReason {
  return PAUSE_REASONS.find((reason) => reason === value) ?? 'manual';
}

/**
 * Most entries a meeting's pauses keep. Every pause request can add one, and
 * a meeting's record is read and written whole on every change, so without a
 * cap anyone who can reach the meeting could grow it without end. Past the
 * cap a pause folds into the last entry: it is never refused, because a
 * refused pause would leave a real recording running.
 */
export const MAX_PAUSES = 200;

/** Most gap lines the minutes are drafted with; the rest are counted in one line. */
export const PROMPT_GAP_LINES = 50;

/**
 * What a pause id must look like. The phone makes 16 characters from this
 * set; anything from 8 to 40 of them is accepted.
 */
const PAUSE_ID = /^[A-Za-z0-9_-]{8,40}$/;

/**
 * The id to store for a pause, from a request: the value itself when it is a
 * string of the expected shape, else none, as though it was never sent. A
 * request with a bad id is still a pause, as one from an old client is.
 */
export function pauseId(value: unknown): string | undefined {
  return typeof value === 'string' && PAUSE_ID.test(value) ? value : undefined;
}

/**
 * Most ids of merged-away pauses an entry keeps in `ids`, besides its own. A
 * merge needs no audio between two pauses, so a run of them is possible; the
 * newest are the ones a late or repeated report is likeliest to carry.
 */
export const MAX_MERGED_IDS = 8;

/**
 * Whether `pauses` already holds the pause with this id, as an entry's own
 * `id` or as one merged into it (`ids`): a retry, or a late report of a pause
 * the server has heard of another way. No id, never.
 */
export function hasPause(pauses: Pause[] | undefined, id: string | undefined): boolean {
  return (
    id !== undefined &&
    Array.isArray(pauses) &&
    pauses.some((p) => p?.id === id || (Array.isArray(p?.ids) && p.ids.includes(id)))
  );
}

/**
 * The ids of the pauses merged into an entry whose own id is `keep`: those it
 * held already, then the new entry's, each once, never `keep` itself, and only
 * the newest MAX_MERGED_IDS. A stored value that is not a string is dropped.
 */
function mergedIds(keep: string | undefined, last: Pause, entry: Pause): string[] {
  const all: unknown[] = [
    ...(Array.isArray(last.ids) ? last.ids : []),
    last.id,
    entry.id,
    ...(Array.isArray(entry.ids) ? entry.ids : []),
  ];
  const ids: string[] = [];
  for (const id of all) {
    if (typeof id === 'string' && id !== keep && !ids.includes(id)) ids.push(id);
  }
  return ids.slice(-MAX_MERGED_IDS);
}

/**
 * `pauses` with `entry` added. When no audio was recorded since the last
 * entry (the same `at`), or the list is full, the last entry is reused
 * instead: it keeps its position, the time it first paused at and its id, and
 * takes the new reason, the new phase to return to, and the new entry's
 * resume time, which for a pause still running is none. An entry with no id
 * takes the new one's; otherwise the new id goes in `ids`. Either way a late
 * or repeated report of the merged-away pause is still known (hasPause).
 *
 * Past the cap the new pause is at a later position, with recorded audio
 * between the two. Wall times from the first pause to the second's resume
 * would count that audio as lost, so the entry keeps neither and reads
 * "Recording paused here".
 */
export function withPause(pauses: Pause[] | undefined, entry: Pause): Pause[] {
  const list = [...(pauses ?? [])];
  const last = list.at(-1);
  if (!last || (last.at !== entry.at && list.length < MAX_PAUSES)) return [...list, entry];
  const sameAt = last.at === entry.at;
  const merged: Pause = {
    ...last,
    reason: entry.reason,
    pausedAt: sameAt ? (last.pausedAt ?? entry.pausedAt) : undefined,
    resumedAt: sameAt ? entry.resumedAt : undefined,
    resumeTo: entry.resumeTo,
    id: last.id ?? entry.id,
  };
  const ids = mergedIds(merged.id, last, entry);
  merged.ids = ids.length > 0 ? ids : undefined;
  // Absent rather than undefined, as on a fresh entry.
  for (const key of ['reason', 'pausedAt', 'resumedAt', 'resumeTo', 'id', 'ids'] as const) {
    if (merged[key] === undefined) delete merged[key];
  }
  return [...list.slice(0, -1), merged];
}

/**
 * A pause the client made but the server never heard of, sent with the
 * resume as `{ reason, pausedAt, pauseId }`. The reason and the id are
 * checked as a pause request's are.
 *
 * The time comes from the phone's clock, so it is kept within what the
 * server knows: not after now, and not before the later of the meeting's
 * creation and the last pause's resume, since this pause began after both.
 * When the last pause has no usable resume, the time it paused at is the
 * bound instead: this pause still began after that. A time that is missing,
 * unreadable or later than now is not used as a bound. With no bound at all
 * there is nothing to hold the phone's time to, so the pause gets no
 * `pausedAt` and reads "Recording paused here", rather than a length made up
 * from now. With a bound, an unreadable time is now. It is stored as the
 * server's own ISO string, never as the text that came in. Null when there is
 * no pause object.
 */
export function reportedPause(
  value: unknown,
  meta: Partial<Pick<MeetingMeta, 'createdAt' | 'pauses'>>,
  now: Date,
): { reason: PauseReason; pausedAt?: string; id?: string } | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { reason, pausedAt, pauseId: sentId } = value as { reason?: unknown; pausedAt?: unknown; pauseId?: unknown };
  const id = pauseId(sentId);
  const latest = now.getTime();
  const usable = (iso: unknown): number => {
    const ms = typeof iso === 'string' ? Date.parse(iso) : NaN;
    return Number.isFinite(ms) && ms <= latest ? ms : NaN;
  };
  const lastPause = Array.isArray(meta.pauses) ? meta.pauses.at(-1) : undefined;
  const lastResumed = usable(lastPause?.resumedAt);
  const lastBound = Number.isFinite(lastResumed) ? lastResumed : usable(lastPause?.pausedAt);
  const bounds = [usable(meta.createdAt), lastBound].filter(Number.isFinite);
  const parsed = typeof pausedAt === 'string' ? Date.parse(pausedAt) : NaN;
  const at =
    bounds.length === 0
      ? undefined
      : !Number.isFinite(parsed)
        ? latest
        : Math.max(Math.min(parsed, latest), ...bounds);
  // Absent rather than undefined when there is none, as on an old client's pause.
  return {
    reason: pauseReason(reason),
    ...(at === undefined ? {} : { pausedAt: new Date(at).toISOString() }),
    ...(id ? { id } : {}),
  };
}

/** Why nothing was recorded, in words, for a pause stored with `reason`. */
export function pauseCause(reason: PauseReason | undefined): string {
  switch (reason) {
    case 'muted':
    case 'suspended':
    case 'interrupted':
      return 'the microphone was taken, probably by a call';
    case 'ended':
      return 'the microphone stopped';
    case 'stalled':
      return 'no sound reached the app';
    default:
      // Absent on entries from before reasons were stored, which were all
      // the Pause button.
      return 'paused';
  }
}

/**
 * The pauses to show, in recording order. A meeting stopped while paused has
 * a last pause with nothing after it: that is the end of the recording, not a
 * gap in it, so it is left out.
 *
 * A pause stored with its wall time but no resume can only be that one: every
 * other pause is stamped when the meeting resumes. It is left out even when a
 * little audio landed after its position (the last frames of a recorder being
 * flushed). An old `{ at }` entry carries no wall times, so for one of those
 * only its position says whether the recording went on after it.
 */
export function gapsIn(meta: Pick<MeetingMeta, 'pauses' | 'durationSeconds'>): Pause[] {
  const pauses = (Array.isArray(meta.pauses) ? meta.pauses : [])
    .filter((p) => p && typeof p.at === 'number' && Number.isFinite(p.at))
    .sort((a, b) => a.at - b.at);
  const last = pauses.at(-1);
  if (
    last &&
    !last.resumedAt &&
    (Boolean(last.pausedAt) ||
      (typeof meta.durationSeconds === 'number' && last.at >= meta.durationSeconds))
  ) {
    pauses.pop();
  }
  return pauses;
}

/**
 * How long the pause lasted on the wall clock, in whole minutes, from its two
 * ISO times. Null when either is missing or unreadable, or the clock went
 * backwards.
 */
function minutesPaused(pause: Pause): number | null {
  if (!pause.pausedAt || !pause.resumedAt) return null;
  const ms = new Date(pause.resumedAt).getTime() - new Date(pause.pausedAt).getTime();
  if (!Number.isFinite(ms) || ms < 0) return null;
  // At least one: "0 min" reads as though nothing was lost.
  return Math.max(1, Math.round(ms / 60_000));
}

/** Recording-seconds as m:ss or h:mm:ss. */
export function recordingClock(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const mm = m.toString().padStart(2, '0');
  const ss = s.toString().padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/**
 * The row a person reads in the transcript where a pause was, e.g.
 * "Not recorded for about 4 min — the microphone was taken, probably by a call".
 *
 * No clock times: the row sits at its position in the recording, which the
 * transcript already shows, and a wall time would be in whichever time zone
 * the server or the browser happens to run in.
 */
export function gapRow(pause: Pause): string {
  const minutes = minutesPaused(pause);
  if (minutes === null) return 'Recording paused here';
  return `Not recorded for about ${minutes} min — ${pauseCause(pause.reason)}`;
}

/**
 * The line the minutes are drafted with where a pause was. Plain words, so the
 * model does not present the two sides of it as one continuous discussion.
 */
export function gapPromptLine(pause: Pause): string {
  const minutes = minutesPaused(pause);
  const lasted = minutes === null ? '' : ` for about ${minutes} minute${minutes === 1 ? '' : 's'}`;
  // "(paused)" after "was paused" would say nothing.
  const reason = pause.reason ?? 'manual';
  const cause = reason === 'manual' ? '' : ` (${pauseCause(reason)})`;
  return (
    `The recording was paused at ${recordingClock(pause.at)} into the recording${lasted}${cause}. ` +
    'Nothing said then was recorded.'
  );
}

/**
 * The transcript's lines with a line for each gap where it falls: after every
 * segment that starts before the pause, before every one that starts at or
 * after it.
 */
export function linesWithGaps(
  transcript: TranscriptSegment[],
  gaps: Pause[],
  segmentLine: (segment: TranscriptSegment) => string,
  gapLine: (pause: Pause) => string,
): string[] {
  const lines: string[] = [];
  let next = 0;
  for (const segment of transcript) {
    while (next < gaps.length && gaps[next]!.at <= segment.start) lines.push(gapLine(gaps[next++]!));
    lines.push(segmentLine(segment));
  }
  while (next < gaps.length) lines.push(gapLine(gaps[next++]!));
  return lines;
}
