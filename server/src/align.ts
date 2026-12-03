import fs from 'node:fs';
import { AUDIO, bytesPerSecond } from './config.js';
import type { TranscriptSegment } from './types.js';
import { secondsToByteOffset } from './wav.js';

/**
 * Put the transcript's timestamps back on the recording.
 *
 * The transcription model's times drift. Measured on a real 164 s recording,
 * the transcript ran 0–176 s while the speech in the audio ran 3.4–162.7 s:
 * about 7% too long, so quotes were early at the start and up to 13 s late by
 * the end, and a clip of a quote played the sentence next to it. And not
 * steadily: 4 s early at 80 s, 14 s late at 152 s.
 *
 * Two things say where words really are, for free. The live transcript was cut
 * from the recording at known times, so matching the final transcript's words
 * to the live words places each sentence (`anchorToLive`). And the audio's
 * signal level says where speech starts and stops, which each boundary is then
 * snapped to (`settle`). Without live text, a linear fit to the speech is the
 * best there is (`alignSegments`).
 */

/** One RMS value per this many seconds of audio. */
export const FRAME_SECONDS = 0.1;

/** A stretch of the recording with speech in it, in seconds from its start. */
export interface SpeechSpan {
  start: number;
  end: number;
}

/** The part of the recording a transcript was made from, in recording time. */
export interface AlignWindow {
  start: number;
  end: number;
}

/**
 * Below this the whole recording counts as silence. About -50 dBFS: a muted or
 * unplugged microphone, where the "loudest" frames are still only hiss and any
 * threshold drawn from them would mark hiss as speech.
 */
const MIN_SPEECH_RMS = 100;
/** Floor for the background estimate, so digital silence (RMS 0) does not set it. */
const MIN_NOISE_RMS = 20;
/**
 * Where the threshold sits between background and speech, on a log scale. Low
 * enough to catch the quiet tail of a sentence, high enough that a fan or an
 * air conditioner stays below it.
 */
const THRESHOLD_POSITION = 0.35;
/**
 * Never closer than this multiple of the background. Per-frame RMS of steady
 * noise wobbles by a few dB; twice its level (+6 dB) is clear of that.
 */
const MIN_NOISE_MULTIPLE = 2;
/**
 * Gaps up to this long are inside one stretch of speech. Between words people
 * leave 100 ms or so, and a sentence boundary there would give the snap step a
 * crowd of false candidates. Real pauses between sentences are 300 ms and up.
 */
const MAX_JOINED_GAP_SECONDS = 0.15;
/** Shorter than this is a click, a cough or a chair, not speech. */
const MIN_SPEECH_SECONDS = 0.2;

/**
 * RMS per frame of a byte range of 16 kHz mono s16le PCM, read as a stream.
 *
 * Streamed, never read whole: a two hour meeting is ~230 MB, and this runs on
 * an instance that is still holding the app. The result is small (72,000
 * numbers for two hours).
 */
export async function readFrameLevels(
  file: string,
  startByte = 0,
  endByte = Number.POSITIVE_INFINITY,
): Promise<Float64Array> {
  const samplesPerFrame = Math.round(AUDIO.sampleRate * FRAME_SECONDS);
  const levels: number[] = [];
  let sumSquares = 0;
  let count = 0;
  // A chunk can end in the middle of a sample; keep the odd byte for the next.
  let carry: Buffer | null = null;

  const stream = fs.createReadStream(file, {
    start: startByte,
    ...(Number.isFinite(endByte) ? { end: Math.max(startByte, endByte - 1) } : {}),
    highWaterMark: 1 << 20,
  });
  for await (const raw of stream as AsyncIterable<Buffer>) {
    const chunk: Buffer = carry ? Buffer.concat([carry, raw]) : raw;
    const usable = chunk.length - (chunk.length % 2);
    carry = usable < chunk.length ? chunk.subarray(usable) : null;
    for (let i = 0; i < usable; i += 2) {
      const sample = chunk.readInt16LE(i);
      sumSquares += sample * sample;
      if (++count === samplesPerFrame) {
        levels.push(Math.sqrt(sumSquares / count));
        sumSquares = 0;
        count = 0;
      }
    }
  }
  // A last partial frame still holds sound worth knowing about, unless it is a
  // sliver too short for its level to mean anything.
  if (count >= samplesPerFrame / 2) levels.push(Math.sqrt(sumSquares / count));
  return Float64Array.from(levels);
}

