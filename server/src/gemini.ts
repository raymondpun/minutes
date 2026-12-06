import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import type { Part } from '@google/genai';
import { config } from './config.js';
import { networkCode } from './net-errors.js';
import { MeetingDeleted, refuseDeleted } from './store.js';
import {
  LedgerUnavailable,
  reserveCall,
  settleError,
  settleResponse,
  SpendLimitError,
  type CallHold,
} from './spend.js';

/**
 * Vertex-backed Gemini client. Auth comes from Application Default Credentials:
 * `gcloud auth application-default login` locally, the attached service account
 * on Cloud Run. No API keys anywhere.
 */
export const ai = new GoogleGenAI({
  vertexai: true,
  project: config.projectId,
  location: config.location,
});

export interface AudioRef {
  /** Either inline bytes or a gs:// URI, never both. */
  bytes?: Buffer;
  gcsUri?: string;
  mimeType: string;
}

export function audioPart(ref: AudioRef): Part {
  if (ref.gcsUri) {
    return { fileData: { fileUri: ref.gcsUri, mimeType: ref.mimeType } };
  }
  if (!ref.bytes) throw new Error('audioPart needs either bytes or a gcsUri');
  return {
    inlineData: { mimeType: ref.mimeType, data: ref.bytes.toString('base64') },
  };
}

interface GenerateOptions {
  model: string;
  parts: Part[];
  systemInstruction?: string;
  /** Supplying a schema forces valid JSON back, so we never parse prose. */
  responseSchema?: unknown;
  temperature?: number;
  maxOutputTokens?: number;
  /**
   * How hard the model thinks before answering. Thinking tokens come out of the
   * same maxOutputTokens budget, so a long think can starve the visible output
   * and truncate the JSON mid-object. MINIMAL is the least a model offers --
   * right for transcription, which is perception, not reasoning. Omitted, the
   * model uses its own default.
   *
   * A level, not a token count: token budgets are deprecated from Gemini 3
   * onwards, where they cause intermittent 400s, and Gemini 4 always rejects
   * them.
   */
  thinkingLevel?: ThinkingLevel;
  /**
   * Label used in logs so you can tell which stage was slow or failed. Also
   * decides which stage the cost is put down to, so it starts with the stage.
   */
  label: string;
  /** The meeting the cost is charged to. 'preflight' for the check script. */
  meetingId?: string;
  /**
   * Length of the audio in the request. Required for audio sent by gs:// URI,
   * which cannot be measured here; inline audio is measured if it is absent.
   */
  audioSeconds?: number;
  /**
   * Attempts in all, the first included. Every attempt is reserved and can be
   * billed. Defaults to MAX_ATTEMPTS; live text passes LIVE_ATTEMPTS.
   */
  maxAttempts?: number;
  /**
   * Asked before each retry, and again after its backoff. False ends the call
   * with the last error: whoever wanted the answer has gone. The attempt
   * already out is never cut short, since it is already being paid for.
   */
  shouldRetry?: () => boolean;
}

/** The only models that accept MINIMAL. */
const MINIMAL_THINKING_MODELS = new Set([
  'gemini-3.6-flash',
  'gemini-3.5-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3-flash-preview',
]);

/**
 * The thinking level to actually send for a model.
 *
 * Every model outside the list above returns a validation error for MINIMAL, so
 * it becomes LOW there. Without this, pointing a MODEL_* variable at a bigger
 * model would fail every call that stage makes. Unknown models get LOW too,
 * which holds for Gemini 3 or later only: 2.5 models take token budgets, not
 * levels.
 */
export function resolveThinkingLevel(
  model: string,
  level: ThinkingLevel,
): ThinkingLevel {
  return level === ThinkingLevel.MINIMAL && !MINIMAL_THINKING_MODELS.has(model)
    ? ThinkingLevel.LOW
    : level;
}

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const RETRYABLE = /\b(?:429|500|502|503|504)\b|deadline|unavailable|overloaded|timeout/i;

