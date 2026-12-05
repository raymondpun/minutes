import fsp from 'node:fs/promises';
import path from 'node:path';
import type { GenerateContentResponseUsageMetadata, Part } from '@google/genai';
import { config } from './config.js';
import * as gcs from './gcs.js';
import {
  fileLedgerStorage,
  Ledger,
  type Hold,
  type LedgerStage,
  type MeetingSpend,
} from './ledger.js';
import { isPreSend } from './net-errors.js';
import { costNano, toUsd } from './pricing.js';
import * as store from './store.js';
import type { MeetingUsage, MonthUsage, SpendStage } from './types.js';

export { LedgerUnavailable, SpendLimitError } from './ledger.js';

/**
 * Accounting around each model call: reserve the worst case before it, settle
 * the real cost after, and keep a per-meeting log of what was used.
 */

/** Calls made by `npm run check`. The monthly limit applies; no meeting one. */
export const PREFLIGHT_ID = 'preflight';
/** Calls made without a meeting id. Only tests and tools do this. */
const UNATTRIBUTED = 'unattributed';

/** What Gemini counts for a second of audio. */
export const AUDIO_TOKENS_PER_SECOND = 32;

/**
 * Compressed audio of unknown length, assumed to be at the lowest bitrate in use
 * (8 kbit/s), which gives the most seconds for its size.
 */
const MIN_AUDIO_BYTES_PER_SECOND = 1_000;

/** The per-meeting limit applies only to meetings. */
/**
 * The per-meeting limit applies to meetings, recognised by the id format the
 * server gives them -- not by being anything other than the two names above.
 */
const isMeeting = (id: string) => store.isMeetingId(id);

/* --------------------------------------------------------------- ledger --- */

const ledgers = new Map<string, Ledger>();
let override: Ledger | undefined;

/**
 * Test seam: a ledger with its own storage, clock or sleep. Undefined goes back
 * to the one chosen by configuration.
 */
export function __setLedgerForTests(ledger: Ledger | undefined): void {
  override = ledger;
}

const limits = () => ({
  meetingUsd: config.spend.meetingUsd,
  monthUsd: config.spend.monthUsd,
  dayUsd: config.spend.dayUsd,
});

/** Chosen per call, so the bucket can be switched on and off at run time. */
export function ledger(): Ledger {
  if (override) return override;
  const key = config.gcsBucket ? `gs://${config.gcsBucket}` : `file:${config.dataDir}`;
  let found = ledgers.get(key);
  if (!found) {
    found = new Ledger({
      storage: config.gcsBucket
        ? gcs.ledgerStorage
        : fileLedgerStorage(path.join(config.dataDir, 'usage')),
      limits,
    });
    ledgers.set(key, found);
  }
  return found;
}

/** Write out whatever is queued. For shutdown and for scripts about to exit. */
export async function flushLedger(): Promise<boolean> {
  try {
    return await ledger().flush();
  } catch (err) {
    console.warn('[spend] flush failed:', err);
    return false;
  }
}

/* ---------------------------------------------------------------- calls --- */

export interface SpendCall {
  model: string;
  label: string;
  parts: Part[];
  systemInstruction?: string;
  responseSchema?: unknown;
  maxOutputTokens: number;
  meetingId?: string;
  audioSeconds?: number;
}

/** Which stage a call belongs to, from its label. */
export function stageOf(label: string): LedgerStage {
  if (/^live/.test(label)) return 'live';
  if (/^roll-?call/.test(label)) return 'rollcall';
  if (/^digest/.test(label)) return 'digest';
  if (/^(?:check-)?transcribe/.test(label)) return 'transcribe';
  if (/^identify/.test(label)) return 'identify';
  if (/^(?:draft-)?minutes|^draft/.test(label)) return 'minutes';
  return 'other';
}