/**
 * Where speech starts and stops, from per-frame levels.
 *
 * The threshold comes from the recording's own levels, not a fixed number:
 * a phone on the table and a headset differ by 20 dB or more, and so do a
 * quiet office and a café. The 10th percentile stands for the background and
 * the 95th for speech; the threshold sits between them.
 *
 * Two thresholds, not one. A stretch of speech has to reach the upper one
 * somewhere, so that noise alone never counts; once it has, it lasts while the
 * level stays above the lower one. With a single threshold the quiet syllables
 * of a soft speaker in a noisy room dip below it, and one sentence comes out
 * as several, each break a false place for a boundary to snap to.
 *
 * `offsetSeconds` is the recording time of the first frame.
 */
export function speechSpans(levels: ArrayLike<number>, offsetSeconds = 0): SpeechSpan[] {
  const n = levels.length;
  if (n === 0) return [];

  const sorted = Float64Array.from(levels).sort();
  const percentile = (p: number) => sorted[Math.min(n - 1, Math.floor(p * (n - 1)))] ?? 0;
  const loud = percentile(0.95);
  if (loud < MIN_SPEECH_RMS) return [];
  const noise = Math.max(MIN_NOISE_RMS, percentile(0.1));
  const threshold = Math.max(
    MIN_SPEECH_RMS / 2,
    noise * MIN_NOISE_MULTIPLE,
    noise * Math.pow(Math.max(1, loud / noise), THRESHOLD_POSITION),
  );

  // Halfway between background and the threshold, on a log scale: at least
  // 3 dB over the background, since the threshold is at least 6 dB over it.
  const lower = Math.sqrt(noise * threshold);

  // Runs above the lower threshold that reach the upper one, in frame numbers.
  const runs: Array<[number, number]> = [];
  let runStart = -1;
  let reached = false;
  for (let i = 0; i <= n; i++) {
    const level = i < n ? (levels[i] ?? 0) : 0;
    const on = i < n && level >= lower;
    if (on && runStart < 0) runStart = i;
    if (on && level >= threshold) reached = true;
    if (!on && runStart >= 0) {
      if (reached) runs.push([runStart, i]);
      runStart = -1;
      reached = false;
    }
  }

  // Join runs split by a gap between words, then drop what is too short to be
  // speech. Joining first, so that two short syllables either side of a tiny
  // gap survive as one word instead of being dropped as two clicks.
  const maxGap = Math.round(MAX_JOINED_GAP_SECONDS / FRAME_SECONDS);
  const minRun = Math.round(MIN_SPEECH_SECONDS / FRAME_SECONDS);
  const joined: Array<[number, number]> = [];
  for (const run of runs) {
    const last = joined[joined.length - 1];
    if (last && run[0] - last[1] <= maxGap) last[1] = run[1];
    else joined.push([run[0], run[1]]);
  }
  return joined
    .filter(([a, b]) => b - a >= minRun)
    .map(([a, b]) => ({
      start: round(offsetSeconds + a * FRAME_SECONDS),
      end: round(offsetSeconds + b * FRAME_SECONDS),
    }));
}

/**
 * Speech in a stretch of a PCM file, in recording time. Defaults to all of it.
 */
export async function readSpeechActivity(
  file: string,
  fromSeconds = 0,
  toSeconds = Number.POSITIVE_INFINITY,
): Promise<SpeechSpan[]> {
  const startByte = secondsToByteOffset(Math.max(0, fromSeconds));
  const endByte = Number.isFinite(toSeconds) ? secondsToByteOffset(toSeconds) : toSeconds;
  const levels = await readFrameLevels(file, startByte, endByte);
  return speechSpans(levels, startByte / bytesPerSecond);
}

/** A line of the live transcript: what was said in one chunk, at exact recording times. */
export interface LiveLine {
  start: number;
  end: number;
  text: string;
}

/** How the transcript's times were set. For the log, and for tests. */
export type AlignMethod = 'live' | 'fit' | 'unchanged';

