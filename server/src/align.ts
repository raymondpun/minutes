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
 * the end, and a clip of a quote played the sentence next to it. The audio
 * itself says where speech starts and stops, for free, so the transcript is
 * fitted to it: first stretched onto the span of speech, then each boundary
 * moved to the nearest place the signal level says speech starts or stops.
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

/** Outside this range the fit is more likely wrong than the transcript is. */
const MIN_SCALE = 0.8;
const MAX_SCALE = 1.25;
/** How far a boundary may move to reach a speech onset or offset. */
const SNAP_SECONDS = 1.5;
/** Shortest segment the snap step will leave behind. */
const MIN_SEGMENT_SECONDS = 0.1;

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

/**
 * Fit a transcript's times to the speech in the audio it was made from.
 *
 * 1. Fit: the transcript's first start goes to the first speech in `window`
 *    and its last end to the last speech, with everything between scaled
 *    linearly. Drift measured so far is a steady stretch plus an offset, which
 *    is exactly what this undoes. Skipped when the implied scale is outside
 *    0.8–1.25: a change that large means the ends do not correspond (the
 *    model left out the first minute) and the fit would move every timestamp
 *    the wrong way.
 *
 *    The ends can fail to correspond inside that range too: a chair scraping
 *    before anyone spoke, or a last "thanks" the model left out, pulls the
 *    whole fit by seconds. So the next few onsets and offsets in from each end
 *    are tried as well, and one of those pairs is used only if it puts
 *    strictly more of the transcript's boundaries on a speech boundary than
 *    the outermost pair does.
 * 2. Snap: each start moves to the nearest speech onset and each end to the
 *    nearest offset, within 1.5 s. A clip then begins as the sentence does,
 *    not half a word in or a breath before.
 *
 * Starts stay in the order they came in and each end stays after its start.
 * Pure: the same segments and spans always give the same answer.
 */
export function alignSegments(
  segments: TranscriptSegment[],
  spans: SpeechSpan[],
  window: AlignWindow,
): TranscriptSegment[] {
  const inWindow = spans
    .map((s) => ({ start: Math.max(s.start, window.start), end: Math.min(s.end, window.end) }))
    .filter((s) => s.end > s.start);
  const first = inWindow[0];
  const last = inWindow[inWindow.length - 1];
  if (segments.length === 0 || !first || !last) return segments.map((s) => ({ ...s }));

  const onsets = inWindow.map((s) => s.start);
  const offsets = inWindow.map((s) => s.end);
  const map = bestFit(segments, onsets, offsets);

  let previousStart = Number.NEGATIVE_INFINITY;
  return segments.map((segment) => {
    const mappedStart = map(segment.start);
    const mappedEnd = Math.max(mappedStart, map(segment.end));

    let start = nearestWithin(onsets, mappedStart, SNAP_SECONDS) ?? mappedStart;
    // Two segments inside one stretch of unbroken speech (a speaker change with
    // no pause) would both reach for the same onset. The later one keeps its
    // fitted time instead, which keeps it after the first.
    if (start <= previousStart) start = Math.max(mappedStart, previousStart);
    previousStart = start;

    let end = nearestWithin(offsets, mappedEnd, SNAP_SECONDS) ?? mappedEnd;
    if (end <= start) end = mappedEnd > start ? mappedEnd : start + MIN_SEGMENT_SECONDS;

    return { ...segment, start: round(start), end: round(end) };
  });
}

/** How many onsets and offsets in from each end are tried as the fit's ends. */
const FIT_CANDIDATES = 3;
/** A fitted boundary this close to a speech boundary counts as landing on it. */
const FIT_TOLERANCE_SECONDS = 0.3;

/**
 * The linear map from transcript time to recording time, or the identity when
 * the outermost pair of ends gives a scale out of range. See `alignSegments`.
 */
function bestFit(
  segments: TranscriptSegment[],
  onsets: number[],
  offsets: number[],
): (t: number) => number {
  let t0 = Number.POSITIVE_INFINITY;
  let t1 = Number.NEGATIVE_INFINITY;
  for (const s of segments) {
    t0 = Math.min(t0, s.start);
    t1 = Math.max(t1, s.end);
  }
  if (!(t1 > t0)) return (t) => t;

  let best: { a0: number; scale: number; score: number } | undefined;
  // Outermost pair first, so that on a tie it wins: it is the plain fit, and
  // the others are only there to catch the cases where it is wrong.
  for (let i = 0; i < Math.min(FIT_CANDIDATES, onsets.length); i++) {
    for (let j = 0; j < Math.min(FIT_CANDIDATES, offsets.length); j++) {
      const a0 = onsets[i]!;
      const a1 = offsets[offsets.length - 1 - j]!;
      const scale = (a1 - a0) / (t1 - t0);
      if (!(scale >= MIN_SCALE && scale <= MAX_SCALE)) {
        // The plain fit out of range means the transcript and the audio do not
        // match end to end, and an inner pair that happens to land in range
        // is no evidence that they do. Keep the model's times.
        if (i === 0 && j === 0) return (t) => t;
        continue;
      }
      let score = 0;
      for (const s of segments) {
        const start = a0 + (s.start - t0) * scale;
        const end = a0 + (s.end - t0) * scale;
        if (nearestWithin(onsets, start, FIT_TOLERANCE_SECONDS) !== undefined) score++;
        if (nearestWithin(offsets, end, FIT_TOLERANCE_SECONDS) !== undefined) score++;
      }
      if (!best || score > best.score) best = { a0, scale, score };
    }
  }
  if (!best) return (t) => t;
  const { a0, scale } = best;
  return (t) => a0 + (t - t0) * scale;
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

/** Millisecond precision: finer means nothing at 100 ms frames, and reads badly. */
function round(seconds: number): number {
  return Math.round(seconds * 1000) / 1000;
}
