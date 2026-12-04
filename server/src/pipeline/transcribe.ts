import { ThinkingLevel } from '@google/genai';
import { alignTranscript, readSpeechActivity } from '../align.js';
import { bytesPerSecond, config, WAV_HEADER_BYTES } from '../config.js';
import { audioPart, generateJson, type AudioRef } from '../gemini.js';
import * as gcs from '../gcs.js';
import { diarizedTranscriptPrompt, TRANSCRIPT_SCHEMA } from '../prompts.js';
import * as store from '../store.js';
import { pcmDurationSeconds, pcmToWav, secondsToByteOffset } from '../wav.js';
import type { TranscriptSegment } from '../types.js';

export const TRANSCRIBE_MAX_OUTPUT_TOKENS = 65_536;

interface RawSegments {
  segments: TranscriptSegment[];
}

/**
 * Produce the authoritative diarized transcript from the complete recording.
 *
 * Three routes, all ending in the same shape:
 *
 *   With GCS, up to TRANSCRIBE_PIECE_SECONDS
 *             -- the whole meeting goes to Gemini in one request. Best result,
 *                because the model hears every voice across the full duration
 *                and keeps its speaker labels stable throughout.
 *
 *   With GCS, longer
 *             -- one reply cannot hold the transcript: it is capped at 65,536
 *                tokens, which continuous speech fills in 1.5 to 2.3 hours.
 *                The recording goes in pieces of at most that length, each
 *                uploaded as its own object, in the same way as below.
 *
 *   Without   -- the recording is cut into overlapping segments small enough to
 *                send inline and transcribed in order, each one told which
 *                speakers have already been seen. Works with zero cloud setup;
 *                speaker labels drift a little more across seams, which the
 *                identification step then largely fixes because it works from
 *                names, not labels.
 *
 * Each finished piece or segment is saved, so a run resumed or tried again
 * pays only for the ones not yet done (see `transcribeInPieces`).
 *
 * Whenever the recording is on the local disk, the model's timestamps are then
 * put back on it (align.ts), from the live text and the speech in the audio:
 * they drift, and every quote's audio clip is cut by them. The archived-only
 * route has no local audio to fit to and keeps the model's times.
 */