/**
 * Put the transcript's times on the recording.
 *
 * Live text first: each live chunk's start and end are exact recording times
 * (the server cut the audio there), so once a sentence of the transcript is
 * matched to the same words in the live text, its time is known to within a
 * second or so wherever it is in the meeting. The model's drift is not a
 * steady stretch — on the real recording it was 4 s early at 80 s and 14 s
 * late at 152 s — so no fit of the model's own times can match that.
 *
 * Without live text (older meetings, or live text paused from the start), a
 * linear fit of the model's times to the speech in the audio. See
 * `alignSegments`.
 *
 * Either way the boundaries are then snapped to the speech (see `settle`).
 */
export function alignTranscript(
  segments: TranscriptSegment[],
  spans: SpeechSpan[],
  live: LiveLine[],
  window: AlignWindow,
): { segments: TranscriptSegment[]; method: AlignMethod; anchored: number } {
  const inWindow = clipSpans(spans, window);
  const anchors = live.length > 0 ? anchorToLive(segments, live, inWindow, window) : null;
  if (anchors) {
    return {
      segments: settle(segments, anchors.starts, anchors.ends, inWindow, window),
      method: 'live',
      anchored: anchors.anchored,
    };
  }
  const fitted = alignSegments(segments, spans, window);
  const changed = fitted.some((s, i) => s.start !== segments[i]?.start || s.end !== segments[i]?.end);
  return { segments: fitted, method: changed ? 'fit' : 'unchanged', anchored: 0 };
}

/**
 * The fallback: fit a transcript's times to the speech in the audio it was
 * made from, with no live text to go by.
 *
 * The transcript's first start goes to the first speech in `window` and its
 * last end to the last speech, with everything between scaled linearly.
 * Skipped when the implied scale is outside 0.8–1.25: a change that large
 * means the ends do not correspond (the model left out the first minute) and
 * the fit would move every timestamp the wrong way. Then snapped (`settle`).
 *
 * Pure: the same segments and spans always give the same answer.
 */
export function alignSegments(
  segments: TranscriptSegment[],
  spans: SpeechSpan[],
  window: AlignWindow,
): TranscriptSegment[] {
  const inWindow = clipSpans(spans, window);
  if (segments.length === 0 || inWindow.length === 0) return segments.map((s) => ({ ...s }));
  const map = linearFit(segments, inWindow);
  return settle(
    segments,
    segments.map((s) => map(s.start)),
    segments.map((s) => map(s.end)),
    inWindow,
    window,
  );
}

/* ------------------------------------------------------- live anchoring --- */

/**
 * How far from its (fitted) model time a word of the transcript is looked for
 * in the live text. The drift seen so far is a few seconds to 14 s; this is
 * generous because a word outside it cannot be matched at all.
 */
const LIVE_BAND_SECONDS = 120;
/** Narrowest band tried before giving up on live text for this transcript. */
const MIN_LIVE_BAND_SECONDS = 30;
/**
 * Most cells the alignment may fill, one byte each. A two hour Cantonese
 * meeting is ~36,000 characters each side, ~1,200 of them within the band of
 * any one: 43 million. Above the cap the band is halved, then live text is
 * given up for the fallback.
 */
const MAX_ALIGN_CELLS = 64_000_000;
/** A segment is placed by the live text only if this much of it matched. */
const MIN_MATCHED_SHARE = 0.3;

const DIAGONAL = 0;
const UP = 1;
const LEFT = 2;

/**
 * Units of text compared between the transcript and the live text: one per
 * Chinese character, one per Latin word or number. Punctuation, spacing and
 * case are ignored; the two transcriptions differ in all three. Words, not
 * letters, for English, so an English meeting is not ten times the work.
 */
export function tokenize(text: string): string[] {
  return Array.from(
    text.toLowerCase().matchAll(/[\p{Script=Latin}\p{Nd}]+|[^\s\p{P}\p{S}\p{M}\p{Nd}\p{Script=Latin}]/gu),
    (m) => m[0],
  );
}

