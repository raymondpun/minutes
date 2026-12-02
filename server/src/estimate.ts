import { config } from './config.js';
import { MAX_ATTEMPTS } from './gemini.js';
import { applySpeakerNames, IDENTIFY_MAX_OUTPUT_TOKENS } from './pipeline/identify.js';
import { MINUTES_MAX_OUTPUT_TOKENS } from './pipeline/minutes.js';
import { TRANSCRIBE_MAX_OUTPUT_TOKENS, transcriptionCalls } from './pipeline/transcribe.js';
import {
  diarizedTranscriptPrompt,
  identifySpeakersPrompt,
  MINUTES_SCHEMA,
  minutesPrompt,
  SPEAKERS_SCHEMA,
  TRANSCRIPT_SCHEMA,
} from './prompts.js';
import { AUDIO_TOKENS_PER_SECOND, worstCaseNano } from './spend.js';
import type {
  FailedStage,
  MeetingMeta,
  SpeakerIdentification,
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
  from: FailedStage,
  meta: MeetingMeta,
  audioSeconds: number,
  saved: { transcript: TranscriptSegment[] | null; speakers: SpeakerIdentification[] },
  at: number,
): Array<{ total: number; firstCall: number }> {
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
    const calls = transcriptionCalls(audioSeconds);
    // Segments overlap, so together they are a little longer than the meeting.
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
        audio: seconds * AUDIO_TOKENS_PER_SECOND,
        output: TRANSCRIBE_MAX_OUTPUT_TOKENS * calls,
      },
      at,
    );
    const firstSeconds = calls === 1 ? audioSeconds : config.segmentSeconds;
    const firstCall = worstCaseNano(
      models.transcribe,
      {
        text: prompt,
        audio: firstSeconds * AUDIO_TOKENS_PER_SECOND,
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
        transcript: applySpeakerNames(transcript, speakers),
        speakers,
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