export async function buildTranscript(
  meetingId: string,
  expectedAttendees: string[],
  onProgress: (message: string) => void,
): Promise<TranscriptSegment[]> {
  const totalBytes = await store.pcmSize(meetingId);

  if (totalBytes === 0) {
    // The local disk is empty, but on Cloud Run that is the normal state after
    // an instance is reclaimed -- and if the recording was already uploaded,
    // it is sitting complete in the bucket. Telling the user nothing was
    // recorded while their audio is safe in Cloud Storage is the worst
    // possible answer, so look there before giving up.
    if (await gcsAudioAvailable(meetingId)) {
      // By reference, so its length has to come from the stored object.
      const storedBytes = await gcs.audioBytes(meetingId);
      const storedSeconds = pcmDurationSeconds(storedBytes);
      const pieces = planTranscription(storedSeconds, storedBytes);
      if (pieces.length > 1) {
        onProgress('Transcribing the archived recording in parts');
        // Each piece is cut from the archived object by a range read and
        // streamed into an object of its own: nothing is downloaded whole.
        return transcribeInPieces({
          meetingId,
          expectedAttendees,
          onProgress,
          pieces,
          recordingBytes: storedBytes,
          label: 'transcribe-archived-piece',
          audio: async (piece, key) => ({
            ref: {
              gcsUri: await gcs.uploadPieceFromArchive(meetingId, key, piece.startByte, piece.endByte),
              mimeType: 'audio/wav',
            },
            seconds: pcmDurationSeconds(piece.endByte - piece.startByte),
          }),
        });
      }

      onProgress('Transcribing the archived recording');
      const result = await generateJson<RawSegments>({
        model: config.models.transcribe,
        label: 'transcribe-archived',
        meetingId,
        audioSeconds: storedSeconds,
        parts: [
          audioPart({
            gcsUri: `gs://${config.gcsBucket}/meetings/${meetingId}/audio.wav`,
            mimeType: 'audio/wav',
          }),
          {
            text: diarizedTranscriptPrompt({
              offsetSeconds: 0,
              knownSpeakers: [],
              expectedAttendees,
              isFirstSegment: true,
            }),
          },
        ],
        responseSchema: TRANSCRIPT_SCHEMA,
        maxOutputTokens: TRANSCRIBE_MAX_OUTPUT_TOKENS,
        // Transcription is perception, not reasoning. Unchecked, the model can
        // think for minutes and starve the transcript of output tokens.
        thinkingLevel: ThinkingLevel.MINIMAL,
      });
      return normalise(result.segments ?? [], 0);
    }
    throw new Error('No audio was recorded for this meeting.');
  }

  const totalSeconds = pcmDurationSeconds(totalBytes);
  const pieces = planTranscription(totalSeconds, totalBytes);

  if (config.gcsBucket) {
    onProgress('Uploading recording');
    // Streamed, not buffered: a two hour meeting is ~230 MB and reading it into
    // memory to prepend 44 bytes doubled that on an instance that is also still
    // holding the app.
    //
    // Uploaded whole even when it then goes in pieces: on Cloud Run the local
    // copy dies with the instance, and this is the copy a run interrupted from
    // here on carries on from (the archived route above).
    //
    // Unless it is already there: an uploaded recording was archived when it
    // was converted, or when it was confirmed.
    const archived = await gcs.audioMatchesFile(meetingId, store.pcmPath(meetingId), totalBytes).catch((err) => {
      console.warn(`[transcribe] could not compare the archived recording of ${meetingId}; uploading it:`, err);
      return false;
    });
    const uri = archived
      ? `gs://${config.gcsBucket}/meetings/${meetingId}/audio.wav`
      : await gcs.uploadAudioFromFile(meetingId, store.pcmPath(meetingId), totalBytes);

    if (pieces.length > 1) {
      const segments = await transcribeInPieces({
        meetingId,
        expectedAttendees,
        onProgress,
        pieces,
        recordingBytes: totalBytes,
        label: 'transcribe-piece',
        audio: async (piece, key) => ({
          ref: {
            gcsUri: await gcs.uploadPieceFromFile(
              meetingId,
              key,
              store.pcmPath(meetingId),
              piece.startByte,
              piece.endByte,
            ),
            mimeType: 'audio/wav',
          },
          seconds: pcmDurationSeconds(piece.endByte - piece.startByte),
        }),
      });
      return alignToAudio(meetingId, segments, totalSeconds);
    }

    onProgress(`Transcribing ${formatDuration(totalSeconds)} of audio in one pass`);
    const result = await generateJson<RawSegments>({
      model: config.models.transcribe,
      label: 'transcribe-full',
      meetingId,
      audioSeconds: totalSeconds,
      parts: [
        audioPart({ gcsUri: uri, mimeType: 'audio/wav' }),
        {
          text: diarizedTranscriptPrompt({
            offsetSeconds: 0,
            knownSpeakers: [],
            expectedAttendees,
            isFirstSegment: true,
          }),
        },
      ],
      responseSchema: TRANSCRIPT_SCHEMA,
      maxOutputTokens: TRANSCRIBE_MAX_OUTPUT_TOKENS,
      // Transcription is perception, not reasoning. Unchecked, the model can
      // think for minutes and starve the transcript of output tokens.
      thinkingLevel: ThinkingLevel.MINIMAL,
    });
    return alignToAudio(meetingId, normalise(result.segments ?? [], 0), totalSeconds);
  }

  if (pieces.length === 1) {
    onProgress(`Transcribing ${formatDuration(totalSeconds)} of audio`);
    const pcm = await store.readPcmRange(meetingId, 0, totalBytes);
    const result = await generateJson<RawSegments>({
      model: config.models.transcribe,
      label: 'transcribe-inline',
      meetingId,
      audioSeconds: pcmDurationSeconds(pcm.length),
      parts: [
        audioPart({ bytes: pcmToWav(pcm), mimeType: 'audio/wav' }),
        {
          text: diarizedTranscriptPrompt({
            offsetSeconds: 0,
            knownSpeakers: [],
            expectedAttendees,
            isFirstSegment: true,
          }),
        },
      ],
      responseSchema: TRANSCRIPT_SCHEMA,
      maxOutputTokens: TRANSCRIBE_MAX_OUTPUT_TOKENS,
      // Transcription is perception, not reasoning. Unchecked, the model can
      // think for minutes and starve the transcript of output tokens.
      thinkingLevel: ThinkingLevel.MINIMAL,
    });
    return alignToAudio(meetingId, normalise(result.segments ?? [], 0), totalSeconds);
  }

  // Segmented fallback: each segment sent inline.
  const segments = await transcribeInPieces({
    meetingId,
    expectedAttendees,
    onProgress,
    pieces,
    recordingBytes: totalBytes,
    label: 'transcribe-part',
    audio: async (piece) => {
      const pcm = await store.readPcmRange(meetingId, piece.startByte, piece.endByte);
      if (pcm.length === 0) return null;
      return {
        ref: { bytes: pcmToWav(pcm), mimeType: 'audio/wav' },
        seconds: pcmDurationSeconds(pcm.length),
      };
    },
  });
  // Aligned once, after the seams are settled, like the other routes. The live
  // text places every sentence on the recording directly, whichever call
  // transcribed it, so nothing is gained by aligning call by call -- and
  // dedupe matches the two copies of a seam sentence by the model's times.
  return alignToAudio(meetingId, segments, totalSeconds);
}