/**
 * Each segment's start and end in recording time, from the live text, or null
 * when the live text matches none of them.
 *
 * 1. Every live word gets a rough time: the words of a chunk spread evenly
 *    over the speech inside that chunk (not over the chunk, whose silences
 *    hold no words).
 * 2. The transcript's words are aligned to the live words by edit distance.
 *    Only within a band around each word's own time (after a linear fit), so
 *    the work grows with the meeting's length, not its square: a full table
 *    for two hours would be 1.3 billion cells.
 * 3. Where a transcript word is matched to one of the first or last few words
 *    of a live chunk, its model time is pinned to that live word's time,
 *    which is exact at the chunk's edge and close beside it; the model's times
 *    between pins are scaled to fit (`boundaryWarp`). Only near the edges:
 *    a chunk's words are not spread evenly in time -- live text drops words,
 *    and people speed up and slow down -- so the even spread placed sentences
 *    up to 6 s out on a real recording when used for every sentence, and
 *    pinning at edges placed six of seven checked sentences exactly. Segments
 *    with no live text (a failed chunk, a spending limit) fall between pins
 *    like any other.
 * 4. Only if no edge can be pinned, each matched segment goes where its live
 *    words are, and the rest between those.
 */
export function anchorToLive(
  segments: TranscriptSegment[],
  live: LiveLine[],
  spans: SpeechSpan[],
  window: AlignWindow,
): { starts: number[]; ends: number[]; anchored: number } | null {
  if (segments.length === 0) return null;
  const ids = new Map<string, number>();
  const idOf = (token: string) => {
    let id = ids.get(token);
    if (id === undefined) ids.set(token, (id = ids.size));
    return id;
  };

  // Live words and their times.
  const liveIds: number[] = [];
  const liveStarts: number[] = [];
  const liveEnds: number[] = [];
  const lines = live
    .filter((l) => Number.isFinite(l.start) && Number.isFinite(l.end) && l.end > l.start && typeof l.text === 'string')
    .sort((a, b) => a.start - b.start);
  /** Where each chunk's words begin in the live words. */
  const lineFirst: number[] = [];
  for (const line of lines) {
    const tokens = tokenize(line.text);
    if (tokens.length === 0) continue;
    lineFirst.push(liveIds.length);
    const speech = clipSpans(spans, line);
    const pieces = speech.length > 0 ? speech : [{ start: line.start, end: line.end }];
    const total = pieces.reduce((sum, p) => sum + (p.end - p.start), 0);
    const at = speechClock(pieces);
    tokens.forEach((token, k) => {
      liveIds.push(idOf(token));
      liveStarts.push(at((k / tokens.length) * total));
      liveEnds.push(at(((k + 1) / tokens.length) * total));
    });
  }
  if (liveIds.length === 0) return null;
  lineFirst.push(liveIds.length);
  for (let j = 1; j < liveStarts.length; j++) {
    liveStarts[j] = Math.max(liveStarts[j]!, liveStarts[j - 1]!);
  }

  // The transcript's words, each with the time the model implies for it.
  const fit = linearFit(segments, spans);
  const words: number[] = [];
  const wordTimes: number[] = [];
  const firstWord: number[] = [];
  const modelStarts: number[] = [];
  const modelEnds: number[] = [];
  for (const s of segments) {
    firstWord.push(words.length);
    const tokens = tokenize(s.text);
    tokens.forEach((token, k) => {
      words.push(idOf(token));
      modelStarts.push(s.start + ((s.end - s.start) * k) / tokens.length);
      modelEnds.push(s.start + ((s.end - s.start) * (k + 1)) / tokens.length);
      const t = fit(s.start + ((s.end - s.start) * k) / tokens.length);
      // Kept in order, so each word's band starts no earlier than the last's.
      wordTimes.push(Math.max(t, wordTimes[wordTimes.length - 1] ?? t));
    });
  }
  firstWord.push(words.length);
  if (words.length === 0) return null;

  const pairs = alignWords(words, wordTimes, liveIds, liveStarts);
  if (!pairs) return null;

  // Segments placed by the live text.
  const starts: Array<number | undefined> = [];
  const ends: Array<number | undefined> = [];
  let anchored = 0;
  segments.forEach((_, k) => {
    const from = firstWord[k]!;
    const to = firstWord[k + 1]!;
    let matched = 0;
    let first = -1;
    let last = -1;
    for (let w = from; w < to; w++) {
      const j = pairs.partner[w]!;
      if (j < 0) continue;
      if (first < 0) first = j;
      last = j;
      if (pairs.exact[w]) matched++;
    }
    const length = to - from;
    if (length > 0 && matched >= Math.min(2, length) && matched >= MIN_MATCHED_SHARE * length) {
      starts[k] = liveStarts[first]!;
      ends[k] = Math.max(liveEnds[last]!, liveStarts[first]!);
      anchored++;
    }
  });
  if (anchored === 0) return null;

  // Preferred: the model's times, pinned at every chunk boundary.
  const warp = boundaryWarp(pairs, modelStarts, modelEnds, liveStarts, liveEnds, lineFirst);
  if (warp) {
    return {
      starts: segments.map((s) => clampTo(warp(s.start), window)),
      ends: segments.map((s) => clampTo(warp(s.end), window)),
      anchored,
    };
  }

  // Otherwise each matched segment where its live words are, and the rest
  // between their placed neighbours.
  const placed = segments.flatMap((_, k) => (starts[k] === undefined ? [] : [k]));
  const out = { starts: [] as number[], ends: [] as number[], anchored };
  let next = 0;
  segments.forEach((s, k) => {
    if (starts[k] !== undefined) {
      out.starts.push(starts[k]!);
      out.ends.push(ends[k]!);
      if (placed[next] === k) next++;
      return;
    }
    const before = placed[next - 1];
    const after = placed[next];
    const map = between(segments, starts, before, after);
    out.starts.push(clampTo(map(s.start), window));
    out.ends.push(clampTo(map(s.end), window));
  });
  return out;
}

