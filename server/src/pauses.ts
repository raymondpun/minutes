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
 */
export function gapsIn(meta: Pick<MeetingMeta, 'pauses' | 'durationSeconds'>): Pause[] {
  const pauses = (Array.isArray(meta.pauses) ? meta.pauses : [])
    .filter((p) => p && typeof p.at === 'number' && Number.isFinite(p.at))
    .sort((a, b) => a.at - b.at);
  const last = pauses.at(-1);
  if (
    last &&
    !last.resumedAt &&
    typeof meta.durationSeconds === 'number' &&
    last.at >= meta.durationSeconds
  ) {
    pauses.pop();
  }
  return pauses;
}

/**
 * How long the pause lasted on the wall clock, from its two ISO times. Null
 * when either is missing or unreadable, or the clock went backwards.
 */
function wallSpan(pause: Pause): { from: Date; to: Date; minutes: number } | null {
  if (!pause.pausedAt || !pause.resumedAt) return null;
  const from = new Date(pause.pausedAt);
  const to = new Date(pause.resumedAt);
  const ms = to.getTime() - from.getTime();
  if (!Number.isFinite(ms) || ms < 0) return null;
  // At least one: "0 min" reads as though nothing was lost.
  return { from, to, minutes: Math.max(1, Math.round(ms / 60_000)) };
}

/**
 * HH:MM in the server's time zone, the same clock the meeting's start and end
 * times are written in (localTime in index.ts), so the three agree.
 */
function wallTime(date: Date): string {
  return date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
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
 * "Not recorded: 10:05–10:09 (4 min) — the microphone was taken, probably by a call".
 */
export function gapRow(pause: Pause): string {
  const span = wallSpan(pause);
  if (!span) return 'Recording paused here';
  return (
    `Not recorded: ${wallTime(span.from)}–${wallTime(span.to)} (${span.minutes} min) — ` +
    pauseCause(pause.reason)
  );
}

/**
 * The line the minutes are drafted with where a pause was. Plain words, so the
 * model does not present the two sides of it as one continuous discussion.
 */
export function gapPromptLine(pause: Pause): string {
  const span = wallSpan(pause);
  const lasted =
    span === null ? '' : ` for about ${span.minutes} minute${span.minutes === 1 ? '' : 's'}`;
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
