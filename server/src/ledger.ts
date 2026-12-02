import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { NANO_PER_USD, toUsd } from './pricing.js';
import type { SpendScope, SpendStage } from './types.js';

/**
 * The record of what has been spent, and the gate in front of every model call.
 *
 * One JSON document per UTC month. It is kept outside the meeting folders, so
 * deleting a meeting does not give its money back, and it is written before each
 * call rather than after, so an instance that dies mid-call leaves the cost
 * behind instead of losing it.
 */

/** Captured at load, so a test that replaces the global timers does not fire these. */
const timers = { setTimeout, clearTimeout };

const realSleep = (ms: number) =>
  new Promise<void>((resolve) => void timers.setTimeout(resolve, ms));

export type LedgerStage = SpendStage | 'other';

const LIVE_STAGES: ReadonlySet<LedgerStage> = new Set(['live', 'rollcall', 'digest']);

/* --------------------------------------------------------------- errors --- */

const dollars = (nano: number): string => {
  const usd = toUsd(nano);
  return `$${usd.toFixed(usd > 0 && usd < 0.1 ? 4 : 2)}`;
};

/** A call that was not made because it could have gone past a limit. */
export class SpendLimitError extends Error {
  readonly spentUsd: number;
  readonly limitUsd: number;

  constructor(
    readonly scope: SpendScope,
    readonly envVar: string,
    amounts: { spent: number; held: number; needed: number; limit: number },
  ) {
    const what = {
      live: 'Live text has reached its share (half) of the AI spending limit for this meeting',
      meeting: 'The AI spending limit for this meeting has been reached',
      day: 'The AI spending limit for today (UTC) has been reached',
      month: 'The AI spending limit for this month has been reached',
    }[scope];
    super(
      amounts.limit <= 0
        ? `${what}: AI calls are switched off because ${envVar} is 0 on the server.`
        : `${what}: an estimated ${dollars(amounts.spent)} of ${dollars(amounts.limit)} is spent` +
          (amounts.held > 0 ? `, ${dollars(amounts.held)} is held for calls in progress` : '') +
          ` and the next step could cost up to ${dollars(amounts.needed)}. ` +
          `The limit is set by ${envVar} on the server.`,
    );
    this.name = 'SpendLimitError';
    this.spentUsd = toUsd(amounts.spent);
    this.limitUsd = toUsd(amounts.limit);
  }
}

/** A call that was not made because its cost could not be recorded first. */
export class LedgerUnavailable extends Error {
  constructor(cause: unknown) {
    super(
      'The record of AI spending could not be read or saved, so no AI call was made.',
      { cause },
    );
    this.name = 'LedgerUnavailable';
  }
}

/** The stored document is not the one this write was based on. */
export class LedgerConflict extends Error {}

/* -------------------------------------------------------------- storage --- */

export interface LedgerStorage {
  read(month: string): Promise<{ text: string; version: string } | null>;
  /**
   * Must throw LedgerConflict unless the stored document is still `expected`
   * (null: does not exist). Resolves to the new version, or undefined if the
   * store did not say, which makes the ledger read it back.
   */
  write(month: string, text: string, expected: string | null): Promise<string | undefined>;
  /** Least time between two writes of one document. */
  readonly minWriteIntervalMs: number;
  /** Waits between attempts after a failure. Empty: fail at once. */
  readonly retryDelaysMs: readonly number[];
  /** Give up on one read or write after this long. 0: wait for it. */
  readonly opTimeoutMs: number;
}