/** How many live words in from a chunk's edge its first or last match may be. */
const EDGE_WORDS = 4;
/**
 * Exact matches in a row needed to pin a chunk's edge. Two, not more: live
 * text mishears often enough that a longer run near every edge is rare, and
 * an edge left unpinned lets the drift between its neighbours go unchecked.
 */
const MIN_PIN_RUN = 2;

/**
 * A map from the model's time to recording time, pinned at the live chunks'
 * edges, or null if no edge could be pinned.
 *
 * A chunk's edges are exact recording times: its first word starts at the
 * chunk's start, or at the first speech after it if the chunk starts in a
 * pause, and its last word ends at the chunk's end or the last speech before
 * it. Where one of the first or last few live words of a chunk is matched to
 * a transcript word, that word's model time is pinned there. Between pins,
 * the model's times are scaled to fit.
 */
function boundaryWarp(
  pairs: { partner: Int32Array; exact: Uint8Array },
  modelStarts: number[],
  modelEnds: number[],
  liveStarts: number[],
  liveEnds: number[],
  lineFirst: number[],
): ((t: number) => number) | null {
  const m = lineFirst[lineFirst.length - 1]!;
  const { partner, exact } = pairs;
  // Pinned only by a run of exact matches. Beside a stretch with no live text
  // (a failed chunk), a lone match is ambiguous: the same character said again
  // inside that stretch aligns at exactly the same cost, and a pin there
  // squeezed twenty seconds of transcript into the chunk before it.
  //
  // Run lengths in one pass: walking out from every word was quadratic in a
  // long run, and four hours of the same words repeated blocked the server
  // for seconds. A run is exact matches whose partners follow on one by one.
  const runLength = new Int32Array(partner.length);
  for (let from = 0, k = 1; k <= partner.length; k++) {
    const continues =
      k < partner.length && exact[k] === 1 && exact[k - 1] === 1 && partner[k] === partner[k - 1]! + 1;
    if (continues) continue;
    runLength.fill(k - from, from, k);
    from = k;
  }
  const pinned = (w: number) => exact[w] === 1 && runLength[w]! >= MIN_PIN_RUN;
  const wordOf = new Int32Array(m).fill(-1);
  partner.forEach((j, w) => {
    if (j >= 0 && pinned(w)) wordOf[j] = w;
  });

  // The live words' times come from spreading each chunk's words over the
  // speech in it, which starts at the chunk's start (or the first speech after
  // it) and ends at its end (or the last speech before it). So they are exact
  // at a chunk's edges and close for the few words next to them -- and only
  // there: the middle of a chunk is where the spread goes wrong.
  //
  // A pin also needs the transcript to agree that its word is at an edge: few
  // transcript words unmatched just before it (or after, at a chunk's end).
  // When live text missed the first sentence of a chunk, its first word is
  // mid-chunk, and the missed sentence shows up as a run of transcript words
  // with no live partner right before it.
  const unmatchedRun = (w: number, step: 1 | -1) => {
    let run = 0;
    for (let k = w + step; k >= 0 && k < partner.length && partner[k]! < 0; k += step) run++;
    return run;
  };
  const anchors: Array<[number, number]> = [];
  for (let c = 0; c + 1 < lineFirst.length; c++) {
    const from = lineFirst[c]!;
    const to = lineFirst[c + 1]!;
    for (let j = from; j < Math.min(to, from + EDGE_WORDS); j++) {
      const w = wordOf[j]!;
      if (w < 0) continue;
      if (unmatchedRun(w, -1) < EDGE_WORDS) anchors.push([modelStarts[w]!, liveStarts[j]!]);
      break;
    }
    for (let j = to - 1; j >= Math.max(from, to - EDGE_WORDS); j--) {
      const w = wordOf[j]!;
      if (w < 0) continue;
      if (unmatchedRun(w, 1) < EDGE_WORDS) anchors.push([modelEnds[w]!, liveEnds[j]!]);
      break;
    }
  }

  // Both times must rise from pin to pin. Where two pins disagree -- the model
  // leaves no pause between two sentences that a chunk edge falls between,
  // so one model time is pinned to both the end of speech and its restart --
  // the later one wins: starts are what clips are cut by, and an end is
  // snapped to the speech separately.
  anchors.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const kept: Array<[number, number]> = [];
  for (const a of anchors) {
    while (kept.length > 0 && kept[kept.length - 1]![0] >= a[0] - 1e-9) {
      if (kept[kept.length - 1]![1] > a[1]) break;
      kept.pop();
    }
    const last = kept[kept.length - 1];
    if (!last || (a[0] > last[0] + 1e-9 && a[1] > last[1])) kept.push(a);
  }
  if (kept.length === 0) return null;
  // Beyond the outermost pins, carry on at the slope of the nearest two: the
  // drift is still drifting there. Bounded like the linear fit.
  const slope = (a: [number, number] | undefined, b: [number, number] | undefined) =>
    a && b ? Math.min(MAX_SCALE, Math.max(MIN_SCALE, (b[1] - a[1]) / (b[0] - a[0]))) : 1;
  const head = slope(kept[0], kept[1]);
  const tail = slope(kept[kept.length - 2], kept[kept.length - 1]);
  return (t) => {
    let k = 0;
    while (k < kept.length && kept[k]![0] <= t) k++;
    const a = kept[k - 1];
    const b = kept[k];
    if (a && b) return a[1] + ((t - a[0]) * (b[1] - a[1])) / (b[0] - a[0]);
    if (a) return a[1] + (t - a[0]) * tail;
    return b![1] + (t - b![0]) * head;
  };
}

