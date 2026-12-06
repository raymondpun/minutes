import { bytesPerSecond, config, liveChunkBytes } from './config.js';
import { MAX_ATTEMPTS, REPLAY_LIVE_ATTEMPTS } from './gemini.js';
import {
  applySpeakerNames,
  IDENTIFY_MAX_OUTPUT_TOKENS,
  resolveSpeakers,
} from './pipeline/identify.js';
import { MINUTES_MAX_OUTPUT_TOKENS } from './pipeline/minutes.js';
import { TRANSCRIBE_MAX_OUTPUT_TOKENS, transcriptionPlan } from './pipeline/transcribe.js';
import {
  DIGEST_SCHEMA,
  diarizedTranscriptPrompt,
  digestPrompt,
  identifySpeakersPrompt,
  liveTranscriptPrompt,
  MINUTES_SCHEMA,
  minutesPrompt,
  SPEAKERS_SCHEMA,
  TRANSCRIPT_SCHEMA,
} from './prompts.js';
import { DIGEST_TEXT_MAX_BYTES, HEADING_MAX_CHARS, LIVE_TEXT_MAX_BYTES } from './live-session.js';
import { toUsd } from './pricing.js';
import { AUDIO_TOKENS_PER_SECOND, ledger, remainingByLimit, worstCaseNano } from './spend.js';
import type {
  FailedStage,
  MeetingMeta,
  SpeakerIdentification,
  SpendBlock,
  TranscriptSegment,
} from './types.js';

/** Fast speech, as UTF-8 JSON, for a transcript not yet made. */
const TRANSCRIPT_BYTES_PER_SECOND = 60;

/** Room for a name the model has not chosen yet, per transcript line. */
const NAME_BYTES = 64;

/** Labels of speakers carried into later segments. */
const KNOWN_SPEAKERS_BYTES = 2_000;

const bytes = (text: string) => Buffer.byteLength(text);
const schemaBytes = (schema: unknown) => bytes(JSON.stringify(schema));

/**
 * The most finishing a meeting from `from` can cost at list price, in
 * nano-dollars: every call that remains, each retried to the last attempt.
 *
 * The prompts are built here exactly as the stages build them and measured the
 * way a reservation measures them, so where the saved work is known this is
 * what the reservations will be. A transcript not yet made, and names not yet
 * chosen, are estimates; callers cap the result at what the limits still allow,
 * which they enforce whatever this says.
 */
export function worstCaseToFinish(
  from: FailedStage,
  meta: MeetingMeta,
  audioSeconds: number,
  saved: { transcript: TranscriptSegment[] | null; speakers: SpeakerIdentification[] },
  at: number,
): number {
  const stages = stageCeilings(from, meta, audioSeconds, saved, at);
  return stages.reduce((n, s) => n + s.total, 0) * MAX_ATTEMPTS;
}

/**
 * One attempt of the first call the run would make: what a limit must still
 * have room for, or the run stops at once.
 */
export function firstCallCeiling(
  from: FailedStage,
  meta: MeetingMeta,
  audioSeconds: number,
  saved: { transcript: TranscriptSegment[] | null; speakers: SpeakerIdentification[] },
  at: number,
): number {
  return stageCeilings(from, meta, audioSeconds, saved, at)[0]!.firstCall;
}