function audioTokens(call: SpendCall): number {
  const fileAudio = call.parts.some((p) => p.fileData);
  if (call.audioSeconds !== undefined) {
    if (!Number.isFinite(call.audioSeconds) || call.audioSeconds < 0) {
      throw new Error(`${call.label}: audioSeconds must be a length in seconds`);
    }
    return Math.ceil(call.audioSeconds * AUDIO_TOKENS_PER_SECOND);
  }
  // Audio by reference cannot be measured from here, and guessing would put no
  // bound on the reservation at all.
  if (fileAudio) throw new Error(`${call.label}: audioSeconds is required for audio sent by reference`);
  const bytes = call.parts.reduce(
    (n, p) => n + (p.inlineData?.data ? Math.floor((p.inlineData.data.length * 3) / 4) : 0),
    0,
  );
  return Math.ceil((bytes / MIN_AUDIO_BYTES_PER_SECOND) * AUDIO_TOKENS_PER_SECOND);
}

/**
 * The most a call can cost: every prompt character as a token, the audio at 32
 * tokens a second, and the whole output cap. Priced at the dearer of now and an
 * hour from now, so a call straddling a price rise is not under-reserved.
 */
export function worstCaseNano(
  model: string,
  tokens: { text: number; audio: number; output: number },
  at: number,
): number {
  return Math.max(
    costNano(model, tokens, at).nano,
    costNano(model, tokens, at + 3_600_000).nano,
  );
}

export interface CallHold {
  hold: Hold;
  call: SpendCall;
  hadAudio: boolean;
}

export async function reserveCall(call: SpendCall): Promise<CallHold> {
  const meetingId = call.meetingId ?? UNATTRIBUTED;
  const text =
    // Bytes, not string length: a token is never shorter than one byte of
    // UTF-8, but a Chinese character is one UTF-16 unit and three bytes, and a
    // rare one can be more than one token.
    call.parts.reduce((n, p) => n + (p.text ? Buffer.byteLength(p.text) : 0), 0) +
    (call.systemInstruction ? Buffer.byteLength(call.systemInstruction) : 0) +
    (call.responseSchema ? Buffer.byteLength(JSON.stringify(call.responseSchema)) : 0);
  const audio = audioTokens(call);
  const stage = stageOf(call.label);
  const l = ledger();
  const hold = await l.reserve({
    meetingId,
    stage,
    nano: worstCaseNano(call.model, { text, audio, output: call.maxOutputTokens }, l.now()),
    perMeetingLimit: isMeeting(meetingId),
    // Live chunks queue behind each other. A slow ledger may cost one its text,
    // but must not hold up the ones after it.
    deadlineMs: stage === 'live' || stage === 'rollcall' || stage === 'digest' ? 8_000 : 90_000,
  });
  return { hold, call, hadAudio: audio > 0 };
}

const count = (n: unknown): number | undefined =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined;

/** A 200 is billed, whatever came back in it. */
export async function settleResponse(
  held: CallHold,
  usage: GenerateContentResponseUsageMetadata | undefined,
): Promise<void> {
  const { hold, call } = held;
  const l = ledger();
  const prompt = count(usage?.promptTokenCount);
  const candidates = count(usage?.candidatesTokenCount);
  const thoughts = count(usage?.thoughtsTokenCount);
  const total = count(usage?.totalTokenCount);
  const toolUse = count(usage?.toolUsePromptTokenCount) ?? 0;

  if (prompt === undefined || (candidates === undefined && total === undefined)) {
    l.settle(hold, hold.nano, true);
    await record(held, { assumed: true, usd: toUsd(hold.nano) });
    return;
  }

  const audioReported = usage?.promptTokensDetails?.find((d) => d.modality === 'AUDIO');
  const audio = count(audioReported?.tokenCount);
  // Without a breakdown, all of the prompt is charged at the audio rate if any
  // audio was sent, which is never less than the text rate.
  const audioTokens = audio ?? (held.hadAudio ? prompt : 0);
  const input = prompt + toolUse;
  // Zero counts are left out of the response, and the total is what is billed,
  // so take whichever says more.
  const output = Math.max((candidates ?? 0) + (thoughts ?? 0), (total ?? 0) - input);
  const { nano, priceAssumed } = costNano(
    call.model,
    { text: Math.max(0, input - audioTokens), audio: Math.min(audioTokens, input), output },
    l.now(),
  );
  l.settle(hold, nano, priceAssumed);
  await record(held, {
    inputTokens: input,
    ...(audio !== undefined ? { audioInputTokens: audio } : {}),
    outputTokens: candidates ?? 0,
    thinkingTokens: thoughts ?? 0,
    usd: toUsd(nano),
    ...(priceAssumed ? { priceAssumed: true } : {}),
  });
}