/**
 * Banded edit-distance alignment of the transcript's words to the live words.
 * `partner[w]` is the live word aligned to word w (matching or not), or -1;
 * `exact[w]` says whether they are the same word. Null if even the narrowest
 * band is over the memory cap.
 *
 * Leading and trailing live words cost nothing to skip: live text can start
 * before or run past what the transcript covers.
 */
function alignWords(
  words: number[],
  wordTimes: number[],
  liveIds: number[],
  liveTimes: number[],
): { partner: Int32Array; exact: Uint8Array } | null {
  const n = words.length;
  const m = liveIds.length;
  // Live words before time t.
  const countBefore = (t: number, inclusive: boolean) => {
    let lo = 0;
    let hi = m;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const v = liveTimes[mid]!;
      if (v < t || (inclusive && v === t)) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  // Row i covers the first i transcript words; columns are how many live words
  // are used up, from lo[i] to hi[i].
  const lo = new Int32Array(n + 1);
  const hi = new Int32Array(n + 1);
  const rowStart = new Float64Array(n + 2);
  let band = LIVE_BAND_SECONDS;
  for (;;) {
    for (let i = 1; i <= n; i++) {
      const t = wordTimes[i - 1]!;
      lo[i] = countBefore(t - band, false);
      hi[i] = countBefore(t + band, true);
    }
    lo[0] = 0;
    hi[0] = hi[1]!;
    // Overlapping rows: a long silence in the transcript must not leave a row
    // the previous one cannot reach.
    for (let i = 1; i <= n; i++) lo[i] = Math.min(lo[i]!, hi[i - 1]!);
    for (let i = 0; i <= n; i++) rowStart[i + 1] = rowStart[i]! + (hi[i]! - lo[i]! + 1);
    if (rowStart[n + 1]! <= MAX_ALIGN_CELLS) break;
    band /= 2;
    if (band < MIN_LIVE_BAND_SECONDS) return null;
  }

  let widest = 0;
  for (let i = 0; i <= n; i++) widest = Math.max(widest, hi[i]! - lo[i]! + 1);
  const steps = new Uint8Array(rowStart[n + 1]!);
  let previous = new Int32Array(widest); // row 0: free start anywhere in its band
  let current = new Int32Array(widest);

  for (let i = 1; i <= n; i++) {
    const word = words[i - 1]!;
    const plo = lo[i - 1]!;
    const phi = hi[i - 1]!;
    const clo = lo[i]!;
    const chi = hi[i]!;
    const base = rowStart[i]!;
    for (let j = clo; j <= chi; j++) {
      let best = Number.MAX_SAFE_INTEGER;
      let step = UP;
      if (j - 1 >= plo && j - 1 <= phi) {
        best = previous[j - 1 - plo]! + (liveIds[j - 1] === word ? 0 : 1);
        step = DIAGONAL;
      }
      if (j <= phi) {
        // j >= plo always holds: rows only move right.
        const up = previous[j - plo]! + 1;
        if (up < best) {
          best = up;
          step = UP;
        }
      }
      if (j > clo) {
        const left = current[j - 1 - clo]! + 1;
        if (left < best) {
          best = left;
          step = LEFT;
        }
      }
      current[j - clo] = best;
      steps[base + j - clo] = step;
    }
    [previous, current] = [current, previous];
  }

  // Free end: the cheapest cell of the last row.
  let j = lo[n]!;
  for (let k = lo[n]!; k <= hi[n]!; k++) {
    if (previous[k - lo[n]!]! < previous[j - lo[n]!]!) j = k;
  }
  const partner = new Int32Array(n).fill(-1);
  const exact = new Uint8Array(n);
  let i = n;
  while (i > 0) {
    const step = steps[rowStart[i]! + j - lo[i]!]!;
    if (step === DIAGONAL) {
      partner[i - 1] = j - 1;
      exact[i - 1] = liveIds[j - 1] === words[i - 1] ? 1 : 0;
      i--;
      j--;
    } else if (step === UP) {
      i--;
    } else {
      j--;
    }
  }
  return { partner, exact };
}

/** Recording time at `elapsed` seconds of speech into `pieces`. */
function speechClock(pieces: SpeechSpan[]): (elapsed: number) => number {
  return (elapsed) => {
    let left = elapsed;
    for (const p of pieces) {
      const length = p.end - p.start;
      if (left <= length) return p.start + left;
      left -= length;
    }
    return pieces[pieces.length - 1]!.end;
  };
}

/**
 * The map for a segment between two placed segments: straight-line between
 * them in the model's time, or the nearest one's shift beyond either end.
 */
function between(
  segments: TranscriptSegment[],
  starts: Array<number | undefined>,
  before: number | undefined,
  after: number | undefined,
): (t: number) => number {
  const a = before === undefined ? undefined : { model: segments[before]!.start, real: starts[before]! };
  const b = after === undefined ? undefined : { model: segments[after]!.start, real: starts[after]! };
  if (a && b && b.model > a.model) {
    const scale = (b.real - a.real) / (b.model - a.model);
    return (t) => a.real + (t - a.model) * scale;
  }
  const near = a ?? b;
  return near ? (t) => t + (near.real - near.model) : (t) => t;
}

/* ------------------------------------------------- fitting and snapping --- */

/** Outside this range the fit is more likely wrong than the transcript is. */
const MIN_SCALE = 0.8;
const MAX_SCALE = 1.25;
/**
 * How far a boundary may move to reach a speech onset or offset. On real
 * speech there is an onset every second or two, so anything wider is as
 * likely to reach the neighbouring phrase as the right one.
 */
const SNAP_SECONDS = 1.0;
/** Shortest segment, and smallest step between starts, that settling leaves. */
const MIN_SEGMENT_SECONDS = 0.1;

/**
 * Map the transcript's first start onto the first speech and its last end onto
 * the last, linearly; the identity if there is no speech or the scale is out
 * of range.
 */
function linearFit(segments: TranscriptSegment[], spans: SpeechSpan[]): (t: number) => number {
  const first = spans[0];
  const last = spans[spans.length - 1];
  if (!first || !last) return (t) => t;
  let t0 = Number.POSITIVE_INFINITY;
  let t1 = Number.NEGATIVE_INFINITY;
  for (const s of segments) {
    t0 = Math.min(t0, s.start);
    t1 = Math.max(t1, s.end);
  }
  if (!(t1 > t0)) return (t) => t;
  const scale = (last.end - first.start) / (t1 - t0);
  if (!(scale >= MIN_SCALE && scale <= MAX_SCALE)) return (t) => t;
  return (t) => first.start + (t - t0) * scale;
}

/**
 * Turn estimated times into final ones.
 *
 * Each start moves to the nearest speech onset within 1 s, so a clip begins
 * as the sentence does. Starts stay in the order they came in, at least
 * 100 ms apart: two segments of one unbroken stretch of speech (a speaker
 * change with no pause) would otherwise both take the same onset, and the
 * later one keeps its estimate instead. Each end moves to the nearest offset
 * within 1 s, but never past the next segment's start: a clip of one
 * sentence must not play the start of the next. An end that would run into
 * the next start stops where speech last stopped before it instead, since
 * the model often gives one sentence's end as the next one's start and the
 * pause between belongs to neither. Each end stays after its start.
 */
function settle(
  segments: TranscriptSegment[],
  startEstimates: number[],
  endEstimates: number[],
  spans: SpeechSpan[],
  window: AlignWindow,
): TranscriptSegment[] {
  const onsets = spans.map((s) => s.start);
  const offsets = spans.map((s) => s.end);

  // Nothing is said before the first speech or after the last.
  const said = spans.length > 0 ? { start: onsets[0]!, end: offsets[offsets.length - 1]! } : window;

  const starts: number[] = [];
  segments.forEach((_, k) => {
    const estimate = clampTo(startEstimates[k]!, said);
    const floor = k === 0 ? Number.NEGATIVE_INFINITY : starts[k - 1]! + MIN_SEGMENT_SECONDS;
    const snapped = nearestWithin(onsets, estimate, SNAP_SECONDS) ?? estimate;
    starts.push(snapped >= floor ? snapped : Math.max(estimate, floor));
  });

  return segments.map((segment, k) => {
    const start = starts[k]!;
    const next = starts[k + 1] ?? Number.POSITIVE_INFINITY;
    const estimate = Math.max(start, clampTo(endEstimates[k]!, said));
    let end = nearestWithin(offsets, estimate, SNAP_SECONDS) ?? estimate;
    if (end >= next) {
      const stop = lastAtOrBefore(offsets, next);
      end = stop !== undefined && stop > start ? stop : next;
    }
    if (end <= start) {
      // A segment the snap or its neighbour squeezed to nothing: as long as the
      // model said it was, up to the next start.
      const length = Math.max(MIN_SEGMENT_SECONDS, segment.end - segment.start);
      end = Math.min(start + length, next);
    }
    return { ...segment, start: round(start), end: round(end) };
  });
}

/** Spans cut to a window, dropping those outside it. */
function clipSpans(spans: SpeechSpan[], window: AlignWindow): SpeechSpan[] {
  return spans
    .map((s) => ({ start: Math.max(s.start, window.start), end: Math.min(s.end, window.end) }))
    .filter((s) => s.end > s.start);
}

function clampTo(t: number, window: AlignWindow): number {
  return Math.min(Math.max(t, window.start), window.end);
}

/** The value in sorted `values` closest to `target`, if one is within `limit`. */
function nearestWithin(values: number[], target: number, limit: number): number | undefined {
  // Binary search for the first value at or after the target.
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((values[mid] ?? 0) < target) lo = mid + 1;
    else hi = mid;
  }
  let best: number | undefined;
  for (const candidate of [values[lo - 1], values[lo]]) {
    if (candidate === undefined) continue;
    const distance = Math.abs(candidate - target);
    if (distance <= limit && (best === undefined || distance < Math.abs(best - target))) {
      best = candidate;
    }
  }
  return best;
}

/** The last value in sorted `values` at or before `target`. */
function lastAtOrBefore(values: number[], target: number): number | undefined {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((values[mid] ?? 0) <= target) lo = mid + 1;
    else hi = mid;
  }
  return values[lo - 1];
}

/** Millisecond precision: finer means nothing at 100 ms frames, and reads badly. */
function round(seconds: number): number {
  return Math.round(seconds * 1000) / 1000;
}