/** One request's share of the recording. */
interface Piece {
  /** From 0. */
  index: number;
  /** Seconds into the recording. */
  start: number;
  end: number;
  /** The same span in bytes of PCM, on sample boundaries. */
  startByte: number;
  endByte: number;
}

/**
 * The requests the final transcript takes: one piece, or several overlapping
 * ones -- inline-sized segments without a bucket, pieces of at most
 * TRANSCRIBE_PIECE_SECONDS with one. The same plan prices the run (estimate.ts),
 * so what is offered and what is sent cannot disagree.
 */
function planTranscription(totalSeconds: number, totalBytes: number): Piece[] {
  if (config.gcsBucket) {
    // Spread evenly. Cut at the full length, a recording of a round number of
    // hours ends in a piece of a few seconds -- one more request, and a
    // "part 4 of 4" with nothing in it.
    return planPieces(totalSeconds, totalBytes, config.transcribePieceSeconds, true);
  }
  if (totalBytes + WAV_HEADER_BYTES <= config.maxInlineAudioBytes) {
    return planPieces(totalSeconds, totalBytes, Number.POSITIVE_INFINITY, false);
  }
  return planPieces(totalSeconds, totalBytes, config.segmentSeconds, false);
}

/**
 * Overlapping pieces of at most `maxSeconds` covering the recording.
 *
 * Without `spread` every piece but the last is exactly `maxSeconds` long, as
 * the segments always were; with it they all have the same length.
 */
function planPieces(
  totalSeconds: number,
  totalBytes: number,
  maxSeconds: number,
  spread: boolean,
): Piece[] {
  const overlap = config.segmentOverlapSeconds;
  const whole = totalBytes - (totalBytes % 2);
  const count = pieceCountFor(totalSeconds, maxSeconds);
  if (count === 1) {
    return [{ index: 0, start: 0, end: totalSeconds, startByte: 0, endByte: whole }];
  }
  const span = spread ? (totalSeconds + (count - 1) * overlap) / count : maxSeconds;
  const stride = span - overlap;
  const pieces: Piece[] = [];
  for (let i = 0; i < count; i++) {
    const start = i * stride;
    if (start >= totalSeconds) break;
    const last = i === count - 1;
    const end = last ? totalSeconds : Math.min(totalSeconds, start + span);
    pieces.push({
      index: i,
      start,
      end,
      startByte: secondsToByteOffset(start),
      endByte: last ? whole : Math.min(whole, secondsToByteOffset(end)),
    });
  }
  return pieces;
}

function pieceCountFor(totalSeconds: number, maxSeconds: number): number {
  const stride = maxSeconds - config.segmentOverlapSeconds;
  // Counted by stride, the last segment is often a one-second runt whose output
  // is then filtered away entirely -- a wasted model call and a misleading
  // "part 11 of 11". Each segment is stride + overlap long, so count from that.
  return totalSeconds <= maxSeconds ? 1 : Math.ceil((totalSeconds - maxSeconds) / stride) + 1;
}

