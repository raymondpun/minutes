/**
 * Gaps: stretches of a meeting with nothing recorded (a pause, #27) or no live
 * text (#22), and the plain words shown for them.
 *
 * Pure, and loaded by plain Node in web/scripts: imports carry their .ts
 * extension, and only erasable TypeScript is used.
 */
import { formatElapsed } from './time.ts';
import type { Pause, PauseReason } from '../types.ts';

/** One entry of `meta.pauses`. */
export type PauseEntry = Pause;

/** Recording-seconds with no live text. */
export interface Gap {
  start: number;
  end: number;
}

/** A gap line in a list of lines: where it goes, and what it says. */
export interface GapRow {
  /** Recording-seconds: the row goes before the first line starting at or after it. */
  at: number;
  text: string;
  key: string;
}

/**
 * Live chunks are cut back to back, so a chunk's end and the next one's start
 * can differ by rounding. Gaps this close are one gap.
 */
const TOUCH_SECONDS = 1;

/**
 * Add a gap to a list of gaps, merging every gap it touches or overlaps.
 * The list stays sorted by start and never holds two gaps that touch.
 */
export function addGap(gaps: readonly Gap[], gap: Gap): Gap[] {
  let start = Math.min(gap.start, gap.end);
  let end = Math.max(gap.start, gap.end);
  const kept: Gap[] = [];
  for (const g of gaps) {
    if (g.start <= end + TOUCH_SECONDS && start <= g.end + TOUCH_SECONDS) {
      start = Math.min(start, g.start);
      end = Math.max(end, g.end);
    } else {
      kept.push(g);
    }
  }
  kept.push({ start, end });
  return kept.sort((a, b) => a.start - b.start);
}

/** What a pause's cause is called in a gap row. */
export function causeText(reason: PauseReason | undefined): string {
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
      // 'manual', and old entries with no reason.
      return 'paused';
  }
}

/** "14:05" in the phone's own time zone. */
function wallClock(date: Date): string {
  const hh = date.getHours().toString().padStart(2, '0');
  const mm = date.getMinutes().toString().padStart(2, '0');
  return `${hh}:${mm}`;
}

/**
 * The row shown in the transcript where a pause was, worded as the server's:
 * "Not recorded: 14:05–14:09 (4 min) — the microphone was taken, probably by
 * a call", or "Recording paused here" when the wall times are not known, or
 * the resume is stamped before the pause (two clocks that disagree), as the
 * server's wallSpan() decides.
 */
export function gapRowText(pause: PauseEntry): string {
  if (!pause.pausedAt || !pause.resumedAt) return 'Recording paused here';
  const from = new Date(pause.pausedAt);
  const to = new Date(pause.resumedAt);
  const ms = to.getTime() - from.getTime();
  if (!Number.isFinite(ms) || ms < 0) return 'Recording paused here';
  // At least one: "0 min" reads as though nothing was lost.
  const minutes = Math.max(1, Math.round(ms / 60_000));
  return `Not recorded: ${wallClock(from)}–${wallClock(to)} (${minutes} min) — ${causeText(pause.reason)}`;
}

/** The live feed's line for a stretch with no live text. */
export function liveGapText(gap: Gap): string {
  return (
    `No live text for ${formatElapsed(gap.start)}–${formatElapsed(gap.end)}: ` +
    'the AI service isn’t answering. Recording continues, and the full transcript ' +
    'is made from the recording when you stop.'
  );
}

/** Gap rows for the live feed: each pause, and each merged stretch with no live text. */
export function feedGapRows(pauses: readonly PauseEntry[], liveGaps: readonly Gap[]): GapRow[] {
  const rows: GapRow[] = [
    ...pauses.map((p, i) => ({ at: p.at, text: gapRowText(p), key: `pause-${i}` })),
    ...liveGaps.map((g) => ({ at: g.start, text: liveGapText(g), key: `live-${g.start}` })),
  ];
  return rows.sort((a, b) => a.at - b.at);
}

/**
 * Gap rows for a transcript, from `meta.pauses`, as the server renders them
 * (gapsIn in server/src/pauses.ts): entries without a usable `at` are dropped,
 * the rest go in recording order, and a meeting stopped while paused, whose
 * last pause never resumed and is at or past the end of the audio, has that
 * pause left out: nothing follows it.
 */
export function pauseRows(
  pauses: readonly PauseEntry[] | undefined,
  durationSeconds?: number,
): GapRow[] {
  const list = (Array.isArray(pauses) ? pauses : [])
    // The key is the place in meta.pauses, so it stays unique and stable.
    .map((pause, i) => ({ pause, key: `pause-${i}` }))
    .filter(({ pause }) => pause && typeof pause.at === 'number' && Number.isFinite(pause.at))
    .sort((a, b) => a.pause.at - b.pause.at);
  const last = list[list.length - 1]?.pause;
  if (
    last &&
    !last.resumedAt &&
    typeof durationSeconds === 'number' &&
    last.at >= durationSeconds
  ) {
    list.pop();
  }
  return list.map(({ pause, key }) => ({ at: pause.at, text: gapRowText(pause), key }));
}

/**
 * The gap rows for a list cut to its tail, `items` from index `from` on: the
 * ones interleave() places at or after `items[from]` in the whole list. That
 * is every gap after the start of the last hidden item, including one between
 * it and the first shown item, which goes above the first shown item.
 */
export function gapsInTail<T>(
  items: readonly T[],
  from: number,
  startOf: (item: T) => number,
  gaps: readonly GapRow[],
): readonly GapRow[] {
  const hidden = items[Math.min(from, items.length) - 1];
  if (hidden === undefined) return gaps;
  // interleave() puts a gap before the first item starting at or after it,
  // so one at the hidden item's start goes above it, out of the tail.
  const after = startOf(hidden);
  return gaps.filter((g) => g.at > after);
}

export type Row<T> = { kind: 'item'; item: T; index: number } | { kind: 'gap'; gap: GapRow };

/**
 * Items in time order with the gap rows between them. Each gap goes before the
 * first item starting at or after it; gaps after the last item go at the end.
 * `items` must already be in time order.
 */
export function interleave<T>(
  items: readonly T[],
  startOf: (item: T) => number,
  gaps: readonly GapRow[],
): Row<T>[] {
  const sorted = [...gaps].sort((a, b) => a.at - b.at);
  const rows: Row<T>[] = [];
  let g = 0;
  items.forEach((item, index) => {
    while (g < sorted.length && sorted[g]!.at <= startOf(item)) {
      rows.push({ kind: 'gap', gap: sorted[g]! });
      g++;
    }
    rows.push({ kind: 'item', item, index });
  });
  for (; g < sorted.length; g++) rows.push({ kind: 'gap', gap: sorted[g]! });
  return rows;
}
