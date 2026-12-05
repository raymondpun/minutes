import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import type { Part } from '@google/genai';
import { config } from './config.js';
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
 * The reason a fetch failed. The SDK rethrows fetch's error unchanged: a
 * TypeError saying only "fetch failed" or "terminated", with the reason as a
 * code on its cause, sometimes a level or two further down, or on an
 * AggregateError (one error per address tried) and the errors inside it.
 */
function networkCode(err: unknown): string | undefined {
  return findInCauses(err, (e) => {
    const { code } = e as { code?: unknown };
    return typeof code === 'string' ? code : undefined;
  });
}

/**
 * The first answer `look` gives for the error or anything it was caused by,
 * breadth first. Bounded in depth and in entries looked at, each looked at
 * once, so a cause that loops back or an AggregateError of thousands cannot
 * hang a retry decision; a getter that throws counts as nothing found.
 */
function findInCauses<T>(err: unknown, look: (e: object) => T | undefined): T | undefined {
  const MAX_DEPTH = 5;
  const MAX_ENTRIES = 50;
  try {
    const seen = new Set<object>();
    let level: unknown[] = [err];
    for (let depth = 0; depth < MAX_DEPTH && level.length > 0; depth++) {
      const next: unknown[] = [];
      for (const e of level) {
        if (e === null || typeof e !== 'object' || seen.has(e)) continue;
        if (seen.size >= MAX_ENTRIES) return undefined;
        seen.add(e);
        const found = look(e);
        if (found !== undefined) return found;
        const { cause, errors } = e as { cause?: unknown; errors?: unknown };
        if (cause !== undefined) next.push(cause);
        if (Array.isArray(errors)) {
          for (const inner of errors.slice(0, MAX_ENTRIES)) next.push(inner);
        }
      }
      level = next;
    }
  } catch {
    // A getter that throws: treat it as an error with nothing to read.
  }
  return undefined;
}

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
  return RETRYABLE.test(err instanceof Error ? err.message : String(err));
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
  if (override) return override(opts);
  return callVertex(opts);
}

/** Every attempt is a separate charge, so this is also in the worst case for a retry. */
export const MAX_ATTEMPTS = 4;

async function callVertex(opts: GenerateOptions): Promise<string> {
  const maxAttempts = MAX_ATTEMPTS;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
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
      if (err instanceof SpendLimitError || err instanceof LedgerUnavailable) throw err;
      lastError = err;
      const message = describe(err);
      const retryable = isRetryable(err) && attempt < maxAttempts;
      console.warn(
        `[gemini] ${opts.label} attempt ${attempt}/${maxAttempts} failed: ${message}`,
      );
      if (!retryable) break;
      // 2s, 4s, 8s.
      await new Promise((r) => setTimeout(r, 2_000 * 2 ** (attempt - 1)));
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