/** A finished piece as saved: what it was cut from, and what came back. */
interface SavedPiece {
  piece: number;
  of: number;
  start: number;
  end: number;
  /** Length of the recording it was cut from. Saved pieces of any other are not used. */
  recordingBytes: number;
  /** In meeting time, clamped to the piece; before the seams are settled. */
  segments: TranscriptSegment[];
}

const pieceKeyOf = (piece: Piece) => String(piece.index + 1).padStart(2, '0');

/**
 * Transcribe overlapping pieces in order, each told which speakers the ones
 * before it heard, and stitch them: every piece owns half of each overlap, and
 * a sentence heard on both sides of a seam is kept once.
 *
 * Each finished piece is saved -- in the meeting folder, and with a bucket
 * beside the meeting's documents there -- before the next starts. A run that
 * is resumed or tried again uses those and pays only for the rest; the
 * speakers each remaining piece is told about are the same as the first time.
 * They are discarded once the transcript is saved (`discardTranscriptPieces`).
 */
async function transcribeInPieces(run: {
  meetingId: string;
  expectedAttendees: string[];
  onProgress: (message: string) => void;
  pieces: Piece[];
  recordingBytes: number;
  /** Each call is labelled this, then its piece number. */
  label: string;
  /** A piece's audio as sent, and its length; null if it has none. */
  audio: (piece: Piece, key: string) => Promise<{ ref: AudioRef; seconds: number } | null>;
}): Promise<TranscriptSegment[]> {
  const { meetingId, pieces } = run;
  const overlap = config.segmentOverlapSeconds;
  const count = pieces.length;

  // What another instance finished before this one took over, and nothing
  // that re-processing from scratch has discarded since.
  await gcs.replaceTranscriptPieces(meetingId, store.transcriptPiecesDir(meetingId));

  const all: TranscriptSegment[] = [];
  const knownSpeakers = new Set<string>();
  /** Where one piece's audio ends and the next begins. */
  const seams: number[] = [];

  for (const piece of pieces) {
    const i = piece.index;
    const key = pieceKeyOf(piece);
    let shifted = savedSegments(
      await store.readTranscriptPiece(meetingId, key),
      piece,
      count,
      run.recordingBytes,
    );

    if (shifted) {
      console.log(`[transcribe] ${meetingId}: part ${i + 1} of ${count} was already done`);
    } else {
      run.onProgress(`Transcribing part ${i + 1} of ${count} (${formatRange(piece.start, piece.end)})`);
      const audio = await run.audio(piece, key);
      if (!audio) continue;

      const result = await generateJson<RawSegments>({
        model: config.models.transcribe,
        label: `${run.label}-${i + 1}`,
        meetingId,
        audioSeconds: audio.seconds,
        parts: [
          audioPart(audio.ref),
          {
            text: diarizedTranscriptPrompt({
              offsetSeconds: piece.start,
              knownSpeakers: [...knownSpeakers],
              expectedAttendees: run.expectedAttendees,
              isFirstSegment: i === 0,
            }),
          },
        ],
        responseSchema: TRANSCRIPT_SCHEMA,
        maxOutputTokens: TRANSCRIBE_MAX_OUTPUT_TOKENS,
        // Transcription is perception, not reasoning. Unchecked, the model can
        // think for minutes and starve the transcript of output tokens.
        thinkingLevel: ThinkingLevel.MINIMAL,
      });

      // Clamp to the piece's own length. A model that reports a timestamp
      // beyond the clip it was given -- which happens -- would otherwise put a
      // quote minutes away from where it was actually said, and the citation
      // would look perfectly plausible while pointing at the wrong moment.
      shifted = normalise(result.segments ?? [], piece.start, piece.end - piece.start);

      const saved: SavedPiece = {
        piece: i + 1,
        of: count,
        start: piece.start,
        end: piece.end,
        recordingBytes: run.recordingBytes,
        segments: shifted,
      };
      const text = JSON.stringify(saved);
      await store.writeTranscriptPiece(meetingId, key, text);
      // Before the next piece is paid for: the bucket is what another
      // instance resumes from.
      await gcs.saveTranscriptPiece(meetingId, key, text);
    }

    for (const s of shifted) knownSpeakers.add(s.speaker);

    // Each piece owns a half-open slice of the timeline, splitting every
    // overlap down the middle. The previous filter was a lower bound only, so
    // the trailing half of each overlap was claimed by both neighbours -- about
    // five seconds of speech transcribed and emitted twice at every seam, which
    // dedupe only catches when the two renderings come out character-identical.
    const next = pieces[i + 1];
    const from = i === 0 ? Number.NEGATIVE_INFINITY : piece.start + overlap / 2;
    const until = next ? next.start + overlap / 2 : Number.POSITIVE_INFINITY;
    if (i > 0) seams.push(piece.start);
    all.push(...shifted.filter((s) => s.start >= from && s.start < until));
  }

  // Sorted per piece, but never across them until now. Piece boundaries do
  // not guarantee ordering once anything has been clamped or dropped, and the
  // transcript is read top to bottom by both the model drafting the minutes and
  // the human checking them.
  all.sort((a, b) => a.start - b.start);
  return dedupe(all, seams);
}