/** Per remaining stage: one attempt of all its calls, and one attempt of its first call. */
function stageCeilings(
  stage: FailedStage,
  meta: MeetingMeta,
  audioSeconds: number,
  saved: { transcript: TranscriptSegment[] | null; speakers: SpeakerIdentification[] },
  at: number,
): Array<{ total: number; firstCall: number }> {
  // Converting costs nothing, and a run that converts goes on to transcribe.
  const from: Exclude<FailedStage, 'converting'> = stage === 'converting' ? 'transcribing' : stage;
  const stages: Array<{ total: number; firstCall: number }> = [];
  const { models } = config;
  const transcriptKnown = Boolean(saved.transcript?.length) && from !== 'transcribing';
  const transcript = transcriptKnown ? saved.transcript! : [];
  const unknownTranscriptBytes = transcriptKnown ? 0 : audioSeconds * TRANSCRIPT_BYTES_PER_SECOND;
  // Names come from identification, which runs again unless drafting is all
  // that is left.
  const namesKnown = from === 'drafting';
  const speakers = namesKnown ? saved.speakers : [];
  const unknownNameBytes = namesKnown
    ? 0
    : (transcript.length + unknownTranscriptBytes / 20) * NAME_BYTES;

  if (from === 'transcribing') {
    // One call, or one per piece: inline segments without a bucket, pieces of
    // at most TRANSCRIBE_PIECE_SECONDS with one.
    const { calls, longestSeconds } = transcriptionPlan(audioSeconds);
    // Pieces overlap, so together they are a little longer than the meeting:
    // one overlap fewer than there are pieces, and each call's audio is
    // reserved rounded up to a whole token.
    const seconds = audioSeconds + calls * config.segmentOverlapSeconds;
    const prompt =
      bytes(
        diarizedTranscriptPrompt({
          offsetSeconds: 0,
          knownSpeakers: [],
          expectedAttendees: meta.expectedAttendees ?? [],
          isFirstSegment: true,
        }),
      ) +
      schemaBytes(TRANSCRIPT_SCHEMA) +
      KNOWN_SPEAKERS_BYTES;
    const total = worstCaseNano(
      models.transcribe,
      {
        text: prompt * calls,
        audio: seconds * AUDIO_TOKENS_PER_SECOND + calls,
        output: TRANSCRIBE_MAX_OUTPUT_TOKENS * calls,
      },
      at,
    );
    const firstCall = worstCaseNano(
      models.transcribe,
      {
        text: prompt,
        audio: Math.ceil(longestSeconds * AUDIO_TOKENS_PER_SECOND),
        output: TRANSCRIBE_MAX_OUTPUT_TOKENS,
      },
      at,
    );
    stages.push({ total, firstCall });
  }
  if (from !== 'drafting') {
    // The whole transcript: the stage sends a sample of it, never more.
    const prompt =
      bytes(
        identifySpeakersPrompt({
          transcript,
          expectedAttendees: meta.expectedAttendees ?? [],
          rollCallEndedAt: meta.rollCallEndedAt,
        }),
      ) +
      schemaBytes(SPEAKERS_SCHEMA) +
      unknownTranscriptBytes;
    const total = worstCaseNano(
      models.identify,
      { text: prompt, audio: 0, output: IDENTIFY_MAX_OUTPUT_TOKENS },
      at,
    );
    stages.push({ total, firstCall: total });
  }
  const minutes =
    bytes(
      minutesPrompt({
        meta: { ...meta, apologies: meta.apologies ?? [], agenda: meta.agenda ?? [] },
        // As runDrafting builds it: merged labels named and dropped from the roster.
        transcript: applySpeakerNames(transcript, speakers),
        speakers: resolveSpeakers(speakers),
      }),
    ) +
    schemaBytes(MINUTES_SCHEMA) +
    unknownTranscriptBytes +
    unknownNameBytes;
  const total = worstCaseNano(
    models.minutes,
    { text: minutes, audio: 0, output: MINUTES_MAX_OUTPUT_TOKENS },
    at,
  );
  stages.push({ total, firstCall: total });
  return stages;
}

/** The live prompt is sent with up to 240 characters of the last chunk's text. */
const LIVE_TAIL = '字'.repeat(240);

/**
 * The three earlier headings a summary is sent with: each cut to
 * HEADING_MAX_CHARS, at up to three bytes a character, plus its list marker.
 */
const DIGEST_HEADINGS_BYTES = 3 * (HEADING_MAX_CHARS * 3 + 8);

/** Times in the summary prompt grow with the recording ("4:00:00"). */
const DIGEST_CLOCK_BYTES = 32;

/**
 * The most the live steps can cost over a whole recording, in nano-dollars,
 * and one attempt of the first call: live text in the chunk sizes a live
 * meeting uses, with the last part of a chunk sent too, and a summary block for
 * every summary window plus a final one. No roll call -- a replay has none.
 *
 * Capped at live text's share of the meeting limit, which refuses any live
 * call beyond it whatever this says.
 */
