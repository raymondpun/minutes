import { ThinkingLevel } from '@google/genai';
import { config } from '../config.js';
import { generateJson } from '../gemini.js';
import { DIGEST_SCHEMA, digestPrompt } from '../prompts.js';
import type { DigestBlock } from '../types.js';

type RawDigest = Omit<DigestBlock, 'start' | 'end'>;

/**
 * Fold the last few minutes of live transcript into one summary block.
 *
 * Append-only by design: each block covers a fixed window and is never
 * rewritten. Re-summarising the whole meeting every few minutes would cost
 * quadratically and, worse, would let a later block quietly rewrite what an
 * earlier one said -- which is the opposite of what you want from something
 * people are reading back during the meeting.
 */
export async function buildDigest(args: {
  text: string;
  recentHeadings: string[];
  fromSeconds: number;
  toSeconds: number;
  meetingId?: string;
}): Promise<DigestBlock> {
  const result = await generateJson<RawDigest>({
    model: config.models.digest,
    label: `digest-${Math.round(args.fromSeconds)}s`,
    meetingId: args.meetingId,
    parts: [{ text: digestPrompt(args) }],
    responseSchema: DIGEST_SCHEMA,
    maxOutputTokens: 4_096,
    // Thinking shares the 4096 with the JSON. Summarising five minutes of
    // transcript into a heading and bullets does not need it, and too much of it
    // can starve the output -- which here means a hole in the scrollback.
    thinkingLevel: ThinkingLevel.MINIMAL,
  });

  return {
    start: args.fromSeconds,
    end: args.toSeconds,
    heading: result.heading?.trim() || 'Discussion',
    bullets: (result.bullets ?? []).map((b) => b.trim()).filter(Boolean),
    decisions: (result.decisions ?? []).map((d) => d.trim()).filter(Boolean),
    continuesPrevious: Boolean(result.continuesPrevious),
  };
}