/** A saved piece's segments, if it is this piece of this recording. */
function savedSegments(
  raw: unknown,
  piece: Piece,
  count: number,
  recordingBytes: number,
): TranscriptSegment[] | null {
  const saved = raw as Partial<SavedPiece> | null;
  if (
    !saved ||
    saved.piece !== piece.index + 1 ||
    saved.of !== count ||
    saved.start !== piece.start ||
    saved.end !== piece.end ||
    saved.recordingBytes !== recordingBytes ||
    !Array.isArray(saved.segments)
  ) {
    return null;
  }
  return saved.segments.filter(
    (s) =>
      s &&
      typeof s.text === 'string' &&
      typeof s.speaker === 'string' &&
      Number.isFinite(s.start) &&
      Number.isFinite(s.end),
  );
}

/**
 * Forget the finished pieces of a transcript, here and in the bucket, and the
 * pieces of the recording uploaded for them. For once the transcript is saved,
 * and before re-processing from scratch.
 *
 * Throws if the saved pieces could not be removed from the bucket: a run that
 * is meant to start over would otherwise quietly reuse them. The recording's
 * pieces are only logged when they fail -- a new run uploads its own over
 * them, and the bucket's lifecycle rule on recordings catches what is left.
 */
export async function discardTranscriptPieces(meetingId: string): Promise<void> {
  await store.discardTranscriptPieces(meetingId);
  if (!config.gcsBucket) return;
  await gcs
    .deletePieceAudio(meetingId)
    .catch((err) => console.warn(`[transcribe] could not delete the recording's pieces for ${meetingId}:`, err));
  await gcs.deleteTranscriptPieces(meetingId);
}

/**
 * The transcript with its times put back on the local recording, or untouched
 * if that fails. Timing is a refinement: a transcript with the model's own
 * times is still a transcript, so nothing here may fail the stage that paid
 * for it.
 */
async function alignToAudio(
  meetingId: string,
  segments: TranscriptSegment[],
  totalSeconds: number,
): Promise<TranscriptSegment[]> {
  try {
    const [speech, live] = await Promise.all([
      readSpeechActivity(store.pcmPath(meetingId)),
      store.readLive(meetingId),
    ]);
    const result = alignTranscript(segments, speech, live, { start: 0, end: totalSeconds });
    console.log(
      `[align] ${meetingId}: ${result.method}` +
        (result.method === 'live' ? `, ${result.anchored} of ${segments.length} segments matched to live text` : ''),
    );
    return result.segments;
  } catch (err) {
    console.warn(`[align] kept the model's timings for ${meetingId}:`, err);
    return segments;
  }
}

/**
 * Clamp nonsense, shift into meeting-relative time, drop empties.
 *
 * `duration` bounds the timestamps to the clip the model was actually given.
 * Without it a hallucinated timestamp lands wherever the model imagined, and
 * since every quote in the minutes is cited by time, a wrong one is worse than
 * a missing one -- it looks correct.
 */