export function liveReplayCeiling(
  audioSeconds: number,
  at: number,
): { total: number; firstCall: number } {
  const { models } = config;
  const liveText = bytes(liveTranscriptPrompt(LIVE_TAIL));
  const liveCall = (seconds: number) =>
    worstCaseNano(
      models.live,
      { text: liveText, audio: Math.ceil(seconds * AUDIO_TOKENS_PER_SECOND), output: 4_096 },
      at,
    );

  // The chunk boundaries the replay will make, a second of audio at a time.
  // Each live chunk is tried REPLAY_LIVE_ATTEMPTS times at most (the
  // replay's, not a live meeting's), each summary MAX_ATTEMPTS, so the two are
  // totalled apart.
  let liveTotal = 0;
  let firstCall = 0;
  let held = 0;
  let chunks = 0;
  const whole = Math.ceil(audioSeconds);
  for (let second = 1; second <= whole; second++) {
    held += bytesPerSecond;
    if (held < liveChunkBytes(second) && second < whole) continue;
    const cost = liveCall(held / bytesPerSecond);
    chunks++;
    if (firstCall === 0) firstCall = cost;
    liveTotal += cost;
    held = 0;
  }

  // Summaries. A summary starts at least a window after the one before,
  // whether that one worked or not (live-session.ts), so there are at most
  // this many, plus the last stretch's. Each is sent at most every chunk's
  // live text at its cap -- the window plus any text kept from failed
  // summaries before it -- and never more than DIGEST_TEXT_MAX_BYTES.
  const window = config.digestIntervalSeconds;
  const blocks = Math.floor(audioSeconds / window) + 1;
  const liveTextBytes = Math.min(chunks * (LIVE_TEXT_MAX_BYTES + 1), DIGEST_TEXT_MAX_BYTES);
  const digest = worstCaseNano(
    models.digest,
    {
      text:
        bytes(digestPrompt({ text: '', recentHeadings: [], fromSeconds: 0, toSeconds: window })) +
        DIGEST_CLOCK_BYTES +
        DIGEST_HEADINGS_BYTES +
        schemaBytes(DIGEST_SCHEMA) +
        liveTextBytes,
      audio: 0,
      output: 4_096,
    },
    at,
  );
  const total = liveTotal * REPLAY_LIVE_ATTEMPTS + blocks * digest * MAX_ATTEMPTS;

  const liveShare = Math.floor(Math.round(config.spend.meetingUsd * 1e9) / 2);
  return { total: Math.min(total, liveShare), firstCall };
}

/**
 * The ceiling for a run, and whether a limit leaves no room to start it.
 *
 * The ceiling is capped by the meeting and month limits only. Today's is not a
 * cap on a run: one started before 00:00 UTC is checked against the next day's
 * allowance after it. It decides only whether the first call fits now.
 *
 * `before` is work the run does ahead of `from`, already priced -- the live
 * steps of an uploaded recording. Whether the run can start is decided by the
 * larger of the two first calls, in practice the transcript's: a run that
 * cannot afford live text skips it and still makes its transcript.
 */
export async function priceRun(
  meta: MeetingMeta,
  from: FailedStage,
  seconds: number | null,
  saved: { transcript: TranscriptSegment[] | null; speakers: SpeakerIdentification[] },
  before: { total: number; firstCall: number } = { total: 0, firstCall: 0 },
): Promise<{ maxUsd: number; blockedBy: SpendBlock | null }> {
  const at = ledger().now();
  const worst =
    seconds === null && (from === 'transcribing' || from === 'converting')
      ? Number.POSITIVE_INFINITY
      : worstCaseToFinish(from, meta, seconds ?? 0, saved, at) + before.total;
  // An unknown length is priced as none here: this only decides whether to offer
  // the run, and the run reserves the real length before its first call.
  const first = Math.max(firstCallCeiling(from, meta, seconds ?? 0, saved, at), before.firstCall);
  const left = await remainingByLimit(meta.id).catch(() => null);
  if (!left) {
    // Unreadable ledger: the run would be refused at its first call anyway.
    return { maxUsd: toUsd(Math.min(worst, Math.round(config.spend.meetingUsd * 1e9))), blockedBy: null };
  }
  const blockedBy: SpendBlock | null =
    left.month < first ? 'month' : left.day < first ? 'day' : left.meeting < first ? 'meeting' : null;
  return { maxUsd: toUsd(Math.min(worst, left.meeting, left.month)), blockedBy };
}