/**
 * An HTTP error status means Google answered and did not bill. A connection
 * that failed before the request was sent (refused, no such host, a connect
 * timeout) never reached Google, so nothing was billed either. Anything else --
 * a connection dropped partway, a timeout waiting for the answer -- may have
 * been billed, so the reservation is kept as the cost.
 */
export async function settleError(held: CallHold, err: unknown): Promise<void> {
  const status = (err as { status?: unknown } | null | undefined)?.status;
  if (typeof status === 'number' && Number.isInteger(status) && status >= 400) {
    ledger().release(held.hold);
    return;
  }
  if (isPreSend(err)) {
    ledger().release(held.hold);
    return;
  }
  ledger().settle(held.hold, held.hold.nano, true);
  await record(held, { assumed: true, usd: toUsd(held.hold.nano), noResponse: true });
}

/**
 * One line per billed call in the meeting's usage.jsonl. Counts only: no prompt,
 * transcript or names, so the file can be read by anyone checking the bill.
 */
async function record(held: CallHold, fields: Record<string, unknown>): Promise<void> {
  const meetingId = held.call.meetingId;
  if (!meetingId || !isMeeting(meetingId)) return;
  const line = {
    time: new Date(ledger().now()).toISOString(),
    label: held.call.label,
    stage: held.hold.stage,
    model: held.call.model,
    ...fields,
  };
  try {
    await store.appendUsage(meetingId, line);
  } catch (err) {
    // The ledger is the record that matters. This is the readable copy.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`[spend] could not log usage for ${meetingId}:`, err);
    }
  }
}

/* ------------------------------------------------------------- summaries --- */

const SPEND_STAGES: SpendStage[] = ['live', 'rollcall', 'digest', 'transcribe', 'identify', 'minutes'];

function toUsage(spend: MeetingSpend): MeetingUsage {
  return {
    usd: toUsd(spend.nano),
    limitUsd: config.spend.meetingUsd,
    assumed: spend.assumed,
    calls: spend.calls,
    byStage: SPEND_STAGES.flatMap((stage) => {
      const row = spend.byStage.find((r) => r.stage === stage);
      return row && row.calls > 0 ? [{ stage, usd: toUsd(row.nano), calls: row.calls }] : [];
    }),
  };
}

/** Never let a slow ledger hold up a status poll. */
function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer within ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * A meeting's cost for the screen. From the ledger, which survives restarts;
 * if that cannot be read, from the meeting's own log, marked assumed.
 */
export async function meetingUsage(meetingId: string): Promise<MeetingUsage> {
  try {
    return toUsage(await within(ledger().meeting(meetingId), 3_000));
  } catch (err) {
    console.warn(`[spend] ledger unreadable, showing ${meetingId}'s own log instead:`, err);
    const lines = await store.readUsage(meetingId);
    const byStage = new Map<LedgerStage, { stage: LedgerStage; nano: number; calls: number; assumed: boolean }>();
    for (const line of lines) {
      const stage = (line.stage as LedgerStage) ?? 'other';
      const row = byStage.get(stage) ?? { stage, nano: 0, calls: 0, assumed: true };
      row.nano += Math.round((Number(line.usd) || 0) * 1e9);
      row.calls += 1;
      byStage.set(stage, row);
    }
    const rows = [...byStage.values()];
    return toUsage({
      nano: rows.reduce((n, r) => n + r.nano, 0),
      calls: rows.reduce((n, r) => n + r.calls, 0),
      assumed: true,
      byStage: rows,
    });
  }
}

export async function monthUsage(): Promise<MonthUsage> {
  const { month, nano, date, dayNano } = await within(ledger().month(), 3_000);
  return {
    month,
    usd: toUsd(nano),
    limitUsd: config.spend.monthUsd,
    day: { date, usd: toUsd(dayNano), limitUsd: config.spend.dayUsd },
  };
}

/** The most the limits still let this meeting spend, in nano-dollars. */
export function remainingByLimit(
  meetingId: string,
): Promise<{ meeting: number; month: number; day: number }> {
  return within(ledger().remainingByLimit(meetingId), 3_000);
}

export function remainingNano(meetingId: string): Promise<number> {
  return within(ledger().remaining(meetingId), 3_000);
}