/** Codes for a connection that failed in a way the next attempt may not. */
const RETRYABLE_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'ECONNABORTED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENETDOWN',
  'EAI_AGAIN',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/**
 * Codes that fail at once, whatever the message says.
 *
 * ENOTFOUND is a host name that does not exist: a mistyped
 * GOOGLE_CLOUD_LOCATION fails the same way every time. An abort is ours or the
 * caller's, not the network's.
 *
 * The two undici timeouts: we set no request timeout, so each is undici's own
 * five minutes of silence. UND_ERR_HEADERS_TIMEOUT is five minutes without an
 * answer: Google may still be working on, and billing, that request.
 * UND_ERR_BODY_TIMEOUT comes after the 200 headers, so Google has answered and
 * billed it. Either way the same request again would likely take as long at
 * the same cost, up to four times over.
 *
 * A code in neither set (gaxios's 'TimeoutError' when the sign-in token fetch
 * times out, say) is left to the message check, as before codes were read.
 */
const NEVER_RETRY_CODES = new Set([
  'ENOTFOUND',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'ABORT_ERR',
  'AbortError',
]);

/**
 * The SDK puts the HTTP status on its errors, and that settles it. Without one,
 * a code we know settles it. The text is a guess for everything else: a 400
 * that mentions "2,500 tokens" reads the same as a 500.
 */
function isRetryable(err: unknown): boolean {
  const status = (err as { status?: unknown } | null | undefined)?.status;
  if (typeof status === 'number') return RETRYABLE_STATUS.has(status);
  const code = networkCode(err);
  if (code !== undefined && RETRYABLE_CODES.has(code)) return true;
  if (code !== undefined && NEVER_RETRY_CODES.has(code)) return false;
  // Not every thrown value can be made into text (an object with no prototype
  // cannot); one that cannot is not retried, rather than throwing here.
  try {
    return RETRYABLE.test(err instanceof Error ? String(err.message) : String(err));
  } catch {
    return false;
  }
}

/**
 * The error's message, with the network code when the message leaves it out.
 * Never throws: it builds the error a failed stage reports.
 */
function describe(err: unknown): string {
  let message: string;
  try {
    const raw = err instanceof Error ? err.message : err;
    message = typeof raw === 'string' ? raw : String(raw);
  } catch {
    // An object with no usable toString, say Object.create(null).
    return 'unknown error';
  }
  try {
    const status = (err as { status?: unknown } | null | undefined)?.status;
    const code = typeof status === 'number' ? undefined : networkCode(err);
    return code === undefined || message.includes(code) ? message : `${message} (${code})`;
  } catch {
    return message;
  }
}

/**
 * Test seam.
 *
 * Everything downstream of a model call -- stitching segments across
 * boundaries, de-duplicating the overlap, mapping voices to names, deciding
 * whether the result is confident enough to draft without asking -- is ordinary
 * logic that can be wrong in ordinary ways. Without this it could only be
 * exercised by a real Vertex call, which means it would only ever be exercised
 * in a real meeting.
 *
 * Substituting canned responses tests that logic. It says nothing about whether
 * the prompts work; that still needs real audio.
 */
type Generator = (opts: GenerateOptions) => Promise<string>;

let override: Generator | undefined;

export function __setGeneratorForTests(fn: Generator | undefined): void {
  override = fn;
}

export async function generate(opts: GenerateOptions): Promise<string> {
  // Before anything is reserved or sent, test seam included: nothing is paid
  // for a meeting once it has been deleted. Thrown as MeetingDeleted, which the
  // pipeline takes as "deleted", never as a failure to record or retry.
  if (opts.meetingId !== undefined) refuseDeleted(opts.meetingId);
  if (override) return override(opts);
  return callVertex(opts);
}

/** Every attempt is a separate charge, so this is also in the worst case for a retry. */
export const MAX_ATTEMPTS = 4;

/**
 * Attempts for one live chunk. Its text is a convenience on screen, and by the
 * time a fourth attempt came back (after 2 s, 4 s and 8 s of backoff on top of
 * the calls themselves) the meeting has moved on by a chunk or more. Two still
 * covers the one-off failure; an outage is reported as a gap instead.
 */
export const LIVE_ATTEMPTS = 2;

/**
 * Attempts for one live chunk of an uploaded recording being read through.
 * Nobody is watching it, and the replay waits for each chunk before sending
 * the next, so a slow answer costs only time: a chunk gets the full retries
 * rather than a gap in the live text the summaries are made from.
 */
export const REPLAY_LIVE_ATTEMPTS = MAX_ATTEMPTS;