/** The ledger on local disk, for a server with no bucket. */
export function fileLedgerStorage(dir: string): LedgerStorage {
  const file = (month: string) => path.join(dir, `${month}.json`);
  const read = async (month: string) => {
    try {
      const text = await fsp.readFile(file(month), 'utf8');
      return { text, version: crypto.createHash('sha256').update(text).digest('hex') };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  };
  return {
    read,
    // Compared and then renamed, which is not one step: `npm run check` beside a
    // running dev server has a window of a millisecond or so here. The bucket
    // has no such window.
    async write(month, text, expected) {
      const current = await read(month);
      if ((current?.version ?? null) !== expected) throw new LedgerConflict();
      await fsp.mkdir(dir, { recursive: true });
      const tmp = `${file(month)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      await fsp.writeFile(tmp, text);
      await fsp.rename(tmp, file(month));
      return crypto.createHash('sha256').update(text).digest('hex');
    },
    minWriteIntervalMs: 0,
    retryDelaysMs: [],
    opTimeoutMs: 0,
  };
}

/* ------------------------------------------------------------- document --- */

interface StageRow {
  stage: LedgerStage;
  nano: number;
  calls: number;
  /** Some of it was not measured: a reservation charged in full, or a guessed price. */
  assumed: boolean;
}

interface ReservationRow {
  id: string;
  meeting: string;
  stage: LedgerStage;
  nano: number;
  at: string;
}

/**
 * Meetings are rows, not keys of an object, so an id can never be a property
 * every object already has.
 */
interface LedgerDoc {
  version: 1;
  month: string;
  meetings: Array<{ id: string; stages: StageRow[] }>;
  /**
   * Settled cost by UTC day of the reservation, for the daily limit. Absent from
   * documents written before there was one.
   */
  days: Array<{ date: string; nano: number }>;
  reservations: ReservationRow[];
}

const emptyDoc = (month: string): LedgerDoc => ({
  version: 1,
  month,
  meetings: [],
  days: [],
  reservations: [],
});

export const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);

const isAmount = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

/** Anything unexpected throws, which refuses the call. A ledger read as empty would not. */
function parseDoc(text: string, month: string): LedgerDoc {
  const raw = JSON.parse(text) as LedgerDoc;
  const sound =
    raw?.version === 1 &&
    raw.month === month &&
    Array.isArray(raw.meetings) &&
    raw.meetings.every(
      (m) =>
        typeof m?.id === 'string' &&
        Array.isArray(m.stages) &&
        m.stages.every((s) => typeof s?.stage === 'string' && isAmount(s.nano) && isAmount(s.calls)),
    ) &&
    Array.isArray(raw.reservations) &&
    raw.reservations.every(
      (r) =>
        typeof r?.id === 'string' &&
        typeof r.meeting === 'string' &&
        isAmount(r.nano) &&
        typeof r.at === 'string',
    ) &&
    (raw.days === undefined ||
      (Array.isArray(raw.days) &&
        raw.days.every((d) => typeof d?.date === 'string' && isAmount(d.nano))));
  if (!sound) throw new Error(`The spending record for ${month} is not in the expected format`);
  return { ...raw, days: raw.days ?? [] };
}

function charge(
  doc: LedgerDoc,
  row: ReservationRow,
  nano: number,
  assumed: boolean,
): void {
  let meeting = doc.meetings.find((m) => m.id === row.meeting);
  if (!meeting) doc.meetings.push((meeting = { id: row.meeting, stages: [] }));
  let stage = meeting.stages.find((s) => s.stage === row.stage);
  if (!stage) meeting.stages.push((stage = { stage: row.stage, nano: 0, calls: 0, assumed: false }));
  stage.nano += nano;
  stage.calls += 1;
  stage.assumed ||= assumed;

  const date = row.at.slice(0, 10);
  let day = doc.days.find((d) => d.date === date);
  if (!day) doc.days.push((day = { date, nano: 0 }));
  day.nano += nano;
}

/** One UTC day, settled and reserved. */
function committedOn(doc: LedgerDoc, date: string): number {
  return (
    sum(doc.days.filter((d) => d.date === date).map((d) => d.nano)) +
    sum(doc.reservations.filter((r) => r.at.slice(0, 10) === date).map((r) => r.nano))
  );
}

const sum = (amounts: number[]): number => amounts.reduce((a, b) => a + b, 0);

/** Settled and reserved together: what a limit is compared with. */
function committed(doc: LedgerDoc, counts: (meeting: string, stage: LedgerStage) => boolean): number {
  return (
    sum(doc.meetings.flatMap((m) => m.stages.filter((s) => counts(m.id, s.stage)).map((s) => s.nano))) +
    sum(doc.reservations.filter((r) => counts(r.meeting, r.stage)).map((r) => r.nano))
  );
}

/* --------------------------------------------------------------- months --- */

export const monthOf = (at: number): string => new Date(at).toISOString().slice(0, 7);

function shiftMonth(month: string, by: number): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return monthOf(Date.UTC(y, m - 1 + by, 1));
}

/** Nothing was recorded before this, so there is no point looking. */
const FIRST_MONTH = '2026-01';

/**
 * Every month a meeting can have spent in. Its id starts with the date it was
 * created, and it can be redrafted long after. Always includes last month, for a
 * meeting that runs across midnight on the first.
 */
export function monthsFor(meetingId: string, current: string): string[] {
  const previous = shiftMonth(current, -1);
  const created = /^(\d{4}-(?:0[1-9]|1[0-2]))-\d{2}-/.exec(meetingId)?.[1] ?? previous;
  let month = created < FIRST_MONTH ? FIRST_MONTH : created;
  if (month > previous) month = previous;
  const months: string[] = [];
  for (; month <= current; month = shiftMonth(month, 1)) months.push(month);
  return months;
}

/* --------------------------------------------------------------- ledger --- */

export interface Hold {
  id: string;
  month: string;
  meetingId: string;
  stage: LedgerStage;
  nano: number;
}

export interface ReserveRequest {
  meetingId: string;
  stage: LedgerStage;
  nano: number;
  /** Whether the per-meeting limit applies. The monthly one always does. */
  perMeetingLimit: boolean;
  /** Refuse if it has not been saved by then. */
  deadlineMs: number;
}

export interface MeetingSpend {
  nano: number;
  assumed: boolean;
  calls: number;
  byStage: StageRow[];
}

interface ReserveOp {
  kind: 'reserve';
  month: string;
  row: ReservationRow;
  perMeetingLimit: boolean;
  /** The caller has stopped waiting, so the call will not be made. */
  abandoned: boolean;
  resolve: () => void;
  reject: (err: Error) => void;
}

type Op =
  | ReserveOp
  | { kind: 'settle'; month: string; id: string; nano: number; assumed: boolean }
  | { kind: 'release'; month: string; id: string };

interface Entry {
  doc: LedgerDoc;
  /** null: no such document yet. */
  version: string | null;
  readAt: number;
}

interface LedgerOptions {
  storage: LedgerStorage;
  /** Read on every decision rather than once. */
  limits: () => { meetingUsd: number; monthUsd: number; dayUsd: number };
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** How old a copy may be to refuse a call on, or to show on screen. */
const FRESH_MS = 10_000;
const MAX_CONFLICTS = 8;
/** How long to leave unsaved settlements before trying again unprompted. */
const PARKED_RETRY_MS = 15_000;

/**
 * Operations are applied by one worker, a batch at a time, because Cloud Storage
 * takes about one write a second to an object: a settlement followed at once by
 * the next reservation goes out as one write instead of two.
 *
 * Every operation is keyed by its reservation id and does nothing the second
 * time, so a write whose outcome is unknown can simply be tried again against
 * whatever is stored now.
 */
export class Ledger {
  private readonly storage: LedgerStorage;
  private readonly limits: LedgerOptions['limits'];
  private readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;

  private readonly cache = new Map<string, Entry>();
  private readonly reads = new Map<string, Promise<Entry>>();
  private readonly lastWrite = new Map<string, number>();
  private queue: Op[] = [];
  /** The batch being written now. */
  private current: Op[] = [];
  /** Settlements that could not be saved. Until they are, the reservation stands. */
  private parked: Op[] = [];
  private parkedTimer: NodeJS.Timeout | undefined;
  private worker: Promise<void> | undefined;
  /**
   * Reservations for calls this process is making. Any other reservation in the
   * document was left by an instance that died, and counts as spent.
   */
  private readonly inFlight = new Set<string>();

  constructor(opts: LedgerOptions) {
    this.storage = opts.storage;
    this.limits = opts.limits;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? realSleep;
  }

  /**
   * Set aside the worst case for one call. Resolves only once that is saved;
   * throws SpendLimitError or LedgerUnavailable otherwise.
   */
  reserve(request: ReserveRequest): Promise<Hold> {
    const { meetingId, stage, nano } = request;
    // NaN compares false with everything, so it would pass every limit.
    if (!isAmount(nano)) return Promise.reject(new Error(`Not an amount to reserve: ${nano}`));

    const at = this.now();
    const row: ReservationRow = {
      id: crypto.randomUUID(),
      meeting: meetingId,
      stage,
      nano,
      at: new Date(at).toISOString(),
    };
    const hold: Hold = { id: row.id, month: monthOf(at), meetingId, stage, nano };
    this.inFlight.add(row.id);

    return new Promise<Hold>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const op: ReserveOp = {
        kind: 'reserve',
        month: hold.month,
        row,
        perMeetingLimit: request.perMeetingLimit,
        abandoned: false,
        resolve: () => {
          timers.clearTimeout(timer);
          resolve(hold);
        },
        reject: (err) => {
          timers.clearTimeout(timer);
          this.inFlight.delete(row.id);
          reject(err);
        },
      };
      if (this.storage.opTimeoutMs > 0) {
        timer = timers.setTimeout(() => {
          op.abandoned = true;
          op.reject(new LedgerUnavailable(new Error(`not saved within ${request.deadlineMs}ms`)));
        }, request.deadlineMs);
      }
      this.enqueue(op);
    });
  }

  /** Replace a reservation with what the call cost. Never fails; see `parked`. */
  settle(hold: Hold, nano: number, assumed: boolean): void {
    this.inFlight.delete(hold.id);
    this.enqueue(
      isAmount(nano)
        ? { kind: 'settle', month: hold.month, id: hold.id, nano, assumed }
        : { kind: 'settle', month: hold.month, id: hold.id, nano: hold.nano, assumed: true },
    );
  }

  /** Drop a reservation for a call that was not billed. */
  release(hold: Hold): void {
    this.inFlight.delete(hold.id);
    this.enqueue({ kind: 'release', month: hold.month, id: hold.id });
  }

  /** Wait for what is queued to be written. False if some of it could not be. */
  async flush(): Promise<boolean> {
    this.unpark();
    this.kick();
    while (this.worker) await this.worker;
    return this.parked.length === 0;
  }

  /** What a meeting has cost, not counting calls still being made. */
  async meeting(meetingId: string): Promise<MeetingSpend> {
    const byStage = new Map<LedgerStage, StageRow>();
    const add = (s: StageRow) => {
      const row = byStage.get(s.stage) ?? { stage: s.stage, nano: 0, calls: 0, assumed: false };
      row.nano += s.nano;
      row.calls += s.calls;
      row.assumed ||= s.assumed;
      byStage.set(s.stage, row);
    };
    const months = monthsFor(meetingId, monthOf(this.now()));
    for (const doc of await Promise.all(months.map((m) => this.view(m)))) {
      doc.meetings.find((m) => m.id === meetingId)?.stages.forEach(add);
      for (const r of doc.reservations) {
        if (r.meeting !== meetingId || this.inFlight.has(r.id)) continue;
        add({ stage: r.stage, nano: r.nano, calls: 1, assumed: true });
      }
    }
    const rows = [...byStage.values()];
    return {
      nano: sum(rows.map((r) => r.nano)),
      calls: sum(rows.map((r) => r.calls)),
      assumed: rows.some((r) => r.assumed),
      byStage: rows,
    };
  }

  /** This month's and today's totals, not counting calls still being made. */
  async month(): Promise<{ month: string; nano: number; date: string; dayNano: number }> {
    const at = this.now();
    const month = monthOf(at);
    const date = dayOf(at);
    const doc = await this.view(month);
    return {
      month,
      nano: committed(doc, () => true) - this.held(doc, () => true),
      date,
      dayNano: committedOn(doc, date) - this.heldOn(doc, date),
    };
  }

  /** The most the limits still allow this meeting, with everything in progress counted. */
  async remaining(meetingId: string): Promise<number> {
    const left = await this.remainingByLimit(meetingId);
    return Math.min(left.meeting, left.month, left.day);
  }

  /**
   * What each limit still allows this meeting, separately. A run that starts
   * before midnight UTC is checked against the next day's limit after it, so a
   * ceiling for a whole run can use only the meeting and month figures; today's
   * says whether the first call can go now.
   */
  async remainingByLimit(
    meetingId: string,
  ): Promise<{ meeting: number; month: number; day: number }> {
    const current = monthOf(this.now());
    const docs = await Promise.all(monthsFor(meetingId, current).map((m) => this.view(m)));
    const limits = this.limitsNano();
    const meeting = sum(docs.map((d) => committed(d, (id) => id === meetingId)));
    const doc = docs.find((d) => d.month === current)!;
    const month = committed(doc, () => true);
    const day = committedOn(doc, dayOf(this.now()));
    return {
      meeting: Math.max(0, limits.meeting - meeting),
      month: Math.max(0, limits.month - month),
      day: Math.max(0, limits.day - day),
    };
  }

  /* ------------------------------------------------------------ worker --- */

  private enqueue(op: Op): void {
    this.unpark();
    this.queue.push(op);
    this.kick();
  }

  private unpark(): void {
    timers.clearTimeout(this.parkedTimer);
    this.parkedTimer = undefined;
    this.queue.push(...this.parked);
    this.parked = [];
  }

  private kick(): void {
    if (this.worker || this.queue.length === 0) return;
    this.worker = this.run().finally(() => {
      this.worker = undefined;
      this.kick();
    });
  }

  private async run(): Promise<void> {
    while (this.queue.length > 0) {
      const month = this.queue[0]!.month;
      const since = performance.now() - (this.lastWrite.get(month) ?? -Infinity);
      const wait = this.storage.minWriteIntervalMs - since;
      // Taken after the wait, so whatever arrives during it shares the write.
      if (wait > 0) await this.sleep(wait);
      this.current = this.queue.filter((op) => op.month === month);
      this.queue = this.queue.filter((op) => op.month !== month);
      await this.commit(month, this.current);
      this.current = [];
    }
  }

  private async commit(month: string, batch: Op[]): Promise<void> {
    let conflicts = 0;
    let failures = 0;
    for (;;) {
      try {
        let entry = await this.load(month, Infinity);
        let attempt = await this.apply(entry.doc, batch);
        // Another instance may have freed some room since this copy was read.
        if (attempt.refused.length > 0 && this.now() - entry.readAt > FRESH_MS) {
          entry = await this.load(month, 0);
          attempt = await this.apply(entry.doc, batch);
        }

        if (attempt.changed) {
          this.lastWrite.set(month, performance.now());
          const version = await this.bounded(
            this.storage.write(month, JSON.stringify(attempt.doc), entry.version),
          );
          this.lastWrite.set(month, performance.now());
          if (version === undefined) this.cache.delete(month);
          else {
            const written = { doc: attempt.doc, version, readAt: this.now() };
            // Ours is the newest unless a read has since seen a later generation.
            this.remember(month, written, this.cache.get(month));
          }
        }

        for (const { op, error } of attempt.refused) op.reject(error);
        for (const op of attempt.granted) {
          // Saved, but nobody is waiting for it any more.
          if (op.abandoned) this.queue.push({ kind: 'release', month, id: op.row.id });
          else op.resolve();
        }
        return;
      } catch (err) {
        // A write that failed may still have landed, so the copy is worthless.
        this.cache.delete(month);

        if (err instanceof LedgerConflict && ++conflicts <= MAX_CONFLICTS) {
          // Two instances in step would collide every time.
          if (this.storage.minWriteIntervalMs > 0) await this.sleep(100 + Math.random() * 400);
          continue;
        }
        const delay = this.storage.retryDelaysMs[failures];
        if (!(err instanceof LedgerConflict) && delay !== undefined && mayPass(err)) {
          failures++;
          await this.sleep(delay);
          continue;
        }

        console.error(`[spend] the ledger for ${month} could not be updated:`, err);
        this.abandonBatch(batch, err);
        return;
      }
    }
  }

  private abandonBatch(batch: Op[], err: unknown): void {
    for (const op of batch) {
      if (op.kind !== 'reserve') {
        this.parked.push(op);
        continue;
      }
      op.reject(new LedgerUnavailable(err));
      // The write may have landed. The call was not made, so take it back.
      this.parked.push({ kind: 'release', month: op.month, id: op.row.id });
    }
    if (this.parked.length > 0 && this.storage.retryDelaysMs.length > 0 && !this.parkedTimer) {
      this.parkedTimer = timers.setTimeout(() => {
        this.unpark();
        this.kick();
      }, PARKED_RETRY_MS);
      this.parkedTimer.unref();
    }
  }

  private async apply(
    stored: LedgerDoc,
    batch: Op[],
  ): Promise<{
    doc: LedgerDoc;
    changed: boolean;
    granted: ReserveOp[];
    refused: Array<{ op: ReserveOp; error: SpendLimitError }>;
  }> {
    const doc = structuredClone(stored);
    const granted: ReserveOp[] = [];
    const refused: Array<{ op: ReserveOp; error: SpendLimitError }> = [];
    const reserves = batch.filter((op): op is ReserveOp => op.kind === 'reserve');

    const otherMonths = new Map<string, LedgerDoc[]>();
    for (const { row, perMeetingLimit } of reserves) {
      if (!perMeetingLimit || otherMonths.has(row.meeting)) continue;
      otherMonths.set(row.meeting, await this.monthsBefore(row.meeting, doc.month));
    }

    // Settlements first: they free the room the reservations are asking for.
    let changed = applySettlements(doc, batch);
    for (const op of reserves) {
      const present = doc.reservations.some((r) => r.id === op.row.id);
      if (op.abandoned) {
        if (present) {
          doc.reservations = doc.reservations.filter((r) => r.id !== op.row.id);
          changed = true;
        }
        continue;
      }
      if (!present) {
        const error = this.refusal(op, doc, otherMonths.get(op.row.meeting) ?? []);
        if (error) {
          refused.push({ op, error });
          continue;
        }
        doc.reservations.push(op.row);
        changed = true;
      }
      granted.push(op);
    }
    return { doc, changed, granted, refused };
  }

  private refusal(op: ReserveOp, doc: LedgerDoc, earlier: LedgerDoc[]): SpendLimitError | null {
    const limits = this.limitsNano();
    const needed = op.row.nano;
    const over = (
      scope: SpendScope,
      envVar: string,
      limit: number,
      docs: LedgerDoc[],
      counts: (meeting: string, stage: LedgerStage) => boolean,
    ): SpendLimitError | null => {
      const total = sum(docs.map((d) => committed(d, counts)));
      // A limit of 0 means no calls at all, including one that would cost nothing.
      if (limit > 0 && total + needed <= limit) return null;
      const held = sum(docs.map((d) => this.held(d, counts)));
      return new SpendLimitError(scope, envVar, { spent: total - held, held, needed, limit });
    };

    const month = over('month', 'SPEND_LIMIT_MONTH_USD', limits.month, [doc], () => true);
    if (month) return month;

    const date = op.row.at.slice(0, 10);
    const today = committedOn(doc, date);
    if (limits.day <= 0 || today + needed > limits.day) {
      const held = this.heldOn(doc, date);
      return new SpendLimitError('day', 'SPEND_LIMIT_DAY_USD', {
        spent: today - held,
        held,
        needed,
        limit: limits.day,
      });
    }
    if (!op.perMeetingLimit) return null;

    const all = [doc, ...earlier];
    const mine = (meeting: string) => meeting === op.row.meeting;
    const meeting = over('meeting', 'SPEND_LIMIT_MEETING_USD', limits.meeting, all, mine);
    if (meeting || !LIVE_STAGES.has(op.row.stage)) return meeting;

    // Half, so a long meeting can still be transcribed and minuted at the end.
    return over(
      'live',
      'SPEND_LIMIT_MEETING_USD',
      Math.floor(limits.meeting / 2),
      all,
      (id, stage) => mine(id) && LIVE_STAGES.has(stage),
    );
  }

  private held(
    doc: LedgerDoc,
    counts: (meeting: string, stage: LedgerStage) => boolean,
  ): number {
    return sum(
      doc.reservations
        .filter((r) => this.inFlight.has(r.id) && counts(r.meeting, r.stage))
        .map((r) => r.nano),
    );
  }

  private heldOn(doc: LedgerDoc, date: string): number {
    return sum(
      doc.reservations
        .filter((r) => this.inFlight.has(r.id) && r.at.slice(0, 10) === date)
        .map((r) => r.nano),
    );
  }

  private limitsNano(): { meeting: number; month: number; day: number } {
    const { meetingUsd, monthUsd, dayUsd } = this.limits();
    const nano = (usd: number) => Math.floor(usd * NANO_PER_USD + 1e-6);
    return {
      meeting: nano(meetingUsd),
      month: nano(monthUsd),
      // A ledger built without a daily limit (one made by hand, in a test) has
      // none. The server's always passes one.
      day: typeof dayUsd === 'number' ? nano(dayUsd) : Number.POSITIVE_INFINITY,
    };
  }

  /* ----------------------------------------------------------- reading --- */

  private async monthsBefore(meetingId: string, month: string): Promise<LedgerDoc[]> {
    const previous = shiftMonth(month, -1);
    const months = monthsFor(meetingId, month).filter((m) => m !== month);
    const entries = await Promise.all(
      // Only the month just ended can still change, as its last calls settle.
      months.map((m) => this.load(m, m === previous ? FRESH_MS : Infinity)),
    );
    return entries.map((e) => e.doc);
  }

  /** A month as it will read once everything queued has been written. */
  private async view(month: string): Promise<LedgerDoc> {
    const current = monthOf(this.now());
    const old = month < shiftMonth(current, -1);
    const entry = await this.load(month, old ? Infinity : FRESH_MS);
    const doc = structuredClone(entry.doc);
    applySettlements(
      doc,
      [...this.current, ...this.parked, ...this.queue].filter((op) => op.month === month),
    );
    return doc;
  }

  /**
   * One read per month at a time, shared by everyone who asks while it is out:
   * a status poll every few seconds must not become a read per poll per month.
   */
  private async load(month: string, maxAgeMs: number): Promise<Entry> {
    const hit = this.cache.get(month);
    if (hit && this.now() - hit.readAt <= maxAgeMs) return hit;
    let pending = this.reads.get(month);
    if (!pending) {
      pending = this.readMonth(month).finally(() => this.reads.delete(month));
      this.reads.set(month, pending);
    }
    return pending;
  }

  private async readMonth(month: string): Promise<Entry> {
    const before = this.cache.get(month);
    const raw = await this.bounded(this.storage.read(month));
    const entry: Entry = {
      doc: raw ? parseDoc(raw.text, month) : emptyDoc(month),
      version: raw?.version ?? null,
      readAt: this.now(),
    };
    return this.remember(month, entry, before);
  }

  /**
   * Keep whichever copy is newer. Generations are numbers that only go up; for
   * a store whose versions are not (a file hash), a copy written while this one
   * was being read wins.
   */
  private remember(month: string, entry: Entry, before: Entry | undefined): Entry {
    const current = this.cache.get(month);
    if (current) {
      const a = generationOf(current.version);
      const b = generationOf(entry.version);
      const currentIsNewer =
        a !== null && b !== null ? a > b : current !== before;
      if (currentIsNewer) return current;
    }
    this.cache.set(month, entry);
    return entry;
  }

  private async bounded<T>(work: Promise<T>): Promise<T> {
    const ms = this.storage.opTimeoutMs;
    if (ms <= 0) return work;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = timers.setTimeout(() => reject(new Error(`no answer within ${ms}ms`)), ms);
        }),
      ]);
    } finally {
      timers.clearTimeout(timer);
    }
  }
}

function generationOf(version: string | null): bigint | null {
  if (version === null) return 0n;
  return /^\d+$/.test(version) ? BigInt(version) : null;
}

/** Settlements and releases, each of which does nothing if already applied. */
function applySettlements(doc: LedgerDoc, batch: Op[]): boolean {
  let changed = false;
  for (const op of batch) {
    if (op.kind === 'reserve') continue;
    const index = doc.reservations.findIndex((r) => r.id === op.id);
    if (index === -1) continue;
    const [row] = doc.reservations.splice(index, 1);
    if (op.kind === 'settle') charge(doc, row!, op.nano, op.assumed);
    changed = true;
  }
  return changed;
}

/** A refusal (no permission, no bucket) will be the same next time. */
function mayPass(err: unknown): boolean {
  const code = Number((err as { code?: unknown } | null)?.code);
  return !(code >= 400 && code < 500) || code === 408 || code === 429;
}