function normalise(
  segments: TranscriptSegment[],
  offset: number,
  duration = Number.POSITIVE_INFINITY,
): TranscriptSegment[] {
  return segments
    .filter((s) => s && typeof s.text === 'string' && s.text.trim().length > 0)
    .map((s) => {
      const start = clamp(Number(s.start) || 0, 0, duration);
      const end = clamp(Number(s.end) || 0, start, duration);
      return {
        start: start + offset,
        end: end + offset,
        speaker: (s.speaker || 'Speaker 1').trim(),
        text: s.text.trim(),
        language: s.language,
      };
    })
    .sort((a, b) => a.start - b.start);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * Remove the double-transcription of the overlap between two segments.
 *
 * Matched on text rather than time, because the two segments estimate timings
 * independently and give the same sentence slightly different ones.
 *
 * Restricted to the neighbourhood of a seam. Run across the whole transcript it
 * deletes real speech: in a two hour meeting somebody says 「係」 at 10:00 and
 * somebody else says 「係」 at 10:04, and one of them silently disappears
 * nowhere near a segment boundary. Short confirmations are exactly the words
 * people repeat, so a global text match is guaranteed to eat some of them.
 */
function dedupe(segments: TranscriptSegment[], seams: number[]): TranscriptSegment[] {
  if (seams.length === 0) return segments;

  const WINDOW = config.segmentOverlapSeconds * 2;
  const nearSeam = (t: number) => seams.some((seam) => Math.abs(t - seam) <= WINDOW);

  // Short utterances are never worth de-duplicating. Three people answering a
  // roll call two seconds apart all normalise to "present", and a vote is a row
  // of identical "aye"s -- collapsing those silently falsifies an attendance or
  // voting record, which is the one thing these minutes exist to get right.
  // A duplicated 「係」 costs nothing; a deleted vote costs everything.
  const MIN_DEDUPE_LENGTH = 12;

  const out: TranscriptSegment[] = [];
  for (const s of segments) {
    const duplicate =
      nearSeam(s.start) &&
      normaliseText(s.text).length >= MIN_DEDUPE_LENGTH &&
      out.some(
        (prev) =>
          Math.abs(prev.start - s.start) < 6 &&
          normaliseText(prev.text) === normaliseText(s.text),
      );
    if (!duplicate) out.push(s);
  }
  return out;
}

function normaliseText(t: string): string {
  return t.replace(/[\s\p{P}]/gu, '').toLowerCase();
}

/**
 * How many model calls the final transcript takes, and the most audio any one
 * of them is sent: one call for the whole recording, unless it is too long to
 * send inline without a bucket, or too long for one reply with one.
 */
export function transcriptionPlan(totalSeconds: number): { calls: number; longestSeconds: number } {
  const pieces = planTranscription(totalSeconds, Math.ceil(totalSeconds * bytesPerSecond));
  return {
    calls: pieces.length,
    longestSeconds: Math.max(0, ...pieces.map((p) => p.end - p.start)),
  };
}

export function transcriptionCalls(totalSeconds: number): number {
  return transcriptionPlan(totalSeconds).calls;
}

async function gcsAudioAvailable(meetingId: string): Promise<boolean> {
  if (!config.gcsBucket) return false;
  try {
    return await gcs.audioExists(meetingId);
  } catch {
    return false;
  }
}

export function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return m > 0 ? `${m}m ${s.toString().padStart(2, '0')}s` : `${s}s`;
}

/** "5:20–10:30", or "1:00:00–2:00:00" once the range reaches an hour. */
function formatRange(start: number, end: number): string {
  const hours = end >= 3_600;
  const clock = (seconds: number) => {
    const whole = Math.floor(seconds);
    const h = Math.floor(whole / 3_600);
    const m = Math.floor((whole % 3_600) / 60);
    const s = (whole % 60).toString().padStart(2, '0');
    return hours ? `${h}:${m.toString().padStart(2, '0')}:${s}` : `${Math.floor(whole / 60)}:${s}`;
  };
  return `${clock(start)}–${clock(end)}`;
}