async function callVertex(opts: GenerateOptions): Promise<string> {
  const maxAttempts = opts.maxAttempts ?? MAX_ATTEMPTS;
  const mayRetry = () => opts.shouldRetry?.() ?? true;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // Again before each retry: the meeting may have been deleted while the
    // last attempt was out.
    if (opts.meetingId !== undefined) refuseDeleted(opts.meetingId);
    const started = Date.now();
    let held: CallHold;
    try {
      // Before every attempt, retries included: each one can be billed.
      held = await reserveCall({ ...opts, maxOutputTokens: opts.maxOutputTokens ?? 32_768 });
    } catch (err) {
      if (lastError !== undefined) {
        console.warn(
          `[gemini] ${opts.label} not retried: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      // Thrown as they are, so callers can tell a limit from a model failure.
      throw err;
    }
    try {
      let response;
      try {
        response = await ai.models.generateContent({
          model: opts.model,
          contents: [{ role: 'user', parts: opts.parts }],
          config: {
            // Minutes are a record, not a creative writing exercise. Any
            // temperature above zero is the model inventing variety we don't want.
            // Flash-Lite ignores a custom temperature. Whether 3.8 Flash does is
            // unverified.
            temperature: opts.temperature ?? 0,
            maxOutputTokens: opts.maxOutputTokens ?? 32_768,
            ...(opts.thinkingLevel !== undefined
              ? {
                  thinkingConfig: {
                    thinkingLevel: resolveThinkingLevel(opts.model, opts.thinkingLevel),
                  },
                }
              : {}),
            ...(opts.systemInstruction
              ? { systemInstruction: opts.systemInstruction }
              : {}),
            ...(opts.responseSchema
              ? {
                  responseMimeType: 'application/json',
                  responseSchema: opts.responseSchema as never,
                }
              : {}),
          },
        });
      } catch (err) {
        await settleError(held, err);
        throw err;
      }
      // Billed from here on, even if what came back is no use.
      await settleResponse(held, response?.usageMetadata);

      const text = response.text;
      if (!text) {
        // An empty body with a finishReason is usually a safety block or a
        // token cap, and retrying identical input will not help.
        const reason = response.candidates?.[0]?.finishReason ?? 'unknown';
        throw new Error(`Empty response from ${opts.model} (finishReason=${reason})`);
      }

      const finishReason = response.candidates?.[0]?.finishReason;
      if (finishReason === 'MAX_TOKENS') {
        // The body exists but was cut off mid-stream. For JSON output that is
        // guaranteed-unparseable, and it used to surface downstream as a
        // confusing "unparseable JSON" error. Name the real cause. On thinking
        // models the usual culprit is thinking tokens eating the budget, not
        // the answer itself being too long -- hence thinkingLevel above.
        throw new Error(
          `${opts.label} hit maxOutputTokens (${opts.maxOutputTokens ?? 32_768}) and was truncated`,
        );
      }

      console.log(`[gemini] ${opts.label} ok in ${Date.now() - started}ms`);
      return text;
    } catch (err) {
      if (err instanceof SpendLimitError || err instanceof LedgerUnavailable || err instanceof MeetingDeleted) {
        throw err;
      }
      lastError = err;
      const message = describe(err);
      const retryable = isRetryable(err) && attempt < maxAttempts;
      console.warn(
        `[gemini] ${opts.label} attempt ${attempt}/${maxAttempts} failed: ${message}`,
      );
      if (!retryable || !mayRetry()) break;
      // 2s, 4s, 8s.
      await new Promise((r) => setTimeout(r, 2_000 * 2 ** (attempt - 1)));
      // The caller may have gone during the backoff.
      if (!mayRetry()) break;
    }
  }

  throw new Error(`${opts.label} failed after retries: ${describe(lastError)}`);
}

export async function generateJson<T>(opts: GenerateOptions): Promise<T> {
  const raw = await generate(opts);
  try {
    return JSON.parse(raw) as T;
  } catch {
    // responseSchema makes this rare, but a truncated response is still possible
    // if the model hits maxOutputTokens mid-object.
    const start = raw.indexOf('{');
    const arrayStart = raw.indexOf('[');
    const from =
      arrayStart !== -1 && (start === -1 || arrayStart < start) ? arrayStart : start;
    if (from !== -1) {
      const end = Math.max(raw.lastIndexOf('}'), raw.lastIndexOf(']'));
      if (end > from) {
        try {
          return JSON.parse(raw.slice(from, end + 1)) as T;
        } catch {
          /* fall through */
        }
      }
    }
    throw new Error(
      `${opts.label} returned unparseable JSON (${raw.length} chars): ${raw.slice(0, 400)}`,
    );
  }
}
