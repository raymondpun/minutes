import { config } from './config.js';
import { MAX_ATTEMPTS } from './gemini.js';
import { IDENTIFY_MAX_OUTPUT_TOKENS } from './pipeline/identify.js';
import { MINUTES_MAX_OUTPUT_TOKENS } from './pipeline/minutes.js';
import { TRANSCRIBE_MAX_OUTPUT_TOKENS, transcriptionCalls } from './pipeline/transcribe.js';
import { AUDIO_TOKENS_PER_SECOND, worstCaseNano } from './spend.js';
import type { FailedStage, TranscriptSegment } from './types.js';

/**
 * Instructions, schema and meeting details around the transcript in each
 * prompt. The longest, the minutes prompt, is under 20,000 characters.
 */
const PROMPT_OVERHEAD_CHARS = 30_000;

/** Fast speech, timestamps and labels included, for a transcript not yet made. */
const TRANSCRIPT_CHARS_PER_SECOND = 30;

/**
 * The most finishing a meeting from `from` can cost at list price, in
 * nano-dollars: every call that remains, each retried to the last attempt.
 *
 * Callers cap it at what the limits still allow, since the limits stop it there
 * whatever this says -- which is what makes "at most" true even where these
 * figures are estimates (the length of a transcript not yet made).
 */
export function worstCaseToFinish(
  from: FailedStage,
  audioSeconds: number,
  transcript: TranscriptSegment[] | null,
  at: number,
): number {
  const { models } = config;
  const transcriptChars = transcript?.length
    ? transcript.reduce((n, s) => n + s.text.length + s.speaker.length + 16, 0)
    : audioSeconds * TRANSCRIPT_CHARS_PER_SECOND;
  const text = PROMPT_OVERHEAD_CHARS + transcriptChars;

  let nano = 0;
  if (from === 'transcribing') {
    const calls = transcriptionCalls(audioSeconds);
    // Segments overlap, so together they are a little longer than the meeting.
    const seconds = audioSeconds + calls * config.segmentOverlapSeconds;
    nano += worstCaseNano(
      models.transcribe,
      {
        text: PROMPT_OVERHEAD_CHARS * calls,
        audio: seconds * AUDIO_TOKENS_PER_SECOND,
        output: TRANSCRIBE_MAX_OUTPUT_TOKENS * calls,
      },
      at,
    );
  }
  if (from !== 'drafting') {
    nano += worstCaseNano(models.identify, { text, audio: 0, output: IDENTIFY_MAX_OUTPUT_TOKENS }, at);
  }
  nano += worstCaseNano(models.minutes, { text, audio: 0, output: MINUTES_MAX_OUTPUT_TOKENS }, at);
  return nano * MAX_ATTEMPTS;
}
