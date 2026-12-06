/**
 * Spending limits, settlement, the spending ledger, automatic resume and retry.
 *
 * Every model call goes through the real accounting path: generate() reserves
 * the worst case in the ledger, calls `ai.models.generateContent` (stubbed here,
 * with usageMetadata like Vertex returns), and settles the real cost. The
 * ledger is the real one over an in-memory store, so conflicts and failures can
 * be forced. The server is booted in this process, as in pipeline.mjs.
 *
 * Nothing here may reach the network: no-network.mjs refuses any connection
 * that is not to this machine, and the Cloud Storage client is stubbed.
 */
import './no-network.mjs';

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import v8 from 'node:v8';
import vm from 'node:vm';

// Assigned, not defaulted: nothing here may run against a real project.
process.env.GOOGLE_CLOUD_PROJECT = 'spend-test';
process.env.GOOGLE_CLOUD_LOCATION = 'global';
// An empty and an unreadable limit: both must give the defaults.
process.env.SPEND_LIMIT_MEETING_USD = '';
process.env.SPEND_LIMIT_MONTH_USD = 'ten dollars';
process.env.SPEND_LIMIT_DAY_USD = '  ';
for (const stage of ['LIVE', 'DIGEST', 'TRANSCRIBE', 'IDENTIFY', 'MINUTES']) {
  delete process.env[`MODEL_${stage}`];
}
delete process.env.GCS_BUCKET;
delete process.env.RETAIN_AUDIO_DAYS;

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'minutes-spend-'));
process.env.DATA_DIR = DATA;

const out = console.log.bind(console);
const verbose = Boolean(process.env.SPEND_TEST_VERBOSE);
const quiet = () => {
  if (!verbose) console.log = console.warn = console.error = () => {};
};
const loud = () => Object.assign(console, { log: out, warn: real.warn, error: real.error });
const real = { warn: console.warn, error: console.error };

quiet();
const { config, parseSpendLimit } = await import('../dist/config.js');
const { __setGeneratorForTests, ai, generate, generateJson, MAX_ATTEMPTS } = await import(
  '../dist/gemini.js'
);
const { ApiError } = await import('@google/genai');
const spend = await import('../dist/spend.js');
const { Ledger, LedgerConflict, LedgerUnavailable, SpendLimitError } = await import(
  '../dist/ledger.js'
);
const { costNano, priceFor } = await import('../dist/pricing.js');
const { Bucket: GcsBucket, File: GcsFile } = await import('@google-cloud/storage');
const gcs = await import('../dist/gcs.js');
const store = await import('../dist/store.js');
const { WebSocket } = await import('ws');

const envLimits = { ...config.spend };
// Cloud Storage is off unless a test turns it on, whatever a .env says.
config.gcsBucket = undefined;
config.location = 'global';
Object.assign(config.models, {
  live: 'gemini-3.5-flash-lite',
  digest: 'gemini-3.5-flash-lite',
  transcribe: 'gemini-3.5-flash-lite',
  identify: 'gemini-3.8-flash',
  minutes: 'gemini-3.8-flash',
});
const DEFAULT_LIMITS = { meetingUsd: 3.9, monthUsd: 13, dayUsd: 5 };
const resetLimits = () => Object.assign(config.spend, DEFAULT_LIMITS);
const DEFAULT_RUN = { ...config.run };
const DEFAULT_ROLL_CALL = { ...config.rollCall };

let failures = 0;
let passes = 0;
function check(name, ok, detail = '') {
  out(`${ok ? '  PASS' : '  FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (ok) passes++;
  else failures++;
}
/**
 * A product bug that is reported and not yet fixed. It fails the run when
 * SPEND_STRICT is set, and is shown but not counted otherwise. Once it
 * passes, make it a check().
 */
let knownBugs = 0;
function knownBug(name, ok, detail = '') {
  if (ok || process.env.SPEND_STRICT) return check(name, ok, detail);
  knownBugs++;
  out(`  KNOWN BUG  ${name}${detail ? ` — ${detail}` : ''}`);
}
const section = (title) => out(`\n${title}`);

/* ---------------------------------------------------------------- timers --- */

const realSetTimeout = globalThis.setTimeout;
const sleep = (ms) => new Promise((r) => realSetTimeout(r, ms));
/** callVertex backs off 2s, 4s, 8s between attempts. Those fire at once here. */
const BACKOFF = new Set([2000, 4000, 8000]);
const backoffs = [];
/** Run during a backoff, before the retry it holds back: something done meanwhile. */
let onBackoff = null;
globalThis.setTimeout = function (fn, ms, ...args) {
  if (BACKOFF.has(ms)) {
    backoffs.push(ms);
    const during = onBackoff;
    if (during) {
      return realSetTimeout(() => Promise.resolve(during(ms)).then(() => fn(...args)), 0);
    }
    return realSetTimeout(fn, 0, ...args);
  }
  return realSetTimeout(fn, ms, ...args);
};
async function until(done, ms = 3_000) {
  const end = Date.now() + ms;
  while (!(await done()) && Date.now() < end) await sleep(10);
  return done();
}
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}
const settled = (p) => p.then((value) => ({ value }), (error) => ({ error }));

/** Seeded, so a failing property run can be repeated. */
function mulberry32(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ------------------------------------------------------------------ SDK --- */

/** Every request that reached the SDK, from every test. */
const requests = [];
let sdk = null;
__setGeneratorForTests(undefined);
ai.models.generateContent = async (request) => {
  requests.push(request);
  if (!sdk) throw new ApiError({ status: 400, message: 'no SDK stub installed' });
  return sdk(request, requests.length - 1);
};

const usage = (prompt, candidates, extra = {}) => ({
  promptTokenCount: prompt,
  ...(candidates !== undefined ? { candidatesTokenCount: candidates } : {}),
  totalTokenCount: prompt + (candidates ?? 0) + (extra.thoughtsTokenCount ?? 0),
  ...extra,
});
const ok200 = (text, usageMetadata, finishReason = 'STOP') => ({
  text,
  candidates: [{ finishReason }],
  ...(usageMetadata ? { usageMetadata } : {}),
});
/** UTF-8 bytes a request sends: the most tokens it can be, and what the reservation counts. */
const requestBytes = (req) =>
  req.contents.flatMap((c) => c.parts).reduce((n, p) => n + (p.text ? Buffer.byteLength(p.text) : 0), 0) +
  (req.config.systemInstruction ? Buffer.byteLength(req.config.systemInstruction) : 0) +
  (req.config.responseSchema ? Buffer.byteLength(JSON.stringify(req.config.responseSchema)) : 0);

/* --------------------------------------------------------------- ledger --- */

/** The ledger's documents, held in memory, with failures and conflicts on demand. */
const storages = [];
function memStorage({ conflictRate = 0, rng = Math.random, writeDelayMs = 0, writeTicks = 0, opTimeoutMs = 0 } = {}) {
  const docs = new Map();
  let generation = 0;
  const s = {
    docs,
    failRead: null,
    failWrite: null,
    hangRead: false,
    onWrite: null,
    writes: 0,
    async read(month) {
      if (s.hangRead) return new Promise(() => {});
      await null;
      if (s.failRead) throw s.failRead;
      const d = docs.get(month);
      return d ? { ...d } : null;
    },
    async write(month, text, expected) {
      if (writeDelayMs) await sleep(writeDelayMs);
      else await null;
      // A write that spans event-loop turns, so other calls queue behind it.
      for (let t = 0; t < writeTicks; t++) await new Promise((r) => setImmediate(r));
      if (s.failWrite) throw s.failWrite;
      if (rng() < conflictRate) {
        // Another writer got in first.
        const d = docs.get(month);
        if (d) docs.set(month, { text: d.text, version: String(++generation) });
        throw new LedgerConflict();
      }
      if ((docs.get(month)?.version ?? null) !== expected) throw new LedgerConflict();
      docs.set(month, { text, version: String(++generation) });
      s.writes++;
      s.onWrite?.(month, text);
      return String(generation);
    },
    minWriteIntervalMs: 0,
    retryDelaysMs: [],
    opTimeoutMs,
  };
  storages.push(s);
  return s;
}
const docOf = (s, month) => {
  const d = s.docs.get(month);
  return d ? JSON.parse(d.text) : null;
};

/** null: the real clock. */
let clock = null;
const now = () => clock ?? Date.now();
function newLedger(storage, limits = () => config.spend) {
  return new Ledger({ storage, limits, now, sleep: async () => {} });
}
function useLedger(storage) {
  const l = newLedger(storage);
  spend.__setLedgerForTests(l);
  return l;
}
async function charged(l, id) {
  await l.flush();
  return l.meeting(id);
}

/* ------------------------------------------------------------- meetings --- */

const meetingDir = (id) => path.join(config.dataDir, 'meetings', id);
function seedMeeting(id, meta = {}, files = {}) {
  fs.mkdirSync(meetingDir(id), { recursive: true });
  fs.writeFileSync(
    path.join(meetingDir(id), 'meta.json'),
    JSON.stringify({
      id,
      status: 'complete',
      title: 'SECRET-TITLE',
      body: '',
      location: '',
      date: '2026-12-02',
      expectedAttendees: ['Raymond Pun', 'Cheryl Lau'],
      apologies: [],
      agenda: [],
      pauses: [],
      createdAt: '2026-12-02T09:00:00.000Z',
      ...meta,
    }),
  );
  for (const [name, contents] of Object.entries(files)) {
    fs.writeFileSync(
      path.join(meetingDir(id), name),
      typeof contents === 'string' || Buffer.isBuffer(contents) ? contents : JSON.stringify(contents),
    );
  }
}
const metaOf = (id) => JSON.parse(fs.readFileSync(path.join(meetingDir(id), 'meta.json'), 'utf8'));
const usageLines = (id) => {
  try {
    return fs
      .readFileSync(path.join(meetingDir(id), 'usage.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};

const TRANSCRIPT = [
  { start: 0, end: 4, speaker: 'Speaker 1', text: 'ZEBRA-ALPHA we open the meeting' },
  { start: 5, end: 9, speaker: 'Speaker 2', text: 'ZEBRA-BRAVO the budget is late' },
];
/** Speaker 2's name was corrected by a person. */
const SPEAKERS = [
  { speakerId: 'Speaker 1', name: 'Raymond Pun', role: null, confidence: 'high', evidence: null, evidenceTime: null, segmentCount: 1 },
  { speakerId: 'Speaker 2', name: 'Cheryl Lau', role: null, confidence: 'high', evidence: null, evidenceTime: null, segmentCount: 1 },
];
const MINUTES = {
  bodyName: 'Board',
  title: 'SECRET-TITLE',
  date: '2026-12-02',
  location: '',
  present: [],
  items: [
    {
      number: '1',
      heading: 'Budget',
      discussion: 'Discussed.',
      resolutions: [],
      motions: [],
      actions: [],
      evidence: [],
    },
  ],
  flaggedForReview: [],
};
const ONE_SECOND = Buffer.alloc(32_000);

/** A model that answers each stage, charging what it was asked for. */
function pipelineSdk({ speakers = 'confident', minutes = MINUTES } = {}) {
  return (req) => {
    const text = JSON.stringify(req.contents);
    const u = usage(1_000, 200);
    if (/Reply with ok set to true/.test(text)) return ok200('{"ok":true}', u);
    if (req.config.responseSchema && /segments/.test(JSON.stringify(req.config.responseSchema))) {
      return ok200(JSON.stringify({ segments: TRANSCRIPT }), u);
    }
    if (req.config.responseSchema && /speakerId/.test(JSON.stringify(req.config.responseSchema))) {
      const confident = speakers === 'confident';
      return ok200(
        JSON.stringify({
          speakers: [
            { speakerId: 'Speaker 1', name: 'Raymond Pun', confidence: confident ? 'high' : 'low', evidence: null, evidenceTime: null },
            { speakerId: 'Speaker 2', name: confident ? 'Shirley' : null, confidence: confident ? 'high' : 'low', evidence: null, evidenceTime: null },
          ],
        }),
        u,
      );
    }
    return ok200(JSON.stringify(minutes), u);
  };
}
const stageOfRequest = (req) => {
  const schema = JSON.stringify(req.config.responseSchema ?? {});
  if (/segments/.test(schema)) return 'transcribe';
  if (/speakerId/.test(schema)) return 'identify';
  return 'minutes';
};

/* ------------------------------------------------------- slow meta reads --- */

const metaWatch = { path: null, gate: null, reads: 0, writes: 0 };
const fspReadFile = fsp.readFile;
const fspRename = fsp.rename;
fsp.readFile = function (file, ...rest) {
  if (metaWatch.path && file === metaWatch.path) {
    metaWatch.reads++;
    if (metaWatch.gate) return metaWatch.gate.then(() => fspReadFile.call(this, file, ...rest));
  }
  return fspReadFile.call(this, file, ...rest);
};
fsp.rename = function (from, to, ...rest) {
  if (metaWatch.path && to === metaWatch.path) metaWatch.writes++;
  return fspRename.call(this, from, to, ...rest);
};

/* ---------------------------------------------------------------- server --- */

const freePort = () =>
  new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
let boots = 0;
/** A cold start: its own copy of the server module, on its own port. */
async function bootServer() {
  config.port = await freePort();
  const base = `http://127.0.0.1:${config.port}`;
  await import(`../dist/index.js?spend-boot=${++boots}`);
  await until(async () => (await fetch(`${base}/api/meetings`).catch(() => null))?.ok === true);
  return base;
}
async function api(base, method, route, body) {
  const res = await fetch(`${base}${route}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, body: json };
}

/* ---------------------------------------------------------- text calls --- */

const MODEL = 'gemini-3.5-flash-lite';
/** 1,000 characters and 1,000 output tokens at 0.30 / 2.50: $0.0028 at most. */
const WORST = 1_000 * 300 + 1_000 * 2_500;
const textCall = (meetingId, { chars = 1_000, maxOut = 1_000, label = 'identify-speakers', model = MODEL } = {}) =>
  generate({ model, label, meetingId, parts: [{ text: 'x'.repeat(chars) }], maxOutputTokens: maxOut });
const SETTLED = 1_000 * 300 + 100 * 2_500; // usage(1000, 100) on MODEL
const okText = () => ok200('ok', usage(1_000, 100));
const MONTH = new Date().toISOString().slice(0, 7);
const cleanup = [];
const bucketFiles = [];
function listFiles(dir) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const name = path.join(entry.parentPath ?? entry.path, entry.name);
    found.push({ name, text: fs.readFileSync(name, 'utf8') });
  }
  return found;
}

try {
  /* ------------------------------------------------------------- limits --- */

  section('1. Limits come from the environment, and a typo keeps the default');
  {
    check(
      'empty SPEND_LIMIT_MEETING_USD gives 3.90',
      envLimits.meetingUsd === 3.9,
      String(envLimits.meetingUsd),
    );
    check(
      'unreadable SPEND_LIMIT_MONTH_USD gives 13',
      envLimits.monthUsd === 13,
      String(envLimits.monthUsd),
    );
    check('blank SPEND_LIMIT_DAY_USD gives 5', envLimits.dayUsd === 5, String(envLimits.dayUsd));
    const cases = [
      [undefined, 7],
      ['', 7],
      ['   ', 7],
      ['abc', 7],
      ['-1', 7],
      ['1e3', 7],
      ['Infinity', 7],
      ['$5', 7],
      ['0', 0],
      [' 2.50 ', 2.5],
      ['.5', 0.5],
    ];
    const wrong = cases.filter(([raw, want]) => parseSpendLimit(raw, 7, 'X') !== want);
    check(
      'blank, negative, exponent and non-numbers give the default; 0 stays 0',
      wrong.length === 0,
      wrong.map(([raw]) => JSON.stringify(raw)).join(', ') || `${cases.length} cases`,
    );
  }

  section('2. A call is refused before it is made when it could pass a limit');
  {
    resetLimits();
    const S = memStorage();
    useLedger(S);
    const M = '2026-12-02-limit001';
    sdk = okText;
    await textCall(M); // settled: 550,000 nano
    const hang = deferred();
    sdk = () => hang.promise;
    const n = requests.length;
    const inFlight = settled(textCall(M)); // held: 2,800,000
    await until(() => requests.length === n + 1);
    sdk = okText;

    // settled + in flight + this call = 6,150,000 nano.
    config.spend.meetingUsd = 0.006_149_999;
    const before = requests.length;
    const refused = await settled(textCall(M));
    check(
      'meeting: settled + in-flight + worst case one nano-dollar over is refused',
      refused.error instanceof SpendLimitError && refused.error.scope === 'meeting',
      refused.error?.message ?? 'allowed',
    );
    check('and the model was not called', requests.length === before, `${requests.length - before} call(s)`);
    check(
      'the refusal names the meeting limit and its variable',
      /limit for this meeting/.test(refused.error?.message) &&
        /SPEND_LIMIT_MEETING_USD/.test(refused.error?.message) &&
        refused.error?.envVar === 'SPEND_LIMIT_MEETING_USD',
      refused.error?.message,
    );
    config.spend.meetingUsd = 0.00615;
    const exact = await settled(textCall(M));
    check(
      'exactly at the meeting limit is allowed',
      !exact.error && requests.length === before + 1,
      exact.error?.message ?? 'allowed',
    );
    hang.resolve(okText());
    await inFlight;

    // The month counts every meeting.
    resetLimits();
    const S2 = memStorage();
    useLedger(S2);
    await textCall('2026-12-02-montha01');
    const hang2 = deferred();
    sdk = () => hang2.promise;
    const n2 = requests.length;
    const other = settled(textCall('2026-12-02-monthb01'));
    await until(() => requests.length === n2 + 1);
    sdk = okText;
    config.spend.monthUsd = 0.006_149_999;
    const monthRefused = await settled(textCall('2026-12-02-monthc01'));
    check(
      'month: other meetings, settled and in flight, count towards it',
      monthRefused.error instanceof SpendLimitError && monthRefused.error.scope === 'month',
      monthRefused.error?.message ?? 'allowed',
    );
    check(
      'the refusal names the monthly limit and its variable',
      /limit for this month/.test(monthRefused.error?.message) &&
        /SPEND_LIMIT_MONTH_USD/.test(monthRefused.error?.message),
      monthRefused.error?.message,
    );
    config.spend.monthUsd = 0.00615;
    const monthExact = await settled(textCall('2026-12-02-monthc01'));
    check('exactly at the monthly limit is allowed', !monthExact.error, monthExact.error?.message ?? 'allowed');
    hang2.resolve(okText());
    await other;

    // Live text may use half the meeting's limit.
    resetLimits();
    useLedger(memStorage());
    config.spend.meetingUsd = 0.005; // half: 2,500,000 nano
    const L1 = '2026-12-02-live0001';
    const liveCalls = {};
    for (const label of ['live-chunk', 'roll-call-check', 'digest-300s']) {
      liveCalls[label] = await settled(textCall(L1, { label }));
    }
    check(
      'live, roll call and digest are refused past half the meeting limit',
      Object.values(liveCalls).every((r) => r.error instanceof SpendLimitError && r.error.scope === 'live'),
      Object.entries(liveCalls).map(([k, r]) => `${k}: ${r.error?.scope ?? 'allowed'}`).join(', '),
    );
    check(
      'and the message says it is the live share of the meeting limit',
      /half/.test(liveCalls['live-chunk'].error?.message) &&
        /SPEND_LIMIT_MEETING_USD/.test(liveCalls['live-chunk'].error?.message),
      liveCalls['live-chunk'].error?.message,
    );
    const draft = await settled(textCall(L1, { label: 'draft-minutes' }));
    check('the same cost for the minutes is allowed', !draft.error, draft.error?.message ?? 'allowed');
    const smallLive = await settled(textCall(L1, { label: 'live-chunk', chars: 0 }));
    check(
      'other stages do not use up the live share',
      !smallLive.error,
      smallLive.error?.message ?? 'live call of exactly half allowed after the minutes',
    );

    // 0 switches calls off.
    resetLimits();
    const Z = memStorage();
    useLedger(Z);
    config.spend.meetingUsd = 0;
    const n3 = requests.length;
    const zeroMeeting = await settled(textCall('2026-12-02-zero0001', { chars: 0, maxOut: 1 }));
    check(
      'a meeting limit of 0 refuses every meeting call',
      zeroMeeting.error instanceof SpendLimitError &&
        zeroMeeting.error.scope === 'meeting' &&
        /SPEND_LIMIT_MEETING_USD is 0/.test(zeroMeeting.error.message),
      zeroMeeting.error?.message ?? 'allowed',
    );
    const preflight = await settled(textCall(spend.PREFLIGHT_ID));
    check(
      'the preflight check has no meeting limit',
      !preflight.error,
      preflight.error?.message ?? 'allowed',
    );
    config.spend.meetingUsd = 3.9;
    config.spend.monthUsd = 0;
    const zeroMonth = await Promise.all([
      settled(textCall('2026-12-02-zero0001', { chars: 0, maxOut: 1 })),
      settled(textCall(spend.PREFLIGHT_ID, { chars: 0, maxOut: 1 })),
    ]);
    check(
      'a monthly limit of 0 refuses meetings and the preflight check',
      zeroMonth.every((r) => r.error instanceof SpendLimitError && r.error.scope === 'month'),
      zeroMonth.map((r) => r.error?.scope ?? 'allowed').join(', '),
    );
    // Against an empty ledger, so nothing already spent is what refuses it.
    const free = await settled(
      newLedger(memStorage()).reserve({ meetingId: '2026-12-02-zero0001', stage: 'minutes', nano: 0, perMeetingLimit: true, deadlineMs: 1_000 }),
    );
    check('even a call that would cost nothing', free.error instanceof SpendLimitError, free.error?.message ?? 'allowed');
    check('none of them reached the model', requests.length === n3 + 1, `${requests.length - n3} call(s)`);

    // A refusal is final for the call: never retried.
    resetLimits();
    useLedger(memStorage());
    backoffs.length = 0;
    const n4 = requests.length;
    sdk = () => {
      config.spend.meetingUsd = 0;
      throw new ApiError({ status: 503, message: 'overloaded' });
    };
    const notRetried = await settled(textCall('2026-12-02-retry001'));
    check(
      'a limit reached between attempts stops the retries at once',
      notRetried.error instanceof SpendLimitError &&
        requests.length === n4 + 1 &&
        backoffs.join() === '2000',
      `${notRetried.error?.name}: ${requests.length - n4} call(s), waits ${backoffs.join('/')}`,
    );
    resetLimits();
    const F = memStorage();
    useLedger(F);
    const n5 = requests.length;
    sdk = () => {
      F.failWrite = new Error('bucket unreachable');
      throw new ApiError({ status: 503, message: 'overloaded' });
    };
    const ledgerGone = await settled(textCall('2026-12-02-retry002'));
    check(
      'so does a ledger that stops answering between attempts',
      ledgerGone.error instanceof LedgerUnavailable && requests.length === n5 + 1,
      `${ledgerGone.error?.name}: ${requests.length - n5} call(s)`,
    );
  }

  section('2b. The daily limit');
  {
    resetLimits();
    useLedger(memStorage());
    config.spend.dayUsd = 0.005;
    sdk = okText;
    await textCall('2026-12-02-daya0001'); // 550,000 settled today
    const n = requests.length;
    // 300,000 + 4,250,000 more would make 5,100,000.
    const big = { chars: 1_000, maxOut: 1_700 };
    const over = await settled(textCall('2026-12-02-dayb0001', big));
    check(
      "a call that would pass today's limit is refused, in any meeting",
      over.error instanceof SpendLimitError && over.error.scope === 'day' && requests.length === n,
      over.error?.message ?? 'allowed',
    );
    check(
      'the refusal names the daily limit and its variable',
      /today \(UTC\)/.test(over.error?.message) &&
        /SPEND_LIMIT_DAY_USD/.test(over.error?.message) &&
        over.error?.envVar === 'SPEND_LIMIT_DAY_USD',
      over.error?.message,
    );
    const preflight = await settled(textCall(spend.PREFLIGHT_ID, big));
    check('the preflight check is held to it too', preflight.error?.scope === 'day', preflight.error?.message ?? 'allowed');
    config.spend.monthUsd = 0.001;
    const both = await settled(textCall('2026-12-02-dayb0001', big));
    check('past both the month and the day, the month is named', both.error?.scope === 'month', both.error?.scope ?? 'allowed');
    resetLimits();
    config.spend.dayUsd = 0;
    const zero = await settled(textCall('2026-12-02-dayc0001', { chars: 0, maxOut: 1 }));
    check(
      'a daily limit of 0 refuses every call',
      zero.error?.scope === 'day' && /SPEND_LIMIT_DAY_USD is 0/.test(zero.error?.message),
      zero.error?.message ?? 'allowed',
    );
    // Against an empty ledger, so nothing already spent is what refuses it.
    const freeToday = await settled(
      newLedger(memStorage()).reserve({ meetingId: spend.PREFLIGHT_ID, stage: 'other', nano: 0, perMeetingLimit: false, deadlineMs: 1_000 }),
    );
    check('a daily limit of 0 refuses even a call that would cost nothing', freeToday.error?.scope === 'day', freeToday.error?.message ?? 'allowed');
    resetLimits();

    // A call reserved before midnight belongs to the day it was reserved on.
    const M = memStorage();
    const LM = useLedger(M);
    try {
      clock = Date.UTC(2026, 11, 1, 23, 59, 59);
      const hang = deferred();
      sdk = () => hang.promise;
      const n2 = requests.length;
      const late = settled(textCall('2026-12-01-night001'));
      await until(() => requests.length === n2 + 1);
      clock = Date.UTC(2026, 11, 2, 0, 0, 30);
      config.spend.dayUsd = WORST / 1e9; // room for exactly one call today
      sdk = okText;
      const morning = await settled(textCall('2026-12-02-morn0001'));
      hang.resolve(okText());
      await late;
      await LM.flush();
      const days = docOf(M, '2026-12').days;
      const on = (date) => days.find((d) => d.date === date)?.nano;
      check(
        'a call in flight over midnight does not use up the new day',
        !morning.error,
        morning.error?.message ?? 'allowed',
      );
      check(
        'and is charged to the day it was reserved on',
        on('2026-12-01') === SETTLED && on('2026-12-02') === SETTLED,
        JSON.stringify(days),
      );
      const totals = await LM.month();
      check(
        "the ledger reports today's total",
        totals.date === '2026-12-02' && totals.dayNano === SETTLED && totals.nano === 2 * SETTLED,
        JSON.stringify(totals),
      );
    } finally {
      clock = null;
      resetLimits();
    }

    // Written before there was a daily limit.
    const old = memStorage();
    old.docs.set(MONTH, {
      version: '1',
      text: JSON.stringify({
        version: 1,
        month: MONTH,
        meetings: [{ id: '2026-12-02-olddoc01', stages: [{ stage: 'minutes', nano: 1_000, calls: 1, assumed: false }] }],
        reservations: [],
      }),
    });
    const LO = useLedger(old);
    sdk = okText;
    const fine = await settled(textCall('2026-12-02-olddoc01'));
    await LO.flush();
    check(
      'a ledger document without days still reads, and gains them',
      !fine.error && (await LO.month()).nano === 1_000 + SETTLED && Array.isArray(docOf(old, MONTH).days),
      fine.error?.message ?? JSON.stringify(docOf(old, MONTH).days),
    );
  }

  /* --------------------------------------------------------- settlement --- */

  section('3. Settlement: what each outcome costs');
  {
    resetLimits();
    const S = memStorage();
    const L = useLedger(S);
    let k = 0;
    const id = () => {
      const m = `2026-12-02-settle${String(++k).padStart(2, '0')}`;
      seedMeeting(m);
      return m;
    };
    const thinking = usage(1_000, 200, { thoughtsTokenCount: 300 });

    const a = id();
    sdk = () => ok200('ok', thinking);
    await textCall(a);
    const aSpend = await charged(L, a);
    check(
      'a 200 is charged at actual usage, thinking as output',
      aSpend.nano === 1_000 * 300 + (200 + 300) * 2_500 && aSpend.assumed === false,
      `${aSpend.nano} nano`,
    );
    const [aLine] = usageLines(a);
    check(
      'and logged with its tokens and cost',
      aLine?.inputTokens === 1_000 &&
        aLine.outputTokens === 200 &&
        aLine.thinkingTokens === 300 &&
        aLine.usd === 0.00155 &&
        aLine.model === MODEL &&
        aLine.stage === 'identify' &&
        !Number.isNaN(Date.parse(aLine.time)),
      JSON.stringify(aLine),
    );
    check(
      'nothing is left reserved once it is settled',
      docOf(S, MONTH).reservations.length === 0,
      `${docOf(S, MONTH).reservations.length} reservation(s)`,
    );

    // Without a total, the thinking count is the only record of it.
    const a2 = id();
    sdk = () => ok200('ok', { promptTokenCount: 1_000, candidatesTokenCount: 200, thoughtsTokenCount: 300 });
    await textCall(a2);
    const a2Spend = await charged(L, a2);
    check(
      'thinking is charged as output when no total is reported',
      a2Spend.nano === aSpend.nano,
      `${a2Spend.nano} nano`,
    );

    const b = id();
    const nb = requests.length;
    sdk = () => ok200('{"cut', thinking, 'MAX_TOKENS');
    const truncated = await settled(textCall(b));
    const bSpend = await charged(L, b);
    check(
      'a 200 cut off at MAX_TOKENS is still charged, and not retried',
      /truncated/.test(truncated.error?.message) && bSpend.nano === aSpend.nano && requests.length === nb + 1,
      `${bSpend.nano} nano, ${requests.length - nb} call(s)`,
    );

    const c = id();
    sdk = () => ok200('', usage(1_000), 'SAFETY');
    const empty = await settled(textCall(c));
    const cSpend = await charged(L, c);
    check(
      'an empty 200 is still charged',
      /Empty response/.test(empty.error?.message) && cSpend.nano === 1_000 * 300 && cSpend.calls === 1,
      `${cSpend.nano} nano`,
    );

    const d = id();
    sdk = () => ok200('this is not json', usage(1_000, 100));
    const bad = await settled(
      generateJson({ model: MODEL, label: 'identify-speakers', meetingId: d, parts: [{ text: 'x' }], maxOutputTokens: 1_000 }),
    );
    const dSpend = await charged(L, d);
    check(
      'an unparseable 200 is still charged',
      /unparseable/.test(bad.error?.message) && dSpend.nano === SETTLED,
      `${dSpend.nano} nano`,
    );

    const e = id();
    sdk = () => {
      throw new ApiError({ status: 400, message: 'bad request' });
    };
    const monthBefore = (await L.month()).nano;
    await settled(textCall(e));
    const eSpend = await charged(L, e);
    check(
      'an HTTP error status releases the reservation: not billed',
      eSpend.nano === 0 && eSpend.calls === 0 && (await L.month()).nano === monthBefore,
      `${eSpend.nano} nano, ${eSpend.calls} call(s)`,
    );
    check(
      'and is not logged as a call',
      usageLines(e).length === 0 && docOf(S, MONTH).reservations.length === 0,
      `${usageLines(e).length} line(s)`,
    );

    const f = id();
    sdk = () => {
      throw new Error('socket hang up');
    };
    await settled(textCall(f));
    const fSpend = await charged(L, f);
    check(
      'an error with no status charges the whole reservation, marked assumed',
      fSpend.nano === WORST && fSpend.assumed === true,
      `${fSpend.nano} nano, assumed ${fSpend.assumed}`,
    );
    const [fLine] = usageLines(f);
    check('and logs it as assumed', fLine?.assumed === true && fLine.noResponse === true, JSON.stringify(fLine));

    // A request that never left this machine cannot have been billed (#21);
    // one that failed after it was sent may have been. Shaped as fetch throws
    // them: a TypeError with no status, the reason in the cause.
    const fetchFailed = (cause, message = 'fetch failed') => new TypeError(message, { cause });
    const sysErr = (message, code, syscall, extra = {}) =>
      Object.assign(new Error(message), { code, ...(syscall ? { syscall } : {}), ...extra });
    const undiciErr = (name, message, code) => Object.assign(new Error(message), { name, code });
    // One made for real: a port on this machine with nothing listening.
    const closedPort = await freePort();
    const realRefused = await fetch(`http://127.0.0.1:${closedPort}/`).then(
      () => null,
      (err) => err,
    );
    const preSend = [
      ['ECONNREFUSED, made for real', realRefused],
      ['EAI_AGAIN', fetchFailed(sysErr('getaddrinfo EAI_AGAIN europe-west4-aiplatform.googleapis.com', 'EAI_AGAIN', 'getaddrinfo'))],
      ['ENOTFOUND', fetchFailed(sysErr('getaddrinfo ENOTFOUND europe-west99-aiplatform.googleapis.com', 'ENOTFOUND', 'getaddrinfo'))],
      ['UND_ERR_CONNECT_TIMEOUT', fetchFailed(undiciErr('ConnectTimeoutError', 'Connect Timeout Error (attempted address: x:443, timeout: 10000ms)', 'UND_ERR_CONNECT_TIMEOUT'))],
      ['ETIMEDOUT on connect', fetchFailed(sysErr('connect ETIMEDOUT 142.250.0.1:443', 'ETIMEDOUT', 'connect'))],
      ['ETIMEDOUT on connect, every address (AggregateError)', fetchFailed(Object.assign(
        new AggregateError([sysErr('connect ETIMEDOUT 142.250.0.1:443', 'ETIMEDOUT', 'connect'), sysErr('connect ETIMEDOUT [2a00::1]:443', 'ETIMEDOUT', 'connect')]),
        { code: 'ETIMEDOUT' },
      ))],
    ];
    const afterSend = [
      ['ECONNRESET on read', fetchFailed(sysErr('read ECONNRESET', 'ECONNRESET', 'read'))],
      ['UND_ERR_SOCKET', fetchFailed(undiciErr('SocketError', 'other side closed', 'UND_ERR_SOCKET'))],
      ['terminated partway through the body', fetchFailed(sysErr('read ECONNRESET', 'ECONNRESET', 'read'), 'terminated')],
      ['ETIMEDOUT on read', fetchFailed(sysErr('read ETIMEDOUT', 'ETIMEDOUT', 'read'))],
      ['no code at all', new Error('socket hang up')],
    ];
    check(
      'the real refused connection is shaped as expected',
      realRefused instanceof TypeError && realRefused.cause?.code === 'ECONNREFUSED' && realRefused.cause?.syscall === 'connect',
      `${realRefused?.message} ${realRefused?.cause?.code} ${realRefused?.cause?.syscall}`,
    );
    for (const [what, err] of preSend) {
      const m = id();
      const n = requests.length;
      sdk = () => {
        throw err;
      };
      await settled(textCall(m));
      const s = await charged(L, m);
      check(
        `never sent, ${what}: nothing booked, nothing logged`,
        requests.length > n && s.nano === 0 && s.calls === 0 && usageLines(m).length === 0 && docOf(S, MONTH).reservations.length === 0,
        `${requests.length - n} attempt(s), ${s.nano} nano, ${s.calls} call(s), ${usageLines(m).length} line(s)`,
      );
    }
    for (const [what, err] of afterSend) {
      const m = id();
      const n = requests.length;
      sdk = () => {
        throw err;
      };
      await settled(textCall(m));
      const tries = requests.length - n;
      const s = await charged(L, m);
      const lines = usageLines(m);
      check(
        `maybe sent, ${what}: every attempt booked in full, marked assumed`,
        tries >= 1 && s.nano === tries * WORST && s.calls === tries && s.assumed === true &&
          lines.length === tries && lines.every((l) => l.assumed === true && l.noResponse === true),
        `${tries} attempt(s), ${s.nano} nano of ${tries * WORST}, ${lines.length} line(s)`,
      );
    }

    // End to end: three refused attempts, then an answer. Only the answer is booked.
    const r1 = id();
    const nr1 = requests.length;
    sdk = (_req, i) => {
      if (i - nr1 < 3) throw realRefused;
      return okText();
    };
    const recovered = await settled(textCall(r1));
    const r1Spend = await charged(L, r1);
    check(
      'refused three times, then answered: only the answer is booked',
      recovered.value === 'ok' && requests.length - nr1 === 4 && r1Spend.nano === SETTLED && r1Spend.calls === 1 && usageLines(r1).length === 1 && !usageLines(r1)[0].assumed,
      `${requests.length - nr1} attempt(s), ${r1Spend.nano} nano, ${r1Spend.calls} call(s), ${usageLines(r1).length} line(s)`,
    );
    // Refused every time: nothing booked, and every limit has the room it had.
    const r2 = id();
    const nr2 = requests.length;
    const before = { month: await L.month(), left: await L.remaining(r2) };
    sdk = () => {
      throw realRefused;
    };
    const down = await settled(textCall(r2));
    const after = { month: await L.month(), left: await L.remaining(r2) };
    check(
      'refused on every attempt: tried four times, nothing booked, the limits unchanged',
      /failed after retries: fetch failed \(ECONNREFUSED\)/.test(down.error?.message) &&
        requests.length - nr2 === MAX_ATTEMPTS &&
        (await charged(L, r2)).nano === 0 &&
        usageLines(r2).length === 0 &&
        after.month.nano === before.month.nano &&
        after.month.dayNano === before.month.dayNano &&
        after.left === before.left &&
        docOf(S, MONTH).reservations.length === 0,
      `${down.error?.message}; ${requests.length - nr2} attempt(s); month ${before.month.nano}->${after.month.nano}, day ${before.month.dayNano}->${after.month.dayNano}, room ${before.left}->${after.left}`,
    );
    // The test blocker's error is not taken as never sent: a leaked call is booked.
    const leaked = id();
    sdk = () => {
      throw fetchFailed(Object.assign(new Error('network access blocked in tests: connect example.com:443'), { code: 'ENETBLOCKED' }));
    };
    const nl = requests.length;
    await settled(textCall(leaked));
    check(
      "the test blocker's ENETBLOCKED: one attempt, booked as maybe sent",
      requests.length - nl === 1 && (await charged(L, leaked)).nano === WORST,
      `${requests.length - nl} attempt(s)`,
    );

    const g = id();
    sdk = () => ok200('ok', undefined);
    await textCall(g);
    const gSpend = await charged(L, g);
    check(
      'a 200 without usageMetadata charges the reservation, marked assumed',
      gSpend.nano === WORST && gSpend.assumed === true && usageLines(g)[0]?.assumed === true,
      `${gSpend.nano} nano`,
    );

    const h = id();
    sdk = () => ok200('ok', usage(1_000, 100));
    await textCall(h, { model: 'gemini-9-imaginary' });
    const hSpend = await charged(L, h);
    check(
      'a model missing from the price list is charged at 4.00 / 20.00',
      hSpend.nano === 1_000 * 4_000 + 100 * 20_000,
      `${hSpend.nano} nano`,
    );
    check(
      'and flagged as a guessed price',
      hSpend.assumed === true && usageLines(h)[0]?.priceAssumed === true,
      JSON.stringify(usageLines(h)[0]),
    );

    const i = id();
    config.location = 'europe-west4';
    try {
      sdk = () => ok200('ok', thinking);
      await textCall(i);
    } finally {
      config.location = 'global';
    }
    const iSpend = await charged(L, i);
    check(
      'a regional endpoint costs a tenth more',
      iSpend.nano === 1_000 * 330 + 500 * 2_750,
      `${iSpend.nano} nano`,
    );

    const j = id();
    sdk = () =>
      ok200(
        'ok',
        usage(1_000, 100, {
          promptTokensDetails: [
            { modality: 'TEXT', tokenCount: 360 },
            { modality: 'AUDIO', tokenCount: 640 },
          ],
        }),
      );
    await textCall(j, { model: 'gemini-3.1-flash-lite' });
    const jSpend = await charged(L, j);
    check(
      'reported audio tokens are charged at the audio rate',
      jSpend.nano === 360 * 250 + 640 * 500 + 100 * 1_500 && usageLines(j)[0]?.audioInputTokens === 640,
      `${jSpend.nano} nano`,
    );

    // A token is never shorter than a byte of UTF-8; a Chinese character is three.
    const zh = id();
    sdk = () => ok200('ok', undefined); // charged at the reservation
    await generate({
      model: MODEL,
      label: 'identify-speakers',
      meetingId: zh,
      parts: [{ text: '會議'.repeat(500) }],
      maxOutputTokens: 1_000,
    });
    const zhSpend = await charged(L, zh);
    check(
      'a Chinese prompt is reserved at 3 bytes a character',
      zhSpend.nano === 3_000 * 300 + 1_000 * 2_500,
      `${zhSpend.nano} nano for 1,000 characters`,
    );

    // The 3.8 Flash price rise, by the ledger's clock.
    const rise = Date.UTC(2027, 0, 1);
    const flashCost = async (at, label) => {
      clock = at;
      try {
        const m = `2026-12-31-rise${label}`;
        seedMeeting(m);
        sdk = () => ok200('ok', usage(1_000, 100));
        await textCall(m, { model: 'gemini-3.8-flash' });
        return (await charged(L, m)).nano;
      } finally {
        clock = null;
      }
    };
    const beforeRise = await flashCost(rise - 1, '0001');
    const afterRise = await flashCost(rise, '0002');
    check(
      '3.8 Flash doubles at 2027-01-01T00:00:00Z',
      beforeRise === 1_000 * 750 + 100 * 3_750 && afterRise === 1_000 * 1_500 + 100 * 7_500,
      `${beforeRise} then ${afterRise} nano`,
    );
    const table = [
      ['gemini-3.5-flash-lite', rise, 0.3, 0.3, 2.5],
      ['gemini-3.1-flash-lite', rise, 0.25, 0.5, 1.5],
      ['gemini-3.8-flash', rise - 1, 0.75, 0.75, 3.75],
      ['gemini-3.6-flash', rise - 1, 0.75, 0.75, 3.75],
      ['gemini-3.6-flash', rise, 1.5, 1.5, 7.5],
      ['gemini-4-hydrogen', rise, 1.5, 1.5, 7.5],
      ['gemini-9-imaginary', rise, 4, 4, 20],
    ];
    const off = table.filter(([m, at, t, au, o]) => {
      const p = priceFor(m, at);
      return p.text !== t || p.audio !== au || p.output !== o || p.priceAssumed !== (m === 'gemini-9-imaginary');
    });
    check('the price table matches the published prices', off.length === 0, off.map(([m]) => m).join(', '));
    check(
      'prices are exact in nano-dollars',
      costNano('gemini-3.5-flash-lite', { text: 1, audio: 0, output: 1 }, rise).nano === 2_800,
    );
  }

  /* ------------------------------------------------------------- ledger --- */

  section('4. The ledger outlives the call, the instance and the meeting');
  {
    resetLimits();
    // Writes take a while, so a call made before the write lands would be seen.
    const S = memStorage({ writeDelayMs: 5 });
    useLedger(S);
    let seen = null;
    sdk = () => {
      seen = docOf(S, MONTH)?.reservations.find((r) => r.meeting === '2026-12-02-before01') ?? null;
      return okText();
    };
    await textCall('2026-12-02-before01');
    check(
      'the reservation is saved before the model is called',
      seen?.nano === WORST && seen.stage === 'identify',
      JSON.stringify(seen),
    );

    // A dead instance's reservation.
    const dead = memStorage();
    dead.docs.set(MONTH, {
      version: 'v0',
      text: JSON.stringify({
        version: 1,
        month: MONTH,
        meetings: [],
        reservations: [
          { id: 'left-by-a-dead-instance', meeting: '2026-12-02-deadbeef', stage: 'transcribe', nano: 5_000_000_000, at: new Date().toISOString() },
        ],
      }),
    });
    const L2 = useLedger(dead);
    const month = await L2.month();
    const meeting = await L2.meeting('2026-12-02-deadbeef');
    check(
      'a reservation left by a dead instance counts as spent',
      month.nano === 5_000_000_000 && meeting.nano === 5_000_000_000 && meeting.assumed === true,
      `month ${month.nano}, meeting ${meeting.nano}`,
    );
    // The dead reservation was made today, so it fills the daily limit too.
    config.spend.dayUsd = 13;
    config.spend.monthUsd = 5.002;
    const n = requests.length;
    sdk = okText;
    const pastIt = await settled(textCall('2026-12-02-alive001'));
    check(
      'and refuses a call it leaves no room for',
      pastIt.error instanceof SpendLimitError && pastIt.error.scope === 'month' && requests.length === n,
      pastIt.error?.message ?? 'allowed',
    );
    config.spend.monthUsd = 5.0028;
    await textCall('2026-12-02-alive001');
    await L2.flush();
    check(
      'it is never released',
      docOf(dead, MONTH).reservations.some((r) => r.id === 'left-by-a-dead-instance'),
    );
    resetLimits();

    // Month rollover, with a meeting that spans it.
    const R = memStorage();
    const LR = useLedger(R);
    const spans = '2026-11-30-span0001';
    clock = Date.UTC(2026, 10, 30, 23, 59, 0);
    try {
      config.spend.monthUsd = 0.003;
      sdk = okText;
      await textCall(spans); // 550,000 in November, and 2,800,000 more is over
      const novRefused = await settled(textCall('2026-11-30-novb0001'));
      clock = Date.UTC(2026, 11, 1, 0, 1, 0);
      const dec = await LR.month();
      const decAllowed = await settled(textCall('2026-12-01-deca0001'));
      check(
        'a new UTC month starts at zero',
        dec.month === '2026-12' && dec.nano === 0,
        `${dec.month}: ${dec.nano}`,
      );
      check(
        'so a call refused for the month in November is allowed in December',
        novRefused.error?.scope === 'month' && !decAllowed.error,
        `${novRefused.error?.scope ?? 'allowed'} / ${decAllowed.error?.message ?? 'allowed'}`,
      );
      const spanning = await charged(LR, spans);
      check(
        "a meeting's cost includes last month's calls",
        spanning.nano === SETTLED,
        `${spanning.nano} nano`,
      );
      resetLimits();
      config.spend.meetingUsd = 0.003; // 550,000 last month + 2,800,000 now is over
      const spanRefused = await settled(textCall(spans));
      check(
        'and its limit counts both months',
        spanRefused.error instanceof SpendLimitError && spanRefused.error.scope === 'meeting',
        spanRefused.error?.message ?? 'allowed',
      );
    } finally {
      clock = null;
      resetLimits();
    }

    // Reservations that were never confirmed to the caller are taken back.
    const slowWrites = memStorage({ opTimeoutMs: 5_000, writeDelayMs: 60 });
    const abandonedBy = newLedger(slowWrites);
    const abandoned = await settled(
      abandonedBy.reserve({ meetingId: '2026-12-02-aband001', stage: 'minutes', nano: 1_000, perMeetingLimit: true, deadlineMs: 20 }),
    );
    await sleep(100);
    await abandonedBy.flush();
    check(
      'a reservation saved after its caller gave up is released',
      abandoned.error instanceof LedgerUnavailable && docOf(slowWrites, MONTH)?.reservations.length === 0,
      `${abandoned.error?.name ?? 'granted'}, ${docOf(slowWrites, MONTH)?.reservations.length} left`,
    );
    const landed = memStorage();
    const writeLanded = landed.write;
    let failOnce = true;
    landed.write = async (...args) => {
      const version = await writeLanded(...args);
      if (failOnce) {
        failOnce = false;
        throw new Error('connection reset after the write');
      }
      return version;
    };
    const unsure = newLedger(landed);
    const lost = await settled(
      unsure.reserve({ meetingId: '2026-12-02-landed01', stage: 'minutes', nano: 1_000, perMeetingLimit: true, deadlineMs: 1_000 }),
    );
    const flushed = await unsure.flush();
    check(
      'a reservation whose save failed, but landed, is released',
      lost.error instanceof LedgerUnavailable && flushed && docOf(landed, MONTH).reservations.length === 0,
      `${lost.error?.name ?? 'granted'}, ${docOf(landed, MONTH).reservations.length} left`,
    );

    // One read per month at a time.
    const counted = memStorage();
    const gate = deferred();
    let reads = 0;
    const readCounted = counted.read;
    counted.read = async (month) => {
      if (month === MONTH) reads++;
      await gate.promise;
      return readCounted(month);
    };
    const shared = newLedger(counted);
    const loads = Promise.all([
      shared.month(),
      shared.month(),
      shared.meeting('2026-12-02-reads001'),
      shared.remaining('2026-12-02-reads001'),
    ]);
    await sleep(5);
    gate.resolve();
    await loads;
    check('concurrent loads of one month make one storage read', reads === 1, `${reads} reads`);

    // A slow read must not put an older copy over a newer one written meanwhile.
    const raced = memStorage();
    const LR2 = useLedger(raced);
    sdk = okText;
    await textCall('2026-12-02-gener001');
    await LR2.flush();
    const slowGate = deferred();
    const readRaced = raced.read;
    raced.read = async (month) => {
      const snapshot = await readRaced(month);
      if (month === MONTH) await slowGate.promise;
      return snapshot;
    };
    try {
      clock = Date.now() + 11_000; // the cached copy is too old to show
      const slow = LR2.month();
      await sleep(5);
      await textCall('2026-12-02-gener002'); // written while the read is out
      await LR2.flush();
      slowGate.resolve();
      const seen = await slow;
      check(
        'a read that started before a write does not replace what was written',
        seen.nano === 2 * SETTLED,
        `${seen.nano} nano, expected ${2 * SETTLED}`,
      );
    } finally {
      clock = null;
      raced.read = readRaced;
    }
    resetLimits();

    // Fail closed.
    const cases = {
      'cannot be read': (s) => (s.failRead = Object.assign(new Error('forbidden'), { code: 403 })),
      'cannot be written': (s) => (s.failWrite = new Error('service unavailable')),
      'is not JSON': (s) => s.docs.set(MONTH, { text: '{"version":1,"mon', version: 'x' }),
      'has a negative amount': (s) =>
        s.docs.set(MONTH, {
          version: 'x',
          text: JSON.stringify({ version: 1, month: MONTH, meetings: [{ id: 'a', stages: [{ stage: 'live', nano: -5, calls: 1 }] }], reservations: [] }),
        }),
    };
    for (const [what, breakIt] of Object.entries(cases)) {
      const s = memStorage();
      breakIt(s);
      useLedger(s);
      const n6 = requests.length;
      const r = await settled(textCall('2026-12-02-closed01'));
      check(
        `a ledger that ${what} refuses the call`,
        r.error instanceof LedgerUnavailable && requests.length === n6,
        `${r.error?.name ?? 'allowed'}, ${requests.length - n6} call(s)`,
      );
    }
    const slow = memStorage({ opTimeoutMs: 30 });
    slow.hangRead = true;
    useLedger(slow);
    const n7 = requests.length;
    const started = Date.now();
    const timedOut = await settled(textCall('2026-12-02-closed02'));
    check(
      'and so does one that does not answer in time',
      timedOut.error instanceof LedgerUnavailable && requests.length === n7 && Date.now() - started < 2_000,
      `${timedOut.error?.name ?? 'allowed'} after ${Date.now() - started}ms`,
    );
  }

  section('5. Concurrent reservations under conflicts never pass a limit');
  {
    const rng = mulberry32(20261202);
    const live = new Set(['live', 'rollcall', 'digest']);
    const stages = ['live', 'rollcall', 'digest', 'transcribe', 'identify', 'minutes'];
    const meetings = ['2026-12-02-prop0001', '2026-12-02-prop0002', '2026-12-02-prop0003'];
    const nanoOf = (usd) => Math.floor(usd * 1e9 + 1e-6);
    let violations = [];
    let granted = 0;
    let refused = 0;
    let unavailable = 0;
    let other = [];
    let lostSettlements = [];
    let conflicts = 0;
    const ROUNDS = 40;
    for (let round = 0; round < ROUNDS; round++) {
      const limits = {
        meetingUsd: (2_000_000 + Math.floor(rng() * 6_000_000)) / 1e9,
        monthUsd: (5_000_000 + Math.floor(rng() * 10_000_000)) / 1e9,
      };
      const S = memStorage({ conflictRate: 0.2, rng, writeTicks: 2 });
      const writeVersion = S.write;
      S.write = async (...args) => {
        try {
          return await writeVersion(...args);
        } catch (err) {
          if (err instanceof LedgerConflict) conflicts++;
          throw err;
        }
      };
      S.onWrite = (_month, text) => {
        const doc = JSON.parse(text);
        const rows = [
          ...doc.meetings.flatMap((m) => m.stages.map((s) => ({ meeting: m.id, stage: s.stage, nano: s.nano }))),
          ...doc.reservations,
        ];
        const total = rows.reduce((n, r) => n + r.nano, 0);
        if (total > nanoOf(limits.monthUsd)) violations.push(`round ${round}: month ${total} > ${nanoOf(limits.monthUsd)}`);
        for (const m of meetings) {
          const mine = rows.filter((r) => r.meeting === m);
          const sum = mine.reduce((n, r) => n + r.nano, 0);
          const liveSum = mine.filter((r) => live.has(r.stage)).reduce((n, r) => n + r.nano, 0);
          if (sum > nanoOf(limits.meetingUsd)) violations.push(`round ${round}: ${m} ${sum} > ${nanoOf(limits.meetingUsd)}`);
          if (liveSum > Math.floor(nanoOf(limits.meetingUsd) / 2)) violations.push(`round ${round}: ${m} live ${liveSum}`);
        }
      };
      // Two instances sharing one document.
      const instances = [newLedger(S, () => limits), newLedger(S, () => limits)];
      const expected = { settled: 0, outstanding: 0 };
      const jobs = [];
      for (let k = 0; k < 16; k++) {
        const l = instances[Math.floor(rng() * 2)];
        const wait = Math.floor(rng() * 6);
        const request = {
          meetingId: meetings[Math.floor(rng() * meetings.length)],
          stage: stages[Math.floor(rng() * stages.length)],
          nano: 1 + Math.floor(rng() * 3_000_000),
          perMeetingLimit: true,
          deadlineMs: 5_000,
        };
        const fate = rng();
        const fraction = rng();
        jobs.push(
          (async () => {
            for (let t = 0; t < wait; t++) await new Promise((r) => setImmediate(r));
            let hold;
            try {
              hold = await l.reserve(request);
            } catch (err) {
              if (err instanceof SpendLimitError) refused++;
              else if (err instanceof LedgerUnavailable) unavailable++;
              else other.push(String(err));
              return;
            }
            granted++;
            await new Promise((r) => setImmediate(r));
            if (fate < 0.45) {
              l.settle(hold, Math.floor(hold.nano * fraction), false);
              expected.settled++;
            } else if (fate < 0.8) {
              l.release(hold);
            } else {
              expected.outstanding++;
            }
          })(),
        );
      }
      await Promise.all(jobs);
      for (const l of instances) await l.flush();
      const doc = docOf(S, MONTH);
      const calls = doc ? doc.meetings.flatMap((m) => m.stages).reduce((n, s) => n + s.calls, 0) : 0;
      const outstanding = doc ? doc.reservations.length : 0;
      if (calls !== expected.settled || outstanding !== expected.outstanding) {
        lostSettlements.push(
          `round ${round}: ${calls}/${expected.settled} settled, ${outstanding}/${expected.outstanding} outstanding`,
        );
      }
    }
    check(
      `no saved document ever passes the month, meeting or live limit (${ROUNDS} rounds, 2 instances)`,
      violations.length === 0,
      violations.slice(0, 3).join('; ') || `${granted} granted, ${refused} refused, ${conflicts} conflicts`,
    );
    check(
      'the run exercised both outcomes and real conflicts',
      granted > 50 && refused > 50 && conflicts > 50,
      `${granted} granted, ${refused} refused, ${unavailable} unavailable, ${conflicts} conflicts`,
    );
    check('nothing failed in any other way', other.length === 0, other.slice(0, 2).join('; '));
    check(
      'every settlement and release is applied exactly once, conflicts or not',
      lostSettlements.length === 0,
      lostSettlements.slice(0, 3).join('; '),
    );
  }

  /* ------------------------------------------------------------- server --- */

  resetLimits();
  const S = memStorage();
  const L = useLedger(S);
  sdk = pipelineSdk();
  const base = await bootServer();

  section('6. The API reports spending');
  {
    const created = (await api(base, 'POST', '/api/meetings', { title: 'SECRET-TITLE' })).body;
    sdk = okText;
    await textCall(created.id, { label: 'transcribe-inline' });
    sdk = () => ok200('ok', undefined);
    await textCall(created.id, { label: 'draft-minutes' });
    await L.flush();
    const got = (await api(base, 'GET', `/api/meetings/${created.id}`)).body;
    const u = got?.usage;
    check(
      'GET meeting has usage: usd, limit, assumed, calls and stages',
      u &&
        u.calls === 2 &&
        u.limitUsd === 3.9 &&
        u.assumed === true &&
        Math.abs(u.usd - (SETTLED + WORST) / 1e9) < 1e-12 &&
        u.byStage.map((s) => `${s.stage}:${s.calls}`).join() === 'transcribe:1,minutes:1' &&
        u.byStage.every((s) => typeof s.usd === 'number'),
      JSON.stringify(u),
    );
    check('and no retry offer when it has not failed', got?.retry === null, JSON.stringify(got?.retry));

    const month = await api(base, 'GET', '/api/usage');
    const totals = await L.month();
    check(
      'GET /api/usage is { month, usd, limitUsd, day: { date, usd, limitUsd } }',
      month.status === 200 &&
        month.body.month === MONTH &&
        month.body.limitUsd === 13 &&
        Math.abs(month.body.usd - totals.nano / 1e9) < 1e-12 &&
        Object.keys(month.body).sort().join() === 'day,limitUsd,month,usd' &&
        month.body.day?.date === new Date().toISOString().slice(0, 10) &&
        month.body.day.limitUsd === 5 &&
        Math.abs(month.body.day.usd - totals.dayNano / 1e9) < 1e-12 &&
        month.body.day.usd > 0 &&
        Object.keys(month.body.day).sort().join() === 'date,limitUsd,usd',
      JSON.stringify(month.body),
    );

    const deleted = await api(base, 'DELETE', `/api/meetings/${created.id}`);
    const after = await api(base, 'GET', '/api/usage');
    check(
      'deleting a meeting does not give its money back',
      deleted.status === 200 && after.body.usd === month.body.usd && after.body.usd > 0,
      `${month.body.usd} then ${after.body.usd}`,
    );

    const broken = memStorage();
    broken.failRead = new Error('forbidden');
    useLedger(broken);
    const unreadable = await api(base, 'GET', '/api/usage');
    check('GET /api/usage is a 503 when the ledger cannot be read', unreadable.status === 503, `${unreadable.status}`);
    spend.__setLedgerForTests(L);
  }

  section('7. Retry continues from the failed stage with the saved work');
  {
    sdk = pipelineSdk();
    const D = '2026-12-02-retryd01';
    seedMeeting(
      D,
      { status: 'failed', failedStage: 'drafting', error: 'model says no', autoResumes: 1 },
      { 'transcript.json': TRANSCRIPT, 'speakers.json': SPEAKERS, 'audio.pcm': ONE_SECOND },
    );
    const offer = (await api(base, 'GET', `/api/meetings/${D}`)).body?.retry;
    check(
      'a failed meeting offers a retry from where it failed, with a ceiling',
      offer?.from === 'drafting' && offer.maxUsd > 0 && offer.maxUsd <= 3.9,
      JSON.stringify(offer),
    );
    const n = requests.length;
    const r = await api(base, 'POST', `/api/meetings/${D}/retry`);
    check(
      'retry answers with the meeting, restarted and its resume count reset',
      r.status === 200 &&
        r.body.id === D &&
        r.body.status === 'drafting' &&
        r.body.autoResumes === 0 &&
        r.body.failedStage === undefined &&
        r.body.error === undefined,
      `${r.status} ${JSON.stringify(r.body)}`,
    );
    await until(() => metaOf(D).status !== 'drafting');
    const made = requests.slice(n);
    check(
      'only the minutes are made again',
      made.map(stageOfRequest).join() === 'minutes' && metaOf(D).status === 'complete',
      `${made.map(stageOfRequest).join() || 'no calls'} -> ${metaOf(D).status}`,
    );
    check(
      "and they use the saved transcript with the person's corrected names",
      (made[0]?.contents[0].parts[0].text ?? '').includes('Cheryl Lau: ZEBRA-BRAVO'),
      'the transcript line reads "Cheryl Lau: ZEBRA-BRAVO ..."',
    );
    const spent = (await charged(L, D)).nano / 1e9;
    check('what it cost is within the offer', spent <= offer.maxUsd, `$${spent} of at most $${offer.maxUsd}`);
    const afterRetry = await settled(store.appendPcm(D, ONE_SECOND));
    check(
      'retry closes the recording: no audio can be added to what it transcribes',
      afterRetry.error !== undefined && fs.statSync(path.join(meetingDir(D), 'audio.pcm')).size === 32_000,
      afterRetry.error?.name ?? 'written',
    );

    const I = '2026-12-02-retryi01';
    seedMeeting(
      I,
      { status: 'failed', failedStage: 'identifying', error: 'x' },
      { 'transcript.json': TRANSCRIPT, 'audio.pcm': ONE_SECOND },
    );
    const ni = requests.length;
    const ri = await api(base, 'POST', `/api/meetings/${I}/retry`);
    await until(() => !['identifying', 'drafting'].includes(metaOf(I).status));
    check(
      'a failure while identifying reuses the saved transcript',
      ri.status === 200 &&
        ri.body.status === 'identifying' &&
        requests.slice(ni).map(stageOfRequest).join() === 'identify,minutes' &&
        metaOf(I).status === 'complete',
      `${ri.status}: ${requests.slice(ni).map(stageOfRequest).join()} -> ${metaOf(I).status}`,
    );

    // Double tap.
    const T = '2026-12-02-retryt01';
    seedMeeting(T, { status: 'failed', failedStage: 'drafting' }, { 'transcript.json': TRANSCRIPT, 'speakers.json': SPEAKERS });
    const hang = deferred();
    sdk = () => hang.promise;
    const taps = await Promise.all([
      api(base, 'POST', `/api/meetings/${T}/retry`),
      api(base, 'POST', `/api/meetings/${T}/retry`),
    ]);
    const tapStatuses = taps.map((t) => t.status).sort().join();
    const again = await api(base, 'POST', `/api/meetings/${T}/retry`);
    check(
      'a double tap starts one run: the second is a 409',
      tapStatuses === '200,409' && again.status === 409,
      `${tapStatuses}, then ${again.status}`,
    );
    hang.resolve(pipelineSdk()(requests.at(-1)));
    await until(() => metaOf(T).status === 'complete');

    // No recording left.
    const A = '2026-12-02-retrya01';
    seedMeeting(A, { status: 'failed', failedStage: 'transcribing' });
    const A2 = '2026-12-02-retrya02';
    seedMeeting(A2, { status: 'failed', failedStage: 'drafting' }); // nothing saved to draft from
    const nA = requests.length;
    const noAudio = await api(base, 'POST', `/api/meetings/${A}/retry`);
    const noWork = await api(base, 'POST', `/api/meetings/${A2}/retry`);
    const offerA = (await api(base, 'GET', `/api/meetings/${A}`)).body?.retry;
    check(
      'retry is a 409 when it must transcribe and the recording is gone',
      noAudio.status === 409 && /no longer available/.test(noAudio.body?.error) && noWork.status === 409,
      `${noAudio.status} ${noAudio.body?.error}; nothing saved: ${noWork.status}`,
    );
    check(
      'and nothing is offered or run',
      offerA === null && metaOf(A).status === 'failed' && requests.length === nA,
      JSON.stringify(offerA),
    );
    const C = '2026-12-02-retryc01';
    seedMeeting(C, { status: 'complete' }, { 'transcript.json': TRANSCRIPT, 'speakers.json': SPEAKERS });
    const notFailed = await api(base, 'POST', `/api/meetings/${C}/retry`);
    check('retry is a 409 unless the meeting failed', notFailed.status === 409, `${notFailed.status}`);

    // A redraft that fails keeps the minutes it had.
    const K = '2026-12-02-redraft1';
    const oldMinutes = { minutes: MINUTES, markdown: '# OLD MINUTES' };
    seedMeeting(K, { status: 'complete' }, { 'transcript.json': TRANSCRIPT, 'speakers.json': SPEAKERS });
    sdk = pipelineSdk();
    await api(base, 'POST', `/api/meetings/${C}/minutes/regenerate`);
    await until(() => metaOf(C).status === 'complete');
    // Give K minutes the way the server writes them.
    fs.copyFileSync(path.join(meetingDir(C), 'minutes.json'), path.join(meetingDir(K), 'minutes.json'));
    fs.writeFileSync(path.join(meetingDir(K), 'minutes.md'), oldMinutes.markdown);
    sdk = () => {
      throw new ApiError({ status: 400, message: 'the model refused' });
    };
    const redraft = await api(base, 'POST', `/api/meetings/${K}/minutes/regenerate`);
    await until(() => metaOf(K).status !== 'drafting');
    const kept = (await api(base, 'GET', `/api/meetings/${K}`)).body;
    check(
      'a failed redraft goes back to complete with the reason, keeping the old minutes',
      redraft.status === 200 &&
        kept.meta.status === 'complete' &&
        /the model refused/.test(kept.meta.error) &&
        kept.meta.failedStage === 'drafting' &&
        kept.meta.failedReason === 'error' &&
        kept.markdown === '# OLD MINUTES',
      `${kept.meta.status}: ${kept.meta.error}`,
    );
    const N = '2026-12-02-redraft2';
    seedMeeting(N, { status: 'awaiting_speakers' }, { 'transcript.json': TRANSCRIPT, 'speakers.json': SPEAKERS });
    await api(base, 'POST', `/api/meetings/${N}/minutes/regenerate`);
    await until(() => metaOf(N).status !== 'drafting');
    check(
      'without earlier minutes it is failed, at the drafting stage',
      metaOf(N).status === 'failed' && metaOf(N).failedStage === 'drafting' && metaOf(N).failedReason === 'error',
      `${metaOf(N).status} / ${metaOf(N).failedStage} / ${metaOf(N).failedReason}`,
    );

    // A limit reached mid-pipeline is the reason the meeting shows.
    const Q = '2026-12-02-retryq01';
    seedMeeting(Q, { status: 'failed', failedStage: 'drafting' }, { 'transcript.json': TRANSCRIPT, 'speakers.json': SPEAKERS });
    config.spend.meetingUsd = 0;
    const nQ = requests.length;
    sdk = pipelineSdk();
    await api(base, 'POST', `/api/meetings/${Q}/retry`);
    await until(() => metaOf(Q).status !== 'drafting');
    resetLimits();
    check(
      'a refused stage fails the meeting with the limit message, nothing sent',
      metaOf(Q).status === 'failed' &&
        /SPEND_LIMIT_MEETING_USD/.test(metaOf(Q).error) &&
        metaOf(Q).failedStage === 'drafting' &&
        metaOf(Q).failedReason === 'spend_limit' &&
        requests.length === nQ,
      `${metaOf(Q).failedReason}: ${metaOf(Q).error}`,
    );

    // The ceiling holds against the worst a retry can do: three attempts that
    // die without an answer (each charged in full) and a fourth that uses
    // every token it was allowed.
    const worstSdk = (req, i) => {
      if (i < 3) throw new Error('deadline exceeded');
      const r = pipelineSdk()(req);
      return { ...r, usageMetadata: usage(requestBytes(req), req.config.maxOutputTokens) };
    };
    // About $1 each, so on a ledger of their own and out of reach of the daily
    // and monthly limits, which would otherwise cap both the offer and the run.
    const bound = async (id, meta, files = {}) => {
      Object.assign(config.spend, { dayUsd: 100, monthUsd: 100 });
      const own = useLedger(memStorage());
      try {
        seedMeeting(id, { status: 'failed', failedStage: 'drafting', ...meta }, { 'transcript.json': TRANSCRIPT, 'speakers.json': SPEAKERS, 'audio.pcm': ONE_SECOND, ...files });
        const maxUsd = (await api(base, 'GET', `/api/meetings/${id}`)).body.retry.maxUsd;
        const first = requests.length;
        sdk = (req) => worstSdk(req, requests.length - 1 - first);
        await api(base, 'POST', `/api/meetings/${id}/retry`);
        await until(() => metaOf(id).status !== 'drafting');
        const used = (await charged(own, id)).nano / 1e9;
        return { maxUsd, used, attempts: requests.length - first, status: metaOf(id).status };
      } finally {
        resetLimits();
        spend.__setLedgerForTests(L);
      }
    };
    const typical = await bound('2026-12-02-bound001', {});
    check(
      'maxUsd is an upper bound: every attempt at its worst stays within it',
      typical.attempts === MAX_ATTEMPTS && typical.used <= typical.maxUsd && typical.status === 'complete',
      `$${typical.used.toFixed(4)} of at most $${typical.maxUsd.toFixed(4)} in ${typical.attempts} attempts`,
    );
    // Everything a person typed into the meeting goes into the prompt too.
    const agenda = Array.from({ length: 20 }, (_, i) => `Item ${i + 1}: ${'report and discussion '.repeat(70)}`);
    const longAgenda = await bound('2026-12-02-bound003', { agenda });
    check(
      'maxUsd is an upper bound for a meeting with a long agenda',
      longAgenda.used <= longAgenda.maxUsd,
      `$${longAgenda.used.toFixed(4)} of at most $${longAgenda.maxUsd.toFixed(4)}, agenda ${agenda.join('').length} chars`,
    );
    const people = Array.from({ length: 60 }, (_, i) => `${'Attendee with a long name '.repeat(8)}${i}`.slice(0, 200));
    const crowd = await bound('2026-12-02-bound004', { expectedAttendees: people, apologies: people });
    check(
      'and with the longest attendee and apology lists the form allows',
      crowd.used <= crowd.maxUsd && crowd.status === 'complete',
      `$${crowd.used.toFixed(4)} of at most $${crowd.maxUsd.toFixed(4)}`,
    );
    // Chinese is three bytes a character, and names go into every line.
    const zhLine = '我哋今日討論財務報告，預算遲咗交，要搵人跟進。';
    const zhTranscript = Array.from({ length: 80 }, (_, i) => ({
      start: i * 5,
      end: i * 5 + 4,
      speaker: `Speaker ${(i % 3) + 1}`,
      text: zhLine.repeat(5),
    }));
    const zhSpeakers = [1, 2, 3].map((k) => ({
      speakerId: `Speaker ${k}`,
      name: `${'區'.repeat(199)}${k}`,
      role: '董事'.repeat(100),
      confidence: 'high',
      evidence: null,
      evidenceTime: null,
      segmentCount: 27,
    }));
    const zhAgenda = Array.from({ length: 50 }, (_, i) => `${i + 1}. ${'財務報告及討論'.repeat(43)}`.slice(0, 300));
    const chinese = await bound(
      '2026-12-02-bound005',
      { title: '董事會'.repeat(66), agenda: zhAgenda, expectedAttendees: zhSpeakers.map((sp) => sp.name) },
      { 'transcript.json': zhTranscript, 'speakers.json': zhSpeakers },
    );
    check(
      'and with Chinese text and 200-character speaker names, drafting all that is left',
      chinese.used <= chinese.maxUsd && chinese.status === 'complete',
      `$${chinese.used.toFixed(4)} of at most $${chinese.maxUsd.toFixed(4)}`,
    );

    config.spend.meetingUsd = 0.4;
    const tight = '2026-12-02-bound002';
    seedMeeting(tight, { status: 'failed', failedStage: 'drafting' }, { 'transcript.json': TRANSCRIPT, 'speakers.json': SPEAKERS });
    const tightOffer = (await api(base, 'GET', `/api/meetings/${tight}`)).body.retry;
    resetLimits();
    check(
      'and never more than the meeting limit leaves',
      tightOffer && tightOffer.maxUsd <= 0.4 && tightOffer.maxUsd < typical.maxUsd && tightOffer.blockedBy === null,
      JSON.stringify(tightOffer),
    );

    // Which limit caps the ceiling, and which stops the run starting at all.
    const P = '2026-12-02-price001';
    seedMeeting(P, { status: 'failed', failedStage: 'drafting' }, { 'transcript.json': TRANSCRIPT, 'speakers.json': SPEAKERS });
    const offerP = async () => (await api(base, 'GET', `/api/meetings/${P}`)).body.retry;
    const under = async (limits) => {
      Object.assign(config.spend, limits);
      try {
        return await offerP();
      } finally {
        resetLimits();
      }
    };
    const roomy = await offerP();
    check(
      'with room for the first call, nothing blocks the run',
      roomy?.blockedBy === null && roomy.maxUsd > 0.3,
      JSON.stringify(roomy),
    );
    const totals = await L.month();
    const dayShort = { dayUsd: totals.dayNano / 1e9 + 0.1 };
    const monthShort = { monthUsd: totals.nano / 1e9 + 0.1 };
    const meetingShort = { meetingUsd: 0.1 }; // nothing spent on this meeting yet
    const dayOnly = await under(dayShort);
    check(
      "today's limit blocks the start but leaves the ceiling as it was",
      dayOnly?.blockedBy === 'day' && dayOnly.maxUsd === roomy.maxUsd,
      JSON.stringify(dayOnly),
    );
    const monthOnly = await under(monthShort);
    check(
      'the monthly limit blocks it and caps the ceiling',
      monthOnly?.blockedBy === 'month' && Math.abs(monthOnly.maxUsd - 0.1) < 1e-6,
      JSON.stringify(monthOnly),
    );
    const meetingOnly = await under(meetingShort);
    check(
      'and so does the meeting limit',
      meetingOnly?.blockedBy === 'meeting' && Math.abs(meetingOnly.maxUsd - 0.1) < 1e-6,
      JSON.stringify(meetingOnly),
    );
    const allShort = await under({ ...dayShort, ...monthShort, ...meetingShort });
    const dayAndMeeting = await under({ ...dayShort, ...meetingShort });
    check(
      'the month is named first, then the day, then the meeting',
      allShort?.blockedBy === 'month' && dayAndMeeting?.blockedBy === 'day',
      `${allShort?.blockedBy}, ${dayAndMeeting?.blockedBy}`,
    );

    // Redrafting finished minutes from the saved transcript and names.
    const redraftOf = async (id) => (await api(base, 'GET', `/api/meetings/${id}`)).body.redraft;
    const RD = '2026-12-02-redraf01';
    seedMeeting(RD, { status: 'complete' }, {
      'transcript.json': TRANSCRIPT,
      'speakers.json': SPEAKERS,
      'minutes.json': MINUTES,
      'minutes.md': '# OLD MINUTES',
    });
    const RDnone = '2026-12-02-redraf02';
    seedMeeting(RDnone, { status: 'complete' }, { 'speakers.json': SPEAKERS, 'minutes.json': MINUTES, 'minutes.md': '# m' });
    const RDbad = '2026-12-02-redraf03';
    seedMeeting(RDbad, { status: 'complete' }, { 'transcript.json': '{"broken', 'speakers.json': SPEAKERS, 'minutes.json': MINUTES, 'minutes.md': '# m' });
    const offered = await redraftOf(RD);
    check(
      'a finished meeting with a readable transcript offers a redraft',
      offered && typeof offered.maxUsd === 'number' && offered.blockedBy === null && Object.keys(offered).sort().join() === 'blockedBy,maxUsd',
      JSON.stringify(offered),
    );
    check(
      'priced exactly as Try again from drafting is',
      offered?.maxUsd === roomy.maxUsd,
      `${offered?.maxUsd} and ${roomy.maxUsd}`,
    );
    const notOffered = [await redraftOf(P), await redraftOf(RDnone), await redraftOf(RDbad)];
    check(
      'none when the meeting is not complete, or its transcript is missing or unreadable',
      notOffered.every((o) => o === null),
      JSON.stringify(notOffered),
    );
    sdk = pipelineSdk();
    const nRD = requests.length;
    await api(base, 'POST', `/api/meetings/${RD}/minutes/regenerate`);
    await until(() => metaOf(RD).status === 'complete' && requests.length > nRD);
    const redraftPrompt = requests[nRD]?.contents[0].parts[0].text ?? '';
    check(
      'the redraft keeps the corrected names',
      requests.slice(nRD).map(stageOfRequest).join() === 'minutes' && redraftPrompt.includes('Cheryl Lau: ZEBRA-BRAVO'),
      requests.slice(nRD).map(stageOfRequest).join(),
    );
    // A redraft stopped by a limit keeps the old minutes; the server says why,
    // and the page leaves the button out on that reason.
    const RL = '2026-12-02-redraf04';
    seedMeeting(RL, { status: 'complete' }, { 'transcript.json': TRANSCRIPT, 'speakers.json': SPEAKERS, 'minutes.json': MINUTES, 'minutes.md': '# OLD' });
    config.spend.meetingUsd = 0;
    await api(base, 'POST', `/api/meetings/${RL}/minutes/regenerate`);
    await until(() => metaOf(RL).status !== 'drafting');
    resetLimits();
    const afterLimit = (await api(base, 'GET', `/api/meetings/${RL}`)).body;
    check(
      'a redraft refused by a limit is complete, with the old minutes and the reason',
      afterLimit.meta.status === 'complete' &&
        afterLimit.meta.failedStage === 'drafting' &&
        afterLimit.meta.failedReason === 'spend_limit' &&
        afterLimit.markdown === '# OLD',
      `${afterLimit.meta.status}/${afterLimit.meta.failedReason}`,
    );

    // Drafting from saved work it cannot read: stop, spend nothing, say why.
    const DT = '2026-12-02-draftt01';
    const DS = '2026-12-02-drafts01';
    const DK = '2026-12-02-draftk01';
    seedMeeting(DT, { status: 'awaiting_speakers' }, { 'transcript.json': '{"broken', 'speakers.json': SPEAKERS });
    seedMeeting(DS, { status: 'awaiting_speakers' }, { 'transcript.json': TRANSCRIPT, 'speakers.json': '[{"broken' });
    seedMeeting(DK, { status: 'complete' }, { 'transcript.json': TRANSCRIPT, 'speakers.json': '[{"broken', 'minutes.json': MINUTES, 'minutes.md': '# KEPT' });
    const nD = requests.length;
    for (const id of [DT, DS, DK]) {
      await api(base, 'POST', `/api/meetings/${id}/minutes/regenerate`);
      await until(() => metaOf(id).status !== 'drafting');
    }
    check(
      'an unreadable transcript stops drafting: failed at drafting, nothing sent, and it says so',
      metaOf(DT).status === 'failed' && metaOf(DT).failedStage === 'drafting' && /saved transcript could not be read/.test(metaOf(DT).error),
      `${metaOf(DT).status}/${metaOf(DT).failedStage}: ${metaOf(DT).error}`,
    );
    check(
      'so do unreadable speaker names',
      metaOf(DS).status === 'failed' && metaOf(DS).failedStage === 'drafting' && /speaker names could not be read/.test(metaOf(DS).error),
      `${metaOf(DS).status}/${metaOf(DS).failedStage}: ${metaOf(DS).error}`,
    );
    const keptDK = (await api(base, 'GET', `/api/meetings/${DK}`)).body;
    check(
      'with earlier minutes, the meeting stays complete with that error',
      keptDK.meta.status === 'complete' && /speaker names could not be read/.test(keptDK.meta.error) && keptDK.markdown === '# KEPT',
      `${keptDK.meta.status}: ${keptDK.meta.error}`,
    );
    check('none of the three reached the model', requests.length === nD, `${requests.length - nD} call(s)`);

    // A transcript on disk that cannot be read is not the same as none.
    const U = '2026-12-02-corrupt1';
    seedMeeting(U, { status: 'failed', failedStage: 'identifying' }, { 'transcript.json': '{"segments": [', 'audio.pcm': ONE_SECOND });
    sdk = pipelineSdk();
    const nU = requests.length;
    const retryU = await api(base, 'POST', `/api/meetings/${U}/retry`);
    await until(() => !['transcribing', 'identifying', 'drafting'].includes(metaOf(U).status));
    const paidU = requests.slice(nU).map(stageOfRequest);
    const offerU = (await api(base, 'GET', `/api/meetings/${U}`)).body.retry;
    check(
      'retry does not pay for a new transcript when the saved one cannot be read: a 409 that says so',
      retryU.status === 409 && /could not be read/.test(retryU.body?.error) && paidU.length === 0 && offerU === null && metaOf(U).status === 'failed',
      `${retryU.status} ${retryU.body?.error}: ${paidU.join(', ') || 'no calls'}`,
    );
  }

  section('8. Automatic resume happens at most once (no bucket)');
  {
    // Polling a stalled meeting.
    const P = '2026-12-02-resume01';
    seedMeeting(P, { status: 'transcribing' }, { 'audio.pcm': ONE_SECOND });
    const hang = deferred();
    let countAtCall = 'not called';
    sdk = () => {
      countAtCall = metaOf(P).autoResumes;
      return hang.promise;
    };
    const n = requests.length;
    await Promise.all(Array.from({ length: 5 }, () => api(base, 'GET', `/api/meetings/${P}`)));
    await until(() => requests.length > n);
    await Promise.all(Array.from({ length: 3 }, () => api(base, 'GET', `/api/meetings/${P}`)));
    await sleep(50);
    check(
      'eight polls of a stalled meeting resume it once',
      requests.length === n + 1,
      `${requests.length - n} model call(s)`,
    );
    check('the resume was counted before the model was called', countAtCall === 1, String(countAtCall));
    hang.reject(new ApiError({ status: 400, message: 'interrupted run failed' }));
    await until(() => metaOf(P).status === 'failed');
    await Promise.all(Array.from({ length: 3 }, () => api(base, 'GET', `/api/meetings/${P}`)));
    await sleep(50);
    check(
      'once it has failed, polling does not run it again',
      requests.length === n + 1 && metaOf(P).failedStage === 'transcribing',
      `${requests.length - n} call(s), ${metaOf(P).status}/${metaOf(P).failedStage}`,
    );

    // Already resumed once, and interrupted again.
    const Q = '2026-12-02-resume02';
    seedMeeting(
      Q,
      { status: 'drafting', autoResumes: 1 },
      { 'transcript.json': TRANSCRIPT, 'speakers.json': SPEAKERS },
    );
    sdk = pipelineSdk();
    const nq = requests.length;
    await Promise.all(Array.from({ length: 3 }, () => api(base, 'GET', `/api/meetings/${Q}`)));
    await until(() => metaOf(Q).status === 'failed');
    check(
      'a second interruption is not resumed: failed at the stage it was in',
      requests.length === nq &&
        metaOf(Q).status === 'failed' &&
        metaOf(Q).failedStage === 'drafting' &&
        metaOf(Q).failedReason === 'interrupted' &&
        /interrupted more than once/.test(metaOf(Q).error),
      `${requests.length - nq} call(s), ${metaOf(Q).status}/${metaOf(Q).failedReason}: ${metaOf(Q).error}`,
    );
    const retried = await api(base, 'POST', `/api/meetings/${Q}/retry`);
    check(
      'a run the person starts resets the count',
      retried.status === 200 && retried.body.autoResumes === 0 && retried.body.failedReason === undefined,
      `${retried.status} autoResumes=${retried.body?.autoResumes}`,
    );
    await until(() => metaOf(Q).status === 'complete');
    for (const [route, status, files] of [
      ['minutes/regenerate', 'complete', {}],
      ['retranscribe', 'failed', { 'audio.pcm': ONE_SECOND }],
      ['speakers', 'awaiting_speakers', {}],
    ]) {
      const id = `2026-12-02-reset${route.slice(0, 3)}`;
      seedMeeting(id, { status, autoResumes: 1 }, { 'transcript.json': TRANSCRIPT, 'speakers.json': SPEAKERS, ...files });
      const r = await api(base, route === 'speakers' ? 'PUT' : 'POST', `/api/meetings/${id}/${route}`, route === 'speakers' ? { speakers: [{ speakerId: 'Speaker 2', name: 'Cheryl Lau' }] } : undefined);
      await until(() => !['drafting', 'transcribing', 'identifying'].includes(metaOf(id).status));
      check(`${route} resets it too`, r.status === 200 && metaOf(id).autoResumes === 0, `${r.status} autoResumes=${metaOf(id).autoResumes}`);
      if (route === 'retranscribe') {
        const added = await settled(store.appendPcm(id, ONE_SECOND));
        check('retranscribe closes the recording', added.error !== undefined, added.error?.name ?? 'written');
      }
    }
    const stop = '2026-12-02-resetstp';
    seedMeeting(stop, { status: 'recording', autoResumes: 1 }, { 'audio.pcm': ONE_SECOND });
    const rs = await api(base, 'POST', `/api/meetings/${stop}/stop`);
    await until(() => !['drafting', 'transcribing', 'identifying'].includes(metaOf(stop).status));
    check('stop resets it too', rs.status === 200 && metaOf(stop).autoResumes === 0, `${rs.status} autoResumes=${metaOf(stop).autoResumes}`);

    // A saved transcript that cannot be read is not "none saved".
    const X = '2026-12-02-unread01';
    seedMeeting(X, { status: 'identifying' }, { 'audio.pcm': ONE_SECOND });
    fs.mkdirSync(path.join(meetingDir(X), 'transcript.json')); // EISDIR on read
    sdk = pipelineSdk();
    const nx = requests.length;
    await api(base, 'GET', `/api/meetings/${X}`);
    await until(() => metaOf(X).status !== 'identifying');
    check(
      'resuming at identifying with an unreadable transcript fails there, without transcribing',
      requests.length === nx && metaOf(X).status === 'failed' && metaOf(X).failedStage === 'identifying',
      `${requests.slice(nx).map(stageOfRequest).join() || 'no calls'}, ${metaOf(X).status}/${metaOf(X).failedStage}`,
    );
  }

  section('9a. Meeting fields are capped, and so is the work at once');
  {
    const create = (body) => api(base, 'POST', '/api/meetings', body);
    const long = 'x'.repeat(201);
    const fields = ['title', 'body', 'location', 'date', 'chair', 'secretary'];
    const fieldResults = [];
    for (const f of fields) {
      const over = await create({ title: 'ok', [f]: long });
      const at = await create({ title: 'ok', [f]: 'x'.repeat(200) });
      fieldResults.push(`${f}:${over.status}/${at.status}`);
      if (over.status !== 400 || typeof over.body?.error !== 'string' || at.status !== 201) {
        fieldResults.push('!');
      }
    }
    check(
      'each text field over 200 characters is a 400 with a JSON error; 200 is accepted',
      !fieldResults.includes('!'),
      fieldResults.join(' '),
    );
    const list = (n, len = 10) => Array.from({ length: n }, (_, i) => `${i}`.padEnd(len, 'y'));
    const listCases = [
      ['agenda', 51, 50],
      ['expectedAttendees', 61, 60],
      ['apologies', 61, 60],
    ];
    const listResults = [];
    for (const [f, over, max] of listCases) {
      const tooMany = await create({ title: 'ok', [f]: list(over) });
      const atMax = await create({ title: 'ok', [f]: list(max) });
      const tooLong = await create({ title: 'ok', [f]: list(1, 301) });
      const atLong = await create({ title: 'ok', [f]: list(1, 300) });
      listResults.push(`${f}:${tooMany.status}/${atMax.status}/${tooLong.status}/${atLong.status}`);
      if (tooMany.status !== 400 || atMax.status !== 201 || tooLong.status !== 400 || atLong.status !== 201) listResults.push('!');
    }
    check(
      'lists are capped by entries (50 agenda items, 60 people) and entries at 300 characters',
      !listResults.includes('!'),
      listResults.join(' '),
    );
    const huge = await create({ title: 'ok', notes: 'z'.repeat(70 * 1024) });
    check(
      'a body over 64 kB is a 413 with a JSON error',
      huge.status === 413 && typeof huge.body?.error === 'string',
      `${huge.status} ${JSON.stringify(huge.body)}`,
    );
    const garbled = await fetch(`${base}/api/meetings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"title": ',
    });
    const garbledBody = await garbled.json().catch(() => null);
    check('a body that is not JSON is a 400 with a JSON error', garbled.status === 400 && typeof garbledBody?.error === 'string', `${garbled.status}`);

    const named = '2026-12-02-names001';
    seedMeeting(named, { status: 'awaiting_speakers' }, { 'transcript.json': TRANSCRIPT, 'speakers.json': SPEAKERS });
    const nn = requests.length;
    const tooLongName = await api(base, 'PUT', `/api/meetings/${named}/speakers`, {
      speakers: [{ speakerId: 'Speaker 2', name: 'n'.repeat(201) }],
    });
    const tooLongRole = await api(base, 'PUT', `/api/meetings/${named}/speakers`, {
      speakers: [{ speakerId: 'Speaker 2', name: 'Cheryl Lau', role: 'r'.repeat(201) }],
    });
    check(
      'a 201-character speaker name or role is refused, and nothing changes',
      tooLongName.status === 400 &&
        tooLongRole.status === 400 &&
        metaOf(named).status === 'awaiting_speakers' &&
        JSON.parse(fs.readFileSync(path.join(meetingDir(named), 'speakers.json'), 'utf8'))[1].name === 'Cheryl Lau' &&
        requests.length === nn,
      `${tooLongName.status}/${tooLongRole.status}, ${metaOf(named).status}`,
    );

    // Two runs at once in this process.
    const hang = deferred();
    sdk = () => hang.promise;
    const busy = ['2026-12-02-busy0001', '2026-12-02-busy0002', '2026-12-02-busy0003'];
    for (const id of busy) seedMeeting(id, { status: 'complete' }, { 'transcript.json': TRANSCRIPT, 'speakers.json': SPEAKERS });
    const nb = requests.length;
    const first = await api(base, 'POST', `/api/meetings/${busy[0]}/minutes/regenerate`);
    const second = await api(base, 'POST', `/api/meetings/${busy[1]}/minutes/regenerate`);
    await until(() => requests.length === nb + 2);
    const third = await api(base, 'POST', `/api/meetings/${busy[2]}/minutes/regenerate`);
    check(
      'a third run a person starts is a 409 while two are going, and nothing changes',
      first.status === 200 &&
        second.status === 200 &&
        third.status === 409 &&
        /already being processed on this server/.test(third.body?.error) &&
        metaOf(busy[2]).status === 'complete',
      `${first.status}, ${second.status}, ${third.status}: ${third.body?.error}`,
    );
    const ending = '2026-12-02-busystop';
    seedMeeting(ending, { status: 'recording' }, { 'audio.pcm': ONE_SECOND });
    const stopped = await api(base, 'POST', `/api/meetings/${ending}/stop`);
    const stalledQ = '2026-12-02-busyres1';
    seedMeeting(stalledQ, { status: 'drafting' }, { 'transcript.json': TRANSCRIPT, 'speakers.json': SPEAKERS });
    await api(base, 'GET', `/api/meetings/${stalledQ}`);
    await sleep(100);
    check(
      'ending a recording is never refused for being busy',
      stopped.status === 200 && stopped.body?.status === 'transcribing',
      `${stopped.status} ${stopped.body?.status ?? stopped.body?.error}`,
    );
    check(
      'but its transcription, and a resume, wait for a free slot',
      requests.length === nb + 2 && metaOf(stalledQ).status === 'drafting' && !metaOf(stalledQ).autoResumes,
      `${requests.length - nb} model call(s)`,
    );
    const answers = pipelineSdk();
    hang.resolve(answers(requests[nb]));
    sdk = answers;
    await until(() => metaOf(ending).status === 'complete' && metaOf(stalledQ).status === 'complete');
    const after = requests.slice(nb + 2).map(stageOfRequest);
    check(
      'once the two finish, the queued transcription and the resume run',
      metaOf(ending).status === 'complete' &&
        metaOf(stalledQ).status === 'complete' &&
        metaOf(stalledQ).autoResumes === 1 &&
        after.filter((st) => st === 'transcribe').length === 1,
      `${metaOf(ending).status}, ${metaOf(stalledQ).status}: ${after.join()}`,
    );
  }

  section('9. Recording does not depend on the ledger; limits are reported once');
  {
    const acks = (events) => events.filter((e) => e.type === 'chunk_ack').length;
    /**
     * A second at a time, each acknowledged before the next, as a client sends
     * them. Sent in one burst, the server folds them all into one live chunk.
     */
    const sendSeconds = async ({ ws, events }, seconds, waitMs = 2_000) => {
      const start = acks(events);
      for (let i = 1; i <= seconds; i++) {
        ws.send(ONE_SECOND);
        const end = Date.now() + waitMs;
        while (acks(events) < start + i && Date.now() < end) await sleep(1);
      }
    };
    /** Opened, with its events and how it closed, without waiting for "ready". */
    const open = async (id) => {
      const ws = new WebSocket(`ws://127.0.0.1:${config.port}/ws?meeting=${id}`);
      const events = [];
      const closed = Promise.race([
        new Promise((resolve) => ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() }))),
        sleep(3_000).then(() => {
          ws.terminate();
          return { code: 'still open after 3s', reason: '' };
        }),
      ]);
      ws.on('message', (d) => events.push(JSON.parse(d.toString())));
      ws.on('error', () => {});
      await new Promise((resolve) => {
        ws.on('open', resolve);
        ws.on('close', resolve);
      });
      return { ws, events, closed };
    };
    const connect = async (id) => {
      const conn = await open(id);
      await until(() => conn.events.some((e) => e.type === 'ready'));
      return conn;
    };
    const pcmBytes = (id) => {
      try {
        return fs.statSync(path.join(meetingDir(id), 'audio.pcm')).size;
      } catch {
        return 0;
      }
    };

    // Only ids in the server's own format are meetings.
    seedMeeting('preflight', { status: 'setup' });
    const refusedIds = [];
    for (const id of ['preflight', 'abc', '..%2F..%2Fetc', '2026-12-02-ABCDEFGH', '']) {
      const c = await open(id);
      if (c.ws.readyState === c.ws.OPEN) c.ws.send(ONE_SECOND);
      const how = await c.closed;
      refusedIds.push(`${id || '(none)'}:${how.code}/${how.reason}`);
    }
    check(
      "bad ids and 'preflight' are closed with 1008 before anything is written",
      refusedIds.every((r) => r.endsWith(':1008/meeting id required')) && !fs.existsSync(path.join(meetingDir('preflight'), 'audio.pcm')),
      refusedIds.join(' '),
    );
    fs.rmSync(meetingDir('preflight'), { recursive: true, force: true });

    // Frames that arrive before the meeting is confirmed. Its meta.json is a
    // pipe here, so the server's read of it waits until the test writes it.
    const fifoMeeting = (id) => {
      fs.mkdirSync(meetingDir(id), { recursive: true });
      const fifo = path.join(meetingDir(id), 'meta.json');
      execFileSync('mkfifo', [fifo]);
      return (text) => {
        fs.writeFileSync(fifo, text);
        const real = `${fifo}.real`;
        fs.writeFileSync(real, text);
        fs.renameSync(real, fifo);
      };
    };
    const E = '2026-12-02-early001';
    const release = fifoMeeting(E);
    const early = await open(E);
    const frames = Array.from({ length: 5 }, (_, i) => Buffer.alloc(32_000, i + 1));
    for (const f of frames) early.ws.send(f);
    await sleep(100);
    const heldBack = !early.events.some((e) => e.type === 'ready') && !fs.existsSync(path.join(meetingDir(E), 'audio.pcm'));
    release(JSON.stringify({ id: E, status: 'recording', title: 'early', createdAt: new Date().toISOString(), expectedAttendees: [], apologies: [], agenda: [], pauses: [] }));
    await until(() => acks(early.events) === 5);
    const written = fs.existsSync(path.join(meetingDir(E), 'audio.pcm')) ? fs.readFileSync(path.join(meetingDir(E), 'audio.pcm')) : Buffer.alloc(0);
    check(
      'frames sent before "ready" are held, then all written in order',
      heldBack && written.equals(Buffer.concat(frames)),
      `held ${heldBack}, ${written.length} bytes written`,
    );
    early.ws.close();

    const U2 = '2026-12-02-nobody01';
    const refuse = fifoMeeting(U2);
    const unknown = await open(U2);
    for (const f of frames) unknown.ws.send(f);
    await sleep(100);
    refuse('this is not a meeting');
    const unknownClose = await unknown.closed;
    check(
      'frames for an unknown meeting are dropped with the connection: no audio.pcm',
      unknownClose.code === 1008 && !fs.existsSync(path.join(meetingDir(U2), 'audio.pcm')),
      `${unknownClose.code}/${unknownClose.reason}`,
    );

    const B9 = (await api(base, 'POST', '/api/meetings', { title: 'ws' })).body.id;
    const big = await connect(B9);
    big.ws.send(Buffer.alloc(1024 * 1024 + 1));
    const bigClose = await big.closed;
    check('a frame over 1 MiB closes the connection with 1009', bigClose.code === 1009, `${bigClose.code}`);

    // Roll call ends on time even when no live text ever comes back.
    const RC = (await api(base, 'POST', '/api/meetings', { title: 'ws' })).body.id;
    await api(base, 'POST', `/api/meetings/${RC}/start`);
    config.rollCall.maxSeconds = 22;
    config.spend.meetingUsd = 0;
    const nrc = requests.length;
    const rc = await connect(RC);
    await sendSeconds(rc, 23);
    // The status is saved before the event is sent, so wait for both.
    await until(() => metaOf(RC).status === 'recording' && rc.events.some((e) => e.type === 'roll_call_ended'));
    Object.assign(config.rollCall, DEFAULT_ROLL_CALL);
    resetLimits();
    check(
      'roll call ends at its time limit with every live call refused',
      metaOf(RC).status === 'recording' &&
        metaOf(RC).rollCallEndedAt >= 22 &&
        rc.events.some((e) => e.type === 'roll_call_ended') &&
        requests.length === nrc,
      `${metaOf(RC).status} at ${metaOf(RC).rollCallEndedAt}, event ${rc.events.some((e) => e.type === 'roll_call_ended')}, ${requests.length - nrc} call(s)`,
    );
    rc.ws.close();

    // Two frames over the time limit while one read of meta.json is held.
    const RC2 = (await api(base, 'POST', '/api/meetings', { title: 'ws' })).body.id;
    await api(base, 'POST', `/api/meetings/${RC2}/start`);
    config.rollCall.maxSeconds = 22;
    config.spend.meetingUsd = 0;
    const rc2 = await connect(RC2);
    await sendSeconds(rc2, 21);
    const held = deferred();
    Object.assign(metaWatch, { path: path.join(meetingDir(RC2), 'meta.json'), gate: held.promise, reads: 0, writes: 0 });
    await sendSeconds(rc2, 2);
    await sleep(100);
    const readsHeld = metaWatch.reads;
    metaWatch.gate = null;
    held.resolve();
    await until(() => rc2.events.some((e) => e.type === 'roll_call_ended'));
    await sleep(150);
    const endings = rc2.events.filter((e) => e.type === 'roll_call_ended').length;
    const statusWrites = metaWatch.writes;
    metaWatch.path = null;
    Object.assign(config.rollCall, DEFAULT_ROLL_CALL);
    resetLimits();
    check(
      'two over-limit frames during one slow meta read end the roll call once',
      endings === 1 && statusWrites === 1 && metaOf(RC2).rollCallEndedAt === 22 && metaOf(RC2).status === 'recording',
      `${endings} roll_call_ended, ${statusWrites} write(s) of meta.json, ${readsHeld} read(s) held, ended at ${metaOf(RC2).rollCallEndedAt}`,
    );
    rc2.ws.close();

    // Paused in the roll call, then resumed back to it: the roll call still
    // ends by itself through the socket, and marks where (#27). The frames
    // still in flight when the phone paused cross the time limit while the
    // meeting is paused; that must neither end the roll call then nor stop it
    // ending after the resume.
    const RC3 = (await api(base, 'POST', '/api/meetings', { title: 'ws' })).body.id;
    await api(base, 'POST', `/api/meetings/${RC3}/start`);
    config.rollCall.maxSeconds = 22;
    config.spend.meetingUsd = 0;
    const rc3 = await connect(RC3);
    await sendSeconds(rc3, 21);
    const paused3 = await api(base, 'POST', `/api/meetings/${RC3}/pause`, { reason: 'muted' });
    await sendSeconds(rc3, 2); // 22 and 23 s: over the limit, while paused
    await sleep(100);
    const whilePaused = {
      status: metaOf(RC3).status,
      rollCallEndedAt: metaOf(RC3).rollCallEndedAt,
      ended: rc3.events.some((e) => e.type === 'roll_call_ended'),
    };
    const resumed3 = await api(base, 'POST', `/api/meetings/${RC3}/resume`);
    await sendSeconds(rc3, 1); // 24 s, back in the roll call
    await until(() => metaOf(RC3).status === 'recording' && rc3.events.some((e) => e.type === 'roll_call_ended'));
    await sleep(100);
    const endings3 = rc3.events.filter((e) => e.type === 'roll_call_ended');
    Object.assign(config.rollCall, DEFAULT_ROLL_CALL);
    resetLimits();
    check(
      'paused in the roll call, frames over its time limit do not end it while paused',
      paused3.body?.status === 'paused' &&
        paused3.body.pauses.at(-1)?.resumeTo === 'roll_call' &&
        whilePaused.status === 'paused' &&
        whilePaused.rollCallEndedAt === undefined &&
        !whilePaused.ended,
      JSON.stringify(whilePaused),
    );
    check(
      'resumed to the roll call, it ends by itself at the next frame, once, marking where',
      resumed3.body?.status === 'roll_call' &&
        metaOf(RC3).status === 'recording' &&
        metaOf(RC3).rollCallEndedAt === 24 &&
        endings3.length === 1 &&
        endings3[0].at === 24 &&
        metaOf(RC3).pauses.length === 1,
      `resumed to ${resumed3.body?.status}; now ${metaOf(RC3).status}, ended at ${metaOf(RC3).rollCallEndedAt}, ` +
        `${endings3.length} roll_call_ended`,
    );
    rc3.ws.close();

    // Frames held until after the client has gone.
    const E6 = '2026-12-02-early006';
    const release6 = fifoMeeting(E6);
    const gone = await open(E6);
    for (let i = 0; i < 21; i++) gone.ws.send(ONE_SECOND); // over one live chunk
    await sleep(50);
    gone.ws.close();
    await gone.closed;
    await sleep(50);
    sdk = okText;
    const n6 = requests.length;
    release6(JSON.stringify({ id: E6, status: 'recording', title: 'late', createdAt: new Date().toISOString(), expectedAttendees: [], apologies: [], agenda: [], pauses: [] }));
    await until(() => pcmBytes(E6) === 21 * 32_000);
    await sleep(150);
    check(
      'frames held until after the client left are written, with no live text paid for',
      pcmBytes(E6) === 21 * 32_000 && requests.length === n6,
      `${pcmBytes(E6)} bytes, ${requests.length - n6} call(s)`,
    );

    // A ledger that does not answer at all: live text waits, audio does not.
    const H = (await api(base, 'POST', '/api/meetings', { title: 'ws' })).body.id;
    const silent = memStorage();
    silent.hangRead = true;
    useLedger(silent);
    const hung = await connect(H);
    await sendSeconds(hung, 45, 500);
    check(
      'with the ledger hanging, every second is still acknowledged and saved',
      acks(hung.events) === 45 && pcmBytes(H) === 45 * 32_000,
      `${acks(hung.events)} acks, ${pcmBytes(H)} bytes`,
    );
    hung.ws.close();
    spend.__setLedgerForTests(L);

    // The ledger is unreachable for the whole of this connection.
    const W1 = (await api(base, 'POST', '/api/meetings', { title: 'ws' })).body.id;
    const down = memStorage();
    down.failRead = new Error('bucket unreachable');
    down.failWrite = new Error('bucket unreachable');
    useLedger(down);
    sdk = () => ok200('live text', usage(100, 10));
    const n = requests.length;
    const one = await connect(W1);
    await sendSeconds(one, 41);
    await until(() => acks(one.events) === 41);
    await sleep(100);
    check(
      'with the ledger down, every second of audio is still saved and acknowledged',
      pcmBytes(W1) === 41 * 32_000 && acks(one.events) === 41,
      `${pcmBytes(W1)} bytes, ${acks(one.events)} acks`,
    );
    check(
      'and no live text is paid for',
      requests.length === n && !one.events.some((e) => e.type === 'live' || e.type === 'error'),
      `${requests.length - n} call(s); ${[...new Set(one.events.map((e) => e.type))].join(',')}`,
    );
    one.ws.close();
    spend.__setLedgerForTests(L);

    // Limits, each reported once per connection.
    const W2 = (await api(base, 'POST', '/api/meetings', { title: 'ws' })).body.id;
    config.spend.meetingUsd = 0.015; // a 20s live chunk is over half of it
    const two = await connect(W2);
    const spendEvents = () => two.events.filter((e) => e.type === 'spend_limit');
    await sendSeconds(two, 61);
    await until(() => acks(two.events) === 61);
    await sleep(100);
    const liveOnly = spendEvents().map((e) => e.scope).join();
    config.spend.meetingUsd = 0;
    await sendSeconds(two, 20);
    await until(() => acks(two.events) === 81);
    await sleep(50);
    config.spend.dayUsd = 0;
    await sendSeconds(two, 20);
    await until(() => acks(two.events) === 101);
    await sleep(50);
    config.spend.monthUsd = 0;
    await sendSeconds(two, 40);
    await until(() => acks(two.events) === 141);
    await sleep(100);
    check(
      'three refused live chunks send one spend_limit',
      liveOnly === 'live',
      liveOnly || 'none',
    );
    check(
      'each further limit is sent once',
      spendEvents().map((e) => e.scope).join() === 'live,meeting,day,month',
      spendEvents().map((e) => e.scope).join(),
    );
    check(
      'with its message',
      spendEvents().every((e) => typeof e.message === 'string' && /SPEND_LIMIT_/.test(e.message)),
      spendEvents()[0]?.message,
    );
    check(
      'and the recording carried on throughout',
      pcmBytes(W2) === 141 * 32_000 && requests.length === n,
      `${pcmBytes(W2)} bytes, ${requests.length - n} call(s)`,
    );
    two.ws.close();
    const three = await connect(W2);
    await sendSeconds(three, 20);
    await until(() => acks(three.events) === 20);
    await sleep(100);
    const fresh = three.events.filter((e) => e.type === 'spend_limit').map((e) => e.scope).join();
    check('a new connection is told again', fresh === 'month', fresh || 'none');
    three.ws.close();
    resetLimits();
  }

  /* ------------------------------------------------- live text in an outage --- */

  section('9b. Live text during a model or network outage (#22)');
  {
    const { createLiveSession } = await import('../dist/live-session.js');
    const { bytesPerSecond } = await import('../dist/config.js');
    const MB = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`;
    const mins = (ms) => `${(ms / 60_000).toFixed(1)} min`;
    /** What fetch throws: the reason is a code on its cause. */
    const fetchFailed = (code, message) =>
      new TypeError('fetch failed', { cause: Object.assign(new Error(message), { code }) });
    const headersTimeout = () => fetchFailed('UND_ERR_HEADERS_TIMEOUT', 'Headers Timeout Error');
    const connectTimeout = () => fetchFailed('UND_ERR_CONNECT_TIMEOUT', 'Connect Timeout Error');

    /**
     * Meeting time in virtual milliseconds. A model call that fails after a
     * while, and callVertex's 2s/4s/8s backoffs, wait on this clock; each
     * second of audio handed to the live session moves it on. An hour of
     * meeting runs in a few seconds, with chunks arriving at their real rate.
     */
    function virtualClock() {
      let now = 0;
      const timers = [];
      return {
        now: () => now,
        after: (ms) => new Promise((fire) => timers.push({ at: now + ms, fire })),
        waiting: () => timers.length,
        /** Fire every timer due by `t`, in order, letting what each one starts run first. */
        async runTo(t, settle) {
          for (;;) {
            await settle();
            timers.sort((a, b) => a.at - b.at);
            if (timers.length === 0 || timers[0].at > t) break;
            const next = timers.shift();
            now = next.at;
            next.fire();
          }
          now = Math.max(now, t);
        },
      };
    }

    /** A full collection, so what is still referenced can be measured. */
    v8.setFlagsFromString('--expose-gc');
    const gc = vm.runInNewContext('gc');
    const buffersHeld = () => {
      gc();
      return process.memoryUsage().arrayBuffers;
    };

    /**
     * A meeting of `seconds` with every live call failing `failAfterMs` after
     * it is sent, then ended as the websocket closing ends it. Returns the most
     * memory held in buffers in each half of the meeting, measured each minute
     * after a collection, and how long after the end idle() resolved.
     */
    async function outage({ failAfterMs, error, seconds }) {
      const clock = virtualClock();
      useLedger(memStorage());
      const n0 = requests.length;
      sdk = (req) => {
        // The test's own list of requests must not hold the audio.
        req.contents = [];
        return clock.after(failAfterMs).then(() => {
          throw error();
        });
      };
      onBackoff = (ms) => clock.after(ms);
      const live = createLiveSession({ meetingId: '2026-12-06-outage01', send: () => {}, rollCall: false });
      /** Whether the live session had nothing left to do, as of the last chunk queued. */
      let probe = null;
      /** Until the live steps are waiting on the clock, or have nothing left to do. */
      const settle = async () => {
        if (!probe) {
          const p = { quiet: false };
          probe = p;
          void live.idle().then(() => (p.quiet = true));
        }
        for (let i = 0; i < 20_000; i++) {
          if (clock.waiting() > 0) return;
          if (probe.quiet) return void (probe = null);
          await (i < 500 ? new Promise((r) => setImmediate(r)) : sleep(1));
        }
        throw new Error('the live steps neither finished nor waited on the clock');
      };
      const baseline = buffersHeld();
      /** The most held in the first half of the meeting, and in the second. */
      const peak = [0, 0];
      try {
        for (let s = 1; s <= seconds; s++) {
          const before = live.chunkIndex;
          live.hold(Buffer.alloc(bytesPerSecond));
          live.reached(s);
          if (live.chunkIndex > before) probe = null;
          await clock.runTo(s * 1000, settle);
          if (s % 60 === 59) {
            const half = s <= seconds / 2 ? 0 : 1;
            peak[half] = Math.max(peak[half], buffersHeld() - baseline);
          }
        }
        // The end of the meeting, as the websocket closing does it.
        live.close();
        const endedAt = clock.now();
        const callsBeforeEnd = requests.length;
        let idleAt = null;
        void live.idle().then(() => (idleAt = clock.now()));
        while (idleAt === null && clock.now() < endedAt + 24 * 3_600_000) {
          await clock.runTo(clock.now() + 60_000, settle);
          await new Promise((r) => setImmediate(r));
        }
        return {
          peak,
          chunks: live.chunkIndex,
          calls: requests.length - n0,
          callsAfterEnd: requests.length - callsBeforeEnd,
          idleAfterEnd: idleAt === null ? Infinity : idleAt - endedAt,
        };
      } finally {
        sdk = null;
        onBackoff = null;
        spend.__setLedgerForTests(L);
      }
    }

    // Google takes the request and never answers. fetch gives up after
    // undici's five minutes without headers, which callVertex does not retry.
    const hang = await outage({ failAfterMs: 300_000, error: headersTimeout, seconds: 3_600 });
    // Bounded: no more held in the second half hour than in the first, give
    // or take one 60s chunk, and never more than about eight minutes of audio.
    const [firstHalf, secondHalf] = hang.peak;
    check(
      'an hour of live calls that hang until fetch gives up: the audio held does not grow with the outage',
      secondHalf <= firstHalf + 60 * bytesPerSecond && Math.max(firstHalf, secondHalf) < 16e6,
      `${hang.chunks} chunks, ${hang.calls - hang.callsAfterEnd} calls during the meeting; ` +
        `at most ${MB(firstHalf)} of buffers held in the first half hour, ${MB(secondHalf)} in the second`,
    );
    check(
      'and at the end, idle() waits no longer than the one call in flight (5 min), not for the backlog',
      hang.idleAfterEnd <= 300_000,
      `idle() resolved ${mins(hang.idleAfterEnd)} after the end, after ${hang.callsAfterEnd} more calls`,
    );

    // Through the websocket: a meeting whose live calls hang, then the socket
    // closes. Nobody is left to read live text.
    const acks = (events) => events.filter((e) => e.type === 'chunk_ack').length;
    const M = (await api(base, 'POST', '/api/meetings', { title: 'ws' })).body.id;
    await api(base, 'POST', `/api/meetings/${M}/start`);
    await api(base, 'POST', `/api/meetings/${M}/roll-call-done`);
    const hung = [];
    sdk = () => {
      const call = deferred();
      hung.push(call);
      return call.promise;
    };
    const ws = new WebSocket(`ws://127.0.0.1:${new URL(base).port}/ws?meeting=${M}`);
    const events = [];
    ws.on('message', (d) => events.push(JSON.parse(d.toString())));
    ws.on('error', () => {});
    const closed = new Promise((resolve) => ws.on('close', resolve));
    await new Promise((resolve) => ws.on('open', resolve));
    await until(() => events.some((e) => e.type === 'ready'));
    // Ten minutes, a second at a time, each acknowledged before the next.
    for (let i = 1; i <= 600; i++) {
      ws.send(ONE_SECOND);
      const end = Date.now() + 2_000;
      while (acks(events) < i && Date.now() < end) await sleep(1);
    }
    const startedWhileOpen = hung.length;
    /** Live chunks made by the last second, the first of them in flight. */
    const made = events.filter((e) => e.type === 'chunk_ack').at(-1)?.index ?? 0;
    ws.close();
    await closed;
    await sleep(50);
    // The outage goes on: the call in flight, and every one after it, fails
    // to connect.
    const atClose = requests.length;
    sdk = () => {
      throw connectTimeout();
    };
    for (const call of hung) call.reject(connectTimeout());
    await until(() => requests.length - atClose >= MAX_ATTEMPTS * made - startedWhileOpen, 3_000);
    await sleep(100);
    const afterClose = requests.length - atClose;
    sdk = null;
    check(
      'when the socket closes, the live chunks still waiting are dropped: at most the call in flight retries',
      afterClose <= MAX_ATTEMPTS - 1,
      `${afterClose} live call(s) after the close: ${made} chunks made, ${startedWhileOpen} call started ` +
        `while open, the rest queued behind it; up to ${MAX_ATTEMPTS} attempts each`,
    );

    section('9c. Live gaps, live attempts, and a roll call that ends during a pause (#22, #27)');
    const { LIVE_ATTEMPTS, REPLAY_LIVE_ATTEMPTS } = await import('../dist/gemini.js');
    const gaps = (sent) => JSON.stringify(sent.filter((e) => e.type === 'live_gap').map((e) => [e.start, e.end]));
    /** `seconds` more audio, cut into one live chunk ending at `to`. */
    const feed = (session, to, seconds) => {
      for (let s = to - seconds + 1; s <= to; s++) {
        session.hold(Buffer.alloc(bytesPerSecond));
        session.reached(s, { final: s === to });
      }
    };
    useLedger(memStorage());
    try {
      // A chunk that fails on every attempt.
      const sent = [];
      const failing = createLiveSession({ meetingId: '2026-12-06-gaps0001', send: (e) => sent.push(e), rollCall: false });
      sdk = () => {
        throw new ApiError({ status: 503, message: 'overloaded' });
      };
      const n0 = requests.length;
      feed(failing, 20, 20);
      await failing.idle();
      check(
        `a live chunk is tried ${LIVE_ATTEMPTS} times, not ${MAX_ATTEMPTS}, then reported as a live_gap over its span`,
        LIVE_ATTEMPTS === 2 && requests.length - n0 === LIVE_ATTEMPTS && gaps(sent) === '[[0,20]]',
        `${requests.length - n0} attempt(s); gaps ${gaps(sent)}`,
      );

      // One call out, one waiting: a newer chunk replaces the waiting one.
      const sent2 = [];
      const hung2 = [];
      sdk = () => {
        const call = deferred();
        hung2.push(call);
        return call.promise;
      };
      const queued = createLiveSession({ meetingId: '2026-12-06-gaps0002', send: (e) => sent2.push(e), rollCall: false });
      const n1 = requests.length;
      feed(queued, 20, 20); // out
      feed(queued, 25, 5); // waits
      feed(queued, 30, 5); // replaces it
      await sleep(20);
      check(
        'a chunk replaced while it waited is reported as a live_gap, and only one call is out',
        gaps(sent2) === '[[20,25]]' && requests.length - n1 === 1,
        `gaps ${gaps(sent2)}; ${requests.length - n1} call(s) out`,
      );
      queued.close();
      // The call out fails in a way that is normally retried. Any later call
      // fails the same way at once, so a retry that should not happen shows
      // up as a count, not as a call that never answers.
      sdk = () => {
        throw new ApiError({ status: 503, message: 'overloaded' });
      };
      hung2[0].reject(new ApiError({ status: 503, message: 'overloaded' }));
      const settled = await Promise.race([queued.idle().then(() => true), sleep(3_000).then(() => false)]);
      check(
        'after close(), the call out is not retried and the waiting chunk is never sent',
        settled && requests.length - n1 === 1,
        `${requests.length - n1} call(s) in all${settled ? '' : '; idle() had not resolved after 3 s'}`,
      );

      // Nothing after close() queues anything: audio handed over is not kept,
      // and the recording reaching a chunk's length starts no call.
      const shut = createLiveSession({ meetingId: '2026-12-06-gaps0003', send: () => {}, rollCall: false });
      shut.close();
      const n3 = requests.length;
      const heldBefore = buffersHeld();
      // 1,000 seconds of audio in separate buffers: 32 MB, if they were kept.
      for (let s = 1; s <= 1_000; s++) shut.hold(Buffer.alloc(bytesPerSecond));
      // Freed buffers are counted out after the collection, not during it.
      buffersHeld();
      await sleep(50);
      const heldAfter = buffersHeld() - heldBefore;
      check(
        'after close(), hold() keeps no audio',
        heldAfter < 8e6,
        `${(heldAfter / 1e6).toFixed(1)} MB more held after 1,000 s of frames`,
      );
      feed(shut, 20, 20);
      await shut.idle();
      check(
        'after close(), reaching a chunk\'s length sends no live call',
        requests.length === n3 && shut.chunkIndex === 0,
        `${requests.length - n3} call(s), chunk index ${shut.chunkIndex}`,
      );

      // The upload replay's option: more attempts for each live chunk.
      const sent4 = [];
      const patient = createLiveSession({
        meetingId: '2026-12-06-gaps0004',
        send: (e) => sent4.push(e),
        rollCall: false,
        liveAttempts: REPLAY_LIVE_ATTEMPTS,
      });
      const n4 = requests.length;
      feed(patient, 20, 20);
      await patient.idle();
      check(
        `with liveAttempts: REPLAY_LIVE_ATTEMPTS, a live chunk is tried ${REPLAY_LIVE_ATTEMPTS} times (MAX_ATTEMPTS), then reported as a gap`,
        REPLAY_LIVE_ATTEMPTS === MAX_ATTEMPTS && requests.length - n4 === REPLAY_LIVE_ATTEMPTS && gaps(sent4) === '[[0,20]]',
        `${requests.length - n4} attempt(s); gaps ${gaps(sent4)}`,
      );
    } finally {
      sdk = null;
      spend.__setLedgerForTests(L);
    }

    // The roll-call check says "finished" while the chair has paused.
    {
      const R = (await api(base, 'POST', '/api/meetings', { title: 'roll call' })).body.id;
      await api(base, 'POST', `/api/meetings/${R}/start`);
      const verdict = deferred();
      sdk = (req) =>
        req.config.responseSchema
          ? verdict.promise.then(() => ok200(JSON.stringify({ finished: true, namesHeard: [], reason: 'done' }), usage(100, 10)))
          : ok200('I am the chair', usage(100, 10));
      const sent = [];
      const rollCall = createLiveSession({ meetingId: R, send: (e) => sent.push(e) });
      try {
        const n2 = requests.length;
        feed(rollCall, 20, 20);
        await until(() => requests.slice(n2).some((r) => r.config.responseSchema));
        const paused = await api(base, 'POST', `/api/meetings/${R}/pause`, { reason: 'muted' });
        verdict.resolve();
        await rollCall.idle();
        const after = (await api(base, 'GET', `/api/meetings/${R}`)).body.meta;
        check(
          'a roll call that ends while paused leaves the meeting paused, marks where it ended, and resumes to the meeting proper',
          paused.body.pauses.at(-1).resumeTo === 'roll_call' &&
            after.status === 'paused' &&
            after.rollCallEndedAt === 20 &&
            after.pauses.at(-1).resumeTo === 'recording' &&
            sent.some((e) => e.type === 'roll_call_ended'),
          JSON.stringify({ status: after.status, rollCallEndedAt: after.rollCallEndedAt, pauses: after.pauses }),
        );
        const resumed = await api(base, 'POST', `/api/meetings/${R}/resume`);
        check('and resume then goes to recording', resumed.body.status === 'recording', resumed.body.status);
      } finally {
        sdk = null;
        rollCall.close();
        await api(base, 'DELETE', `/api/meetings/${R}`);
      }
    }

    // A closed session's reached() starts nothing, not even the roll call's
    // time limit, which would otherwise end a roll call nobody is recording.
    {
      const C = (await api(base, 'POST', '/api/meetings', { title: 'closed roll call' })).body.id;
      await api(base, 'POST', `/api/meetings/${C}/start`);
      const sent = [];
      const closedSession = createLiveSession({ meetingId: C, send: (e) => sent.push(e) });
      try {
        closedSession.close();
        closedSession.reached(config.rollCall.maxSeconds + 1);
        await closedSession.idle();
        const after = (await api(base, 'GET', `/api/meetings/${C}`)).body.meta;
        check(
          'after close(), reached() past the roll call\'s time limit does not end it',
          after.status === 'roll_call' && after.rollCallEndedAt === undefined && !sent.some((e) => e.type === 'roll_call_ended'),
          JSON.stringify({ status: after.status, rollCallEndedAt: after.rollCallEndedAt, events: sent.map((e) => e.type) }),
        );
      } finally {
        await api(base, 'DELETE', `/api/meetings/${C}`);
      }
    }
  }

  /* ----------------------------------------------- bucket and cold starts --- */

  section('10. At most one automatic resume across cold starts (with a bucket)');
  {
    const bucket = new Map();
    const generations = new Map();
    const generation = (name) => generations.get(name) ?? (bucket.has(name) ? 1 : 0);
    const failGuardedSave = new Set();
    /** Objects whose every save fails with a 503. */
    const failSave = new Set();
    /** Objects whose metadata, or download, fails with a 503. */
    const failMeta = new Set();
    /**
     * Writes to these objects are held until this many are waiting, then all
     * go at once: two instances that both read before either wrote.
     */
    const holdWrites = new Map();
    const failDownload = new Set();
    /** Fail the next download of these, once: a fetch that would work if tried again. */
    const failDownloadOnce = new Set();
    /** Run during a download, before it returns: something else writing meanwhile. */
    const duringDownload = new Map();
    /** Run on the first chunk an upload receives. */
    const duringUpload = new Map();
    const saveLog = [];
    /** Every save asked for, in order, refused or not. */
    const saveAttempts = [];
    /** Saves of these objects wait for the promise; a rejection is the save failing. */
    const holdSave = new Map();
    /** Saves of these objects land, then report a failure: a timeout after the bucket took it. */
    const saveThenFail = new Set();
    /** exists() on these objects fails with a 503. */
    const failExists = new Set();
    /** Listings whose prefix this returns true for fail with a 503. */
    let failList = null;
    const saveContents = [];
    /** Every status written to a meeting's meta.json in the bucket, in order. */
    const metaHistory = new Map();
    /** While set, the boot index listing waits for it. */
    let indexGate = null;
    const proto = GcsFile.prototype;
    const saved = {
      save: proto.save,
      exists: proto.exists,
      download: proto.download,
      getMetadata: proto.getMetadata,
      delete: proto.delete,
      createWriteStream: proto.createWriteStream,
      createReadStream: proto.createReadStream,
      getFiles: GcsBucket.prototype.getFiles,
      deleteFiles: GcsBucket.prototype.deleteFiles,
    };
    const put = (name, contents) => {
      bucket.set(name, Buffer.from(contents));
      generations.set(name, generation(name) + 1);
    };
    const stored = (id) => JSON.parse(bucket.get(`meetings/${id}/meta.json`));
    const DATA2 = fs.mkdtempSync(path.join(os.tmpdir(), 'minutes-spend-bucket-'));
    const coldStart = async () => {
      fs.rmSync(path.join(DATA2, 'meetings'), { recursive: true, force: true });
      return bootServer();
    };
    try {
      proto.save = async function (contents, options) {
        saveAttempts.push(this.name);
        const held = holdSave.get(this.name);
        if (held) await held;
        if (failSave.has(this.name)) throw Object.assign(new Error('service unavailable'), { code: 503 });
        saveLog.push(this.name);
        saveContents.push({ name: this.name, text: this.name.endsWith('.wav') ? '' : Buffer.from(contents).toString('utf8') });
        if (this.name.endsWith('/meta.json')) {
          try {
            const statuses = metaHistory.get(this.name) ?? [];
            statuses.push(JSON.parse(Buffer.from(contents).toString('utf8')).status);
            metaHistory.set(this.name, statuses);
          } catch {}
        }
        const expected = options?.preconditionOpts?.ifGenerationMatch;
        const hold = holdWrites.get(this.name);
        if (hold) {
          hold.waiting++;
          const end = Date.now() + 1_000;
          while (hold.waiting < hold.until && Date.now() < end) await sleep(5);
          holdWrites.delete(this.name);
        }
        if (expected !== undefined && failGuardedSave.has(this.name)) {
          throw Object.assign(new Error('service unavailable'), { code: 503 });
        }
        if (expected !== undefined && String(generation(this.name)) !== String(expected)) {
          throw Object.assign(new Error('precondition failed'), { code: 412 });
        }
        put(this.name, contents);
        this.metadata = { ...(this.metadata ?? {}), generation: String(generation(this.name)) };
        if (saveThenFail.has(this.name)) throw Object.assign(new Error('deadline exceeded'), { code: 504 });
      };
      proto.getMetadata = async function () {
        if (failMeta.has(this.name)) throw Object.assign(new Error('service unavailable'), { code: 503 });
        if (!bucket.has(this.name)) throw Object.assign(new Error('not found'), { code: 404 });
        return [{ size: bucket.get(this.name).length, generation: String(generation(this.name)) }];
      };
      proto.exists = async function () {
        if (failExists.has(this.name)) throw Object.assign(new Error('service unavailable'), { code: 503 });
        return [bucket.has(this.name)];
      };
      proto.download = async function () {
        if (failDownload.has(this.name)) throw Object.assign(new Error('service unavailable'), { code: 503 });
        if (failDownloadOnce.delete(this.name)) throw Object.assign(new Error('service unavailable'), { code: 503 });
        if (!bucket.has(this.name)) throw Object.assign(new Error('not found'), { code: 404 });
        const contents = bucket.get(this.name);
        duringDownload.get(this.name)?.();
        return [contents];
      };
      // As the real client: deleting a missing object is a 404 unless told
      // to ignore it.
      proto.delete = async function (options = {}) {
        if (!bucket.has(this.name) && !options.ignoreNotFound) {
          throw Object.assign(new Error('not found'), { code: 404 });
        }
        bucket.delete(this.name);
        return [{}];
      };
      proto.createWriteStream = function () {
        const chunks = [];
        const name = this.name;
        return new Writable({
          write(chunk, _encoding, done) {
            // A hook may return a promise: the upload is held until it settles.
            const during = chunks.length === 0 ? duringUpload.get(name)?.() : undefined;
            chunks.push(chunk);
            if (during instanceof Promise) during.then(() => done(), done);
            else done();
          },
          final(done) {
            put(name, Buffer.concat(chunks));
            done();
          },
        });
      };
      proto.createReadStream = function (opts = {}) {
        const all = bucket.get(this.name) ?? Buffer.alloc(0);
        return Readable.from([all.subarray(opts.start ?? 0, (opts.end ?? all.length - 1) + 1)]);
      };
      // As the real client: only objects under `prefix`, and for the one glob
      // the app uses, only meta.json. Any other glob is not faked.
      GcsBucket.prototype.getFiles = async function (query = {}) {
        if (indexGate) await indexGate;
        const { prefix = '', matchGlob } = query;
        if (failList?.(prefix)) throw Object.assign(new Error('service unavailable'), { code: 503 });
        if (matchGlob !== undefined && matchGlob !== '**/meta.json') {
          throw new Error(`fake bucket: matchGlob ${matchGlob} is not supported`);
        }
        return [
          [...bucket.keys()]
            .filter((n) => n.startsWith(prefix) && (matchGlob === undefined || n.endsWith('/meta.json')))
            .map((n) => this.file(n)),
        ];
      };
      GcsBucket.prototype.deleteFiles = async function (query = {}) {
        const [files] = await this.getFiles(query);
        await Promise.all(files.map((f) => f.delete({ ignoreNotFound: true })));
      };
      config.gcsBucket = 'NOT A REAL BUCKET';
      config.dataDir = DATA2;

      const stalled = (id, extra = {}) => {
        put(
          `meetings/${id}/meta.json`,
          JSON.stringify({
            id, status: 'transcribing', title: 'SECRET-TITLE', createdAt: `${id.slice(0, 10)}T09:00:00Z`,
            date: id.slice(0, 10), expectedAttendees: [], apologies: [], agenda: [], pauses: [], ...extra,
          }),
        );
        put(`meetings/${id}/audio.wav`, Buffer.alloc(44 + 32_000));
      };
      const R1 = '2026-12-02-cold0001';
      const R2 = '2026-12-01-cold0002';
      stalled(R1);
      stalled(R2);

      // Each model call: which meeting, and the count the bucket held for it then.
      const calls = [];
      const recordCall = (req) => {
        const id = /meetings\/([^/]+)\/audio/.exec(JSON.stringify(req.contents))?.[1];
        // Only transcription sends the recording; later stages are not resumes.
        if (id) calls.push({ id, countInBucket: stored(id).autoResumes });
      };
      // First start: the instance is lost mid-transcription.
      sdk = (req) => {
        recordCall(req);
        return new Promise(() => {});
      };
      await coldStart();
      await until(() => calls.length > 0);
      await sleep(150);
      check('boot resumes stalled meetings one at a time', calls.length === 1, `${calls.length} call(s) in flight`);
      check(
        'the resume is counted in the bucket before the model is called',
        calls[0]?.countInBucket === 1,
        JSON.stringify(calls[0]),
      );
      const lost = calls[0]?.id;
      const other = lost === R1 ? R2 : R1;

      // Second start: the lost one is not resumed again; the other gets its one go.
      sdk = (req) => {
        recordCall(req);
        throw new ApiError({ status: 400, message: 'model says no' });
      };
      await coldStart();
      await until(() => stored(lost).status === 'failed' && stored(other).status === 'failed');
      check(
        'after a second interruption it is failed, not resumed',
        stored(lost).status === 'failed' &&
          stored(lost).failedStage === 'transcribing' &&
          /interrupted more than once/.test(stored(lost).error),
        `${stored(lost).status}: ${stored(lost).error}`,
      );
      check(
        'the other stalled meeting had its one resume',
        calls.length === 2 && calls[1].id === other && calls[1].countInBucket === 1,
        JSON.stringify(calls),
      );

      // Third and fourth starts: nothing more.
      await coldStart();
      const base4 = await coldStart();
      await sleep(150);
      const perMeeting = [R1, R2].map((id) => calls.filter((c) => c.id === id).length);
      check(
        'across four cold starts, each meeting reached the model at most once',
        perMeeting.every((k) => k === 1) && calls.length === 2,
        `${perMeeting.join(' and ')} call(s)`,
      );

      // The count cannot be saved: do not run, and leave it for the next look.
      const S1 = '2026-12-02-cold0003';
      stalled(S1);
      failGuardedSave.add(`meetings/${S1}/meta.json`);
      const before = calls.length;
      await api(base4, 'GET', `/api/meetings/${S1}`);
      await sleep(150);
      check(
        'if the count cannot be saved first, nothing runs',
        calls.length === before && stored(S1).status === 'transcribing' && stored(S1).autoResumes === undefined,
        `${calls.length - before} call(s), bucket ${stored(S1).status} autoResumes=${stored(S1).autoResumes}`,
      );
      check(
        'and the status is left alone',
        JSON.parse(fs.readFileSync(path.join(DATA2, 'meetings', S1, 'meta.json'), 'utf8')).status === 'transcribing',
      );
      failGuardedSave.clear();
      await api(base4, 'GET', `/api/meetings/${S1}`);
      await until(() => stored(S1).status === 'failed');
      check(
        'a later look, once it can be saved, resumes it once',
        calls.length === before + 1 && calls.at(-1).countInBucket === 1,
        `${calls.length - before} call(s)`,
      );

      // Retry the one that was interrupted twice: count reset, in the bucket too.
      let atIdentify = null;
      sdk = (req) => {
        recordCall(req);
        if (stageOfRequest(req) === 'identify') {
          atIdentify = { transcript: bucket.has(`meetings/${lost}/transcript.json`), status: stored(lost).status };
        }
        return pipelineSdk({ speakers: 'unsure' })(req);
      };
      const r = await api(base4, 'POST', `/api/meetings/${lost}/retry`);
      await until(() => stored(lost).status === 'awaiting_speakers');
      check(
        'retry on the restored meeting resets the count in the bucket',
        r.status === 200 && r.body.autoResumes === 0 && stored(lost).autoResumes === 0 && stored(lost).status === 'awaiting_speakers',
        `${r.status}: autoResumes ${r.body?.autoResumes}/${stored(lost).autoResumes}, ${stored(lost).status} ${stored(lost).error ?? ''}`,
      );
      check(
        'the usage log is archived with the meeting',
        bucket.has(`meetings/${lost}/usage.jsonl`),
      );
      check(
        'the transcript, and "identifying", reach the bucket before identification starts',
        atIdentify?.transcript === true && atIdentify.status === 'identifying',
        JSON.stringify(atIdentify),
      );

      /* ---- leases ---- */
      const OWNER = globalThis[Symbol.for('minutes.runOwner')];
      const OTHER = 'another-revision/0000beef';
      const callsFor = (id) => calls.filter((c) => c.id === id).length;
      const minutesAgo = (m) => new Date(Date.now() - m * 60_000).toISOString();
      sdk = (req) => {
        recordCall(req);
        throw new ApiError({ status: 400, message: 'model says no' });
      };

      const L1 = '2026-12-02-lease001';
      stalled(L1, { heartbeatAt: minutesAgo(0), runOwner: OTHER, autoResumes: 1 });
      await api(base4, 'GET', `/api/meetings/${L1}`);
      await sleep(150);
      check(
        'a fresh lease held by another instance is left alone: not resumed, not failed',
        callsFor(L1) === 0 && stored(L1).status === 'transcribing' && metaOf(L1).status === 'transcribing',
        `${callsFor(L1)} call(s), bucket ${stored(L1).status}, here ${metaOf(L1).status}`,
      );

      const L2 = '2026-12-02-lease002';
      stalled(L2, { heartbeatAt: minutesAgo(10), runOwner: OTHER, autoResumes: 0 });
      await api(base4, 'GET', `/api/meetings/${L2}`);
      await until(() => stored(L2).status === 'failed');
      await api(base4, 'GET', `/api/meetings/${L2}`);
      await sleep(50);
      check(
        'a stale lease is resumed, once',
        callsFor(L2) === 1 && calls.find((c) => c.id === L2)?.countInBucket === 1,
        `${callsFor(L2)} call(s)`,
      );

      const L3 = '2026-12-02-lease003';
      stalled(L3, { heartbeatAt: minutesAgo(0), runOwner: OWNER, autoResumes: 0 });
      await api(base4, 'GET', `/api/meetings/${L3}`);
      await until(() => stored(L3).status === 'failed');
      check(
        "this process's own lease does not hold it back (its run is gone)",
        callsFor(L3) === 1,
        `${callsFor(L3)} call(s)`,
      );

      // A run a person starts, while another instance holds the lease.
      const nL = requests.length;
      const L4 = '2026-12-02-lease004';
      const L4b = '2026-12-02-lease04b';
      const L4c = '2026-12-02-lease04c';
      for (const [id, status] of [[L4, 'complete'], [L4b, 'failed'], [L4c, 'complete']]) {
        seedMeeting(id, { status, failedStage: status === 'failed' ? 'drafting' : undefined }, { 'transcript.json': TRANSCRIPT, 'speakers.json': SPEAKERS });
      }
      for (const id of [L4, L4b]) {
        put(`meetings/${id}/meta.json`, JSON.stringify({ ...metaOf(id), status: 'drafting', heartbeatAt: minutesAgo(1), runOwner: OTHER }));
      }
      failMeta.add(`meetings/${L4c}/meta.json`);
      const elsewhere = await api(base4, 'POST', `/api/meetings/${L4}/minutes/regenerate`);
      const elsewhereRetry = await api(base4, 'POST', `/api/meetings/${L4b}/retry`);
      const unknownLease = await api(base4, 'POST', `/api/meetings/${L4c}/minutes/regenerate`);
      failMeta.clear();
      check(
        'a run a person starts is a 409 while another instance holds the lease',
        elsewhere.status === 409 &&
          /another copy of the server/.test(elsewhere.body?.error) &&
          elsewhereRetry.status === 409 &&
          metaOf(L4).status === 'complete' &&
          metaOf(L4b).status === 'failed',
        `${elsewhere.status}/${elsewhereRetry.status}: ${elsewhere.body?.error}`,
      );
      check(
        'and when the lease cannot be checked',
        unknownLease.status === 409 && /Could not check/.test(unknownLease.body?.error) && metaOf(L4c).status === 'complete',
        `${unknownLease.status}: ${unknownLease.body?.error}`,
      );
      check('none of them reached the model', requests.length === nL, `${requests.length - nL} call(s)`);

      // The heartbeat goes on through a model call that does not return.
      Object.assign(config.run, { heartbeatSeconds: 0.05 });
      const L5 = '2026-12-02-lease005';
      seedMeeting(L5, { status: 'failed', failedStage: 'drafting' }, { 'transcript.json': TRANSCRIPT, 'speakers.json': SPEAKERS });
      put(`meetings/${L5}/meta.json`, JSON.stringify(metaOf(L5)));
      const slowModel = deferred();
      sdk = () => slowModel.promise;
      const n5 = requests.length;
      const r5 = await api(base4, 'POST', `/api/meetings/${L5}/retry`);
      await until(() => requests.length > n5);
      const beat1 = stored(L5).heartbeatAt;
      await sleep(250);
      const beat2 = stored(L5).heartbeatAt;
      Object.assign(config.run, DEFAULT_RUN);
      check(
        'the heartbeat is written to the bucket while a model call hangs',
        r5.status === 200 && Date.parse(beat2) > Date.parse(beat1) && stored(L5).runOwner === OWNER && stored(L5).status === 'drafting',
        `${beat1} -> ${beat2}`,
      );
      slowModel.resolve(pipelineSdk()(requests[n5]));
      await until(() => stored(L5).status === 'complete');

      // And stops when the run ends, however it ends.
      const heartbeatHolds = async (id) => {
        await sleep(100); // a beat already on its way may still land
        const before = stored(id).heartbeatAt;
        await sleep(300);
        return { steady: stored(id).heartbeatAt === before, before, after: stored(id).heartbeatAt };
      };
      const completed = await heartbeatHolds(L5);
      Object.assign(config.run, { heartbeatSeconds: 0.05 });
      try {
        const LF = '2026-12-02-beat0001';
        seedMeeting(LF, { status: 'failed', failedStage: 'drafting' }, { 'transcript.json': TRANSCRIPT, 'speakers.json': SPEAKERS });
        put(`meetings/${LF}/meta.json`, JSON.stringify(metaOf(LF)));
        sdk = () => {
          throw new ApiError({ status: 400, message: 'model says no' });
        };
        await api(base4, 'POST', `/api/meetings/${LF}/retry`);
        await until(() => stored(LF).status === 'failed');
        const failedRun = await heartbeatHolds(LF);
        const LR = '2026-12-02-beat0002';
        stalled(LR, { heartbeatAt: minutesAgo(10), runOwner: OTHER });
        await api(base4, 'GET', `/api/meetings/${LR}`);
        await until(() => stored(LR).status === 'failed');
        const resumedRun = await heartbeatHolds(LR);
        const LL = '2026-12-02-beat0003';
        stalled(LL, { heartbeatAt: minutesAgo(0), runOwner: OTHER });
        await api(base4, 'GET', `/api/meetings/${LL}`);
        const leftAlone = await heartbeatHolds(LL);
        check(
          'the heartbeat stops when a run completes',
          completed.steady,
          `${completed.before} -> ${completed.after}`,
        );
        check('and when it fails', failedRun.steady, `${failedRun.before} -> ${failedRun.after}`);
        check('and when a resumed run ends', resumedRun.steady && stored(LR).runOwner === OWNER, `${resumedRun.before} -> ${resumedRun.after}`);
        check(
          'a meeting left alone gets no heartbeat from this instance',
          leftAlone.steady && stored(LL).runOwner === OTHER && stored(LL).status === 'transcribing',
          `${leftAlone.before} -> ${leftAlone.after}, ${stored(LL).runOwner}`,
        );
      } finally {
        Object.assign(config.run, DEFAULT_RUN);
      }

      // Archiving never lowers the resume count of the same run.
      const L6 = '2026-12-02-lease006';
      const base6 = { id: L6, status: 'complete', title: 't', createdAt: '2026-12-02T09:00:00Z', expectedAttendees: [], apologies: [], agenda: [], pauses: [] };
      seedMeeting(L6, { ...base6, runId: 'run-1', autoResumes: 0 });
      put(`meetings/${L6}/meta.json`, JSON.stringify({ ...base6, runId: 'run-1', autoResumes: 1 }));
      const keptSame = await gcs.archiveMeta(L6, meetingDir(L6));
      const sameRun = stored(L6).autoResumes;
      seedMeeting(L6, { ...base6, runId: 'run-2', autoResumes: 0 });
      const keptNew = await gcs.archiveMeta(L6, meetingDir(L6));
      check(
        'archiving keeps the higher resume count for the same run',
        sameRun === 1 && keptSame === 1,
        `bucket ${sameRun}, kept ${keptSame}`,
      );
      check(
        'and resets it for a new run',
        stored(L6).autoResumes === 0 && keptNew === undefined,
        `bucket ${stored(L6).autoResumes}, kept ${keptNew}`,
      );

      // Two instances up at once, both finding the same stalled meeting.
      const L7 = '2026-12-02-lease007';
      stalled(L7);
      holdWrites.set(`meetings/${L7}/meta.json`, { until: 2, waiting: 0 });
      const before7 = calls.length;
      sdk = (req) => {
        recordCall(req);
        return new Promise(() => {});
      };
      const gate = deferred();
      indexGate = gate.promise;
      fs.rmSync(path.join(DATA2, 'meetings'), { recursive: true, force: true });
      const ownerKey = Symbol.for('minutes.runOwner');
      const owners = ['instance-a/00000001', 'instance-b/00000002'];
      for (const owner of owners) {
        globalThis[ownerKey] = owner;
        config.port = await freePort();
        await import(`../dist/index.js?spend-boot=${++boots}`);
      }
      globalThis[ownerKey] = OWNER;
      indexGate = null;
      gate.resolve();
      await until(() => calls.length > before7);
      await sleep(300);
      check(
        'two instances starting together resume a stalled meeting once between them',
        callsFor(L7) === 1 &&
          stored(L7).status === 'transcribing' &&
          owners.includes(stored(L7).runOwner) &&
          stored(L7).autoResumes === 1,
        `${callsFor(L7)} call(s); bucket ${stored(L7).status} by ${stored(L7).runOwner}`,
      );

      /* ---- saved work ---- */
      sdk = (req) => {
        recordCall(req);
        return pipelineSdk({ speakers: 'unsure' })(req);
      };
      // The saved transcript cannot be fetched while resuming at identifying.
      const L8 = '2026-12-02-restore1';
      stalled(L8, { status: 'identifying' });
      put(`meetings/${L8}/transcript.json`, JSON.stringify(TRANSCRIPT));
      // The index is on this instance already; the documents are not.
      seedMeeting(L8, stored(L8));
      failDownload.add(`meetings/${L8}/transcript.json`);
      const n8 = requests.length;
      await api(base4, 'GET', `/api/meetings/${L8}`);
      await until(() => stored(L8).status === 'failed');
      check(
        'a restore failure while resuming at identifying is recorded at identifying, nothing sent',
        stored(L8).failedStage === 'identifying' && requests.length === n8,
        `${stored(L8).status}/${stored(L8).failedStage}: ${stored(L8).error}`,
      );
      failDownload.clear();
      const r8 = await api(base4, 'POST', `/api/meetings/${L8}/retry`);
      await until(() => stored(L8).status === 'awaiting_speakers');
      check(
        'and Try again continues from identifying: no new transcript is paid for',
        r8.status === 200 && r8.body.status === 'identifying' && requests.slice(n8).map(stageOfRequest).join() === 'identify',
        `${r8.status} ${r8.body?.status}: ${requests.slice(n8).map(stageOfRequest).join()}`,
      );

      // A file that appears while it is being restored is not overwritten.
      const L9 = '2026-12-02-restore2';
      seedMeeting(L9, { status: 'complete' });
      put(`meetings/${L9}/meta.json`, JSON.stringify(metaOf(L9)));
      put(`meetings/${L9}/transcript.json`, JSON.stringify([{ start: 0, end: 1, speaker: 'Speaker 1', text: 'OLDER COPY' }]));
      const newer = JSON.stringify([{ start: 0, end: 1, speaker: 'Speaker 1', text: 'NEWER COPY' }]);
      duringDownload.set(`meetings/${L9}/transcript.json`, () =>
        fs.writeFileSync(path.join(meetingDir(L9), 'transcript.json'), newer),
      );
      await api(base4, 'GET', `/api/meetings/${L9}`);
      duringDownload.clear();
      check(
        'a restore never replaces a file written meanwhile',
        fs.readFileSync(path.join(meetingDir(L9), 'transcript.json'), 'utf8') === newer,
        fs.readFileSync(path.join(meetingDir(L9), 'transcript.json'), 'utf8').slice(0, 60),
      );

      /* ---- a resume takes the bucket's stage and documents ---- */
      const stale = { heartbeatAt: minutesAgo(10), runOwner: OTHER };
      const STALE_SPEAKERS = SPEAKERS.map((sp) => (sp.speakerId === 'Speaker 2' ? { ...sp, name: 'Shirley Stale' } : sp));
      const statusesOf = (id) => metaHistory.get(`meetings/${id}/meta.json`) ?? [];
      const callsSince = (n) => requests.slice(n).map(stageOfRequest);

      // Here "transcribing"; there "identifying", with the transcript.
      const I1 = '2026-12-02-adopt001';
      seedMeeting(I1, { status: 'transcribing', runId: 'run-i1' }, { 'audio.pcm': ONE_SECOND });
      put(`meetings/${I1}/meta.json`, JSON.stringify({ ...metaOf(I1), status: 'identifying', ...stale }));
      put(`meetings/${I1}/transcript.json`, JSON.stringify(TRANSCRIPT));
      put(`meetings/${I1}/audio.wav`, Buffer.alloc(44 + 32_000));
      metaHistory.delete(`meetings/${I1}/meta.json`);
      sdk = pipelineSdk({ speakers: 'unsure' });
      const nI1 = requests.length;
      await api(base4, 'GET', `/api/meetings/${I1}`);
      await until(() => stored(I1).status === 'awaiting_speakers');
      check(
        "a resume takes the bucket's stage: no transcription when the bucket has the transcript",
        callsSince(nI1).join() === 'identify' && stored(I1).status === 'awaiting_speakers',
        `${callsSince(nI1).join() || 'no calls'} -> ${stored(I1).status}`,
      );
      check(
        "and the bucket's meta.json never goes back to an earlier stage",
        statusesOf(I1).length > 0 && !statusesOf(I1).includes('transcribing'),
        statusesOf(I1).join(' > '),
      );

      // Here "identifying" with names from before a person corrected them;
      // there "drafting" with the corrected ones.
      const I2 = '2026-12-02-adopt002';
      seedMeeting(I2, { status: 'identifying', runId: 'run-i2' }, { 'transcript.json': TRANSCRIPT, 'speakers.json': STALE_SPEAKERS });
      put(`meetings/${I2}/meta.json`, JSON.stringify({ ...metaOf(I2), status: 'drafting', ...stale }));
      put(`meetings/${I2}/transcript.json`, JSON.stringify(TRANSCRIPT));
      put(`meetings/${I2}/speakers.json`, JSON.stringify(SPEAKERS));
      metaHistory.delete(`meetings/${I2}/meta.json`);
      sdk = pipelineSdk();
      const nI2 = requests.length;
      await api(base4, 'GET', `/api/meetings/${I2}`);
      await until(() => stored(I2).status === 'complete');
      const draftI2 = requests[nI2]?.contents[0].parts[0].text ?? '';
      check(
        'resuming at drafting drafts only, with the corrected names',
        callsSince(nI2).join() === 'minutes' && draftI2.includes('Cheryl Lau: ZEBRA-BRAVO') && !draftI2.includes('Shirley Stale'),
        callsSince(nI2).join() || 'no calls',
      );
      check(
        'and meta.json in the bucket stays at drafting or later',
        statusesOf(I2).length > 0 && statusesOf(I2).every((st) => ['drafting', 'complete'].includes(st)),
        statusesOf(I2).join(' > '),
      );

      // Already resumed once: give up at the bucket's stage.
      const I3 = '2026-12-02-adopt003';
      seedMeeting(I3, { status: 'transcribing', runId: 'run-i3', autoResumes: 0 }, { 'audio.pcm': ONE_SECOND });
      put(`meetings/${I3}/meta.json`, JSON.stringify({ ...metaOf(I3), status: 'drafting', autoResumes: 1, ...stale }));
      put(`meetings/${I3}/transcript.json`, JSON.stringify(TRANSCRIPT));
      put(`meetings/${I3}/speakers.json`, JSON.stringify(SPEAKERS));
      const nI3 = requests.length;
      await api(base4, 'GET', `/api/meetings/${I3}`);
      await until(() => stored(I3).status === 'failed');
      check(
        "giving up records the bucket's stage",
        stored(I3).failedStage === 'drafting' && stored(I3).failedReason === 'interrupted' && requests.length === nI3,
        `${stored(I3).failedStage}/${stored(I3).failedReason}, ${requests.length - nI3} call(s)`,
      );

      // The bucket has no minutes for this run; the old ones here must go.
      const I4 = '2026-12-02-adopt004';
      seedMeeting(I4, { status: 'identifying', runId: 'run-i4' }, {
        'transcript.json': TRANSCRIPT,
        'speakers.json': SPEAKERS,
        'minutes.json': MINUTES,
        'minutes.md': '# STALE MINUTES',
      });
      put(`meetings/${I4}/meta.json`, JSON.stringify({ ...metaOf(I4), status: 'drafting', ...stale }));
      put(`meetings/${I4}/transcript.json`, JSON.stringify(TRANSCRIPT));
      put(`meetings/${I4}/speakers.json`, JSON.stringify(SPEAKERS));
      let minutesAtDraft = null;
      sdk = () => {
        minutesAtDraft = fs.existsSync(path.join(meetingDir(I4), 'minutes.md'));
        throw new ApiError({ status: 400, message: 'model says no' });
      };
      await api(base4, 'GET', `/api/meetings/${I4}`);
      await until(() => stored(I4).status === 'failed' || stored(I4).status === 'complete');
      check(
        'a document the bucket does not have is removed here',
        minutesAtDraft === false && stored(I4).status === 'failed' && !fs.existsSync(path.join(meetingDir(I4), 'minutes.md')),
        `minutes here at the draft: ${minutesAtDraft}; ${stored(I4).status}`,
      );

      // The saved work cannot be fetched.
      const I5 = '2026-12-02-adopt005';
      const STALE_TRANSCRIPT = [{ start: 0, end: 4, speaker: 'Speaker 1', text: 'STALE-TRANSCRIPT' }];
      seedMeeting(I5, { status: 'identifying', runId: 'run-i5' }, { 'transcript.json': STALE_TRANSCRIPT, 'speakers.json': STALE_SPEAKERS });
      put(`meetings/${I5}/meta.json`, JSON.stringify({ ...metaOf(I5), status: 'drafting', ...stale }));
      put(`meetings/${I5}/transcript.json`, JSON.stringify(TRANSCRIPT));
      put(`meetings/${I5}/speakers.json`, JSON.stringify(SPEAKERS));
      // Once only: trying again would work, but this run must not.
      failDownloadOnce.add(`meetings/${I5}/speakers.json`);
      saveContents.length = 0;
      sdk = pipelineSdk();
      const nI5 = requests.length;
      await api(base4, 'GET', `/api/meetings/${I5}`);
      await until(() => stored(I5).status === 'failed');
      await sleep(50);
      failDownloadOnce.clear();
      const staleArchived = saveContents
        .filter((c) => c.name.startsWith(`meetings/${I5}/`) && /STALE|Shirley/.test(c.text))
        .map((c) => c.name.split('/').pop());
      check(
        'a failed fetch fails at that stage with nothing sent',
        stored(I5).failedStage === 'drafting' && /could not be loaded/.test(stored(I5).error) && requests.length === nI5,
        `${stored(I5).failedStage}: ${stored(I5).error}; ${requests.length - nI5} call(s)`,
      );
      check(
        'removes the stale copies here, and does not archive them over the saved work',
        !(fs.existsSync(path.join(meetingDir(I5), 'speakers.json')) && fs.readFileSync(path.join(meetingDir(I5), 'speakers.json'), 'utf8').includes('Shirley')) &&
          !fs.readFileSync(path.join(meetingDir(I5), 'transcript.json'), 'utf8').includes('STALE') &&
          bucket.get(`meetings/${I5}/speakers.json`).toString().includes('Cheryl Lau') &&
          bucket.get(`meetings/${I5}/transcript.json`).toString().includes('ZEBRA') &&
          staleArchived.length === 0,
        `stale copies archived: ${staleArchived.join(', ') || 'none'}`,
      );

      /* ---- drafting on a cold instance (#5) ---- */
      // Reported: boot restored only meta.json, so a resumed draft found no
      // transcript and failed with "the transcript is empty", although the
      // bucket had it. Each case below starts with nothing here but meta.json.
      const COLD_TRANSCRIPT = [
        { start: 0, end: 4, speaker: 'Speaker 1', text: 'COLDFIVE-ALPHA we open the meeting' },
        { start: 5, end: 9, speaker: 'Speaker 2', text: 'COLDFIVE-BRAVO the budget is late' },
      ];
      const coldDraft = (id, status, extra = {}, { bucketMeta = true } = {}) => {
        stalled(id, { status, runId: `run-${id.slice(-4)}`, ...extra });
        put(`meetings/${id}/transcript.json`, JSON.stringify(COLD_TRANSCRIPT));
        put(`meetings/${id}/speakers.json`, JSON.stringify(SPEAKERS));
        // Only the meeting index here, as after a cold start.
        seedMeeting(id, stored(id));
        if (!bucketMeta) {
          // Never archived: as Cloud Storage sees it, no generation either.
          bucket.delete(`meetings/${id}/meta.json`);
          generations.delete(`meetings/${id}/meta.json`);
        }
        return requests.length;
      };
      const draftedFrom = (n) => requests.slice(n).filter((r) => JSON.stringify(r.contents).includes('COLDFIVE'));
      const draftText = (n) => draftedFrom(n)[0]?.contents[0].parts[0].text ?? '';
      const onlyMetaHere = (id) => fs.readdirSync(meetingDir(id)).join();

      // Opened (GET): the bucket and this copy both say drafting, the lease is
      // another instance's and stale.
      const D1 = '2026-12-05-colddrf1';
      sdk = pipelineSdk();
      const nD1 = coldDraft(D1, 'drafting', stale);
      const hereD1 = onlyMetaHere(D1);
      await api(base4, 'GET', `/api/meetings/${D1}`);
      await until(() => ['complete', 'failed'].includes(stored(D1).status));
      check(
        'a draft interrupted on another instance resumes when opened on a cold one (#5)',
        hereD1 === 'meta.json' &&
          stored(D1).status === 'complete' &&
          !stored(D1).error &&
          callsSince(nD1).join() === 'minutes' &&
          draftText(nD1).includes('Cheryl Lau: COLDFIVE-BRAVO'),
        `here before: ${hereD1}; ${stored(D1).status} ${stored(D1).error ?? ''}; calls ${callsSince(nD1).join() || 'none'}`,
      );

      // No meta.json in the bucket, so nothing is adopted and resumeIfStalled
      // fetches nothing; and the open's own restore of the transcript fails.
      // Only runDrafting's restore can bring it.
      const D2 = '2026-12-05-colddrf2';
      const nD2 = coldDraft(D2, 'drafting', stale, { bucketMeta: false });
      failDownloadOnce.add(`meetings/${D2}/transcript.json`);
      await api(base4, 'GET', `/api/meetings/${D2}`);
      await until(() => ['complete', 'failed'].includes(metaOf(D2).status));
      failDownloadOnce.clear();
      check(
        'a resumed draft fetches the transcript itself when nothing else did (#5)',
        metaOf(D2).status === 'complete' &&
          !metaOf(D2).error &&
          callsSince(nD2).join() === 'minutes' &&
          draftText(nD2).includes('Cheryl Lau: COLDFIVE-BRAVO'),
        `${metaOf(D2).status} ${metaOf(D2).error ?? ''}; calls ${callsSince(nD2).join() || 'none'}`,
      );

      // Redraft, asked for by a person, on an instance that has not opened it.
      const D3 = '2026-12-05-colddrf3';
      const nD3 = coldDraft(D3, 'complete');
      put(`meetings/${D3}/minutes.json`, JSON.stringify({ minutes: MINUTES, markdown: '# earlier' }));
      put(`meetings/${D3}/minutes.md`, '# earlier');
      const r3 = await api(base4, 'POST', `/api/meetings/${D3}/minutes/regenerate`);
      await until(() => stored(D3).status !== 'drafting' && callsSince(nD3).length > 0);
      check(
        'a redraft on a cold instance drafts from the saved transcript and names (#5)',
        r3.status === 200 &&
          stored(D3).status === 'complete' &&
          !stored(D3).error &&
          callsSince(nD3).join() === 'minutes' &&
          draftText(nD3).includes('Cheryl Lau: COLDFIVE-BRAVO'),
        `${r3.status} ${JSON.stringify(r3.body)}; ${stored(D3).status} ${stored(D3).error ?? ''}; calls ${callsSince(nD3).join() || 'none'}`,
      );

      // Names confirmed on an instance that has not opened the meeting.
      const D4 = '2026-12-05-colddrf4';
      const nD4 = coldDraft(D4, 'awaiting_speakers');
      const r4 = await api(base4, 'PUT', `/api/meetings/${D4}/speakers`, {
        speakers: [{ speakerId: 'Speaker 2', name: 'Cheryl Lau-Chan' }],
      });
      await until(() => ['complete', 'failed'].includes(stored(D4).status));
      check(
        'confirming names on a cold instance drafts with them (#5)',
        r4.status === 200 &&
          stored(D4).status === 'complete' &&
          !stored(D4).error &&
          callsSince(nD4).join() === 'minutes' &&
          draftText(nD4).includes('Cheryl Lau-Chan: COLDFIVE-BRAVO'),
        `${r4.status} ${JSON.stringify(r4.body)?.slice(0, 120)}; ${stored(D4).status} ${stored(D4).error ?? ''}; calls ${callsSince(nD4).join() || 'none'}`,
      );

      // meta.json goes up last.
      const L10 = '2026-12-02-archive1';
      seedMeeting(L10, { status: 'complete' }, {
        'transcript.json': TRANSCRIPT,
        'speakers.json': SPEAKERS,
        'minutes.json': { minutes: MINUTES, markdown: '# m' },
        'minutes.md': '# m',
        'usage.jsonl': '',
      });
      const slow10 = deferred();
      sdk = () => slow10.promise;
      saveLog.length = 0;
      const n10 = requests.length;
      await api(base4, 'POST', `/api/meetings/${L10}/minutes/regenerate`);
      const order = saveLog.filter((n) => n.startsWith(`meetings/${L10}/`)).map((n) => n.split('/').pop());
      const metaAt = order.indexOf('meta.json');
      check(
        'meta.json is archived after every other document',
        metaAt > 0 && ['transcript.json', 'speakers.json', 'minutes.json', 'minutes.md'].every((d) => order.indexOf(d) > -1 && order.indexOf(d) < metaAt),
        order.join(', '),
      );
      await until(() => requests.length > n10);
      slow10.resolve(pipelineSdk()(requests[n10]));
      await until(() => stored(L10).status === 'complete');

      // The single-pass upload sends the bytes it was told to, however the file grows.
      const UP = '2026-12-02-upload01';
      fs.mkdirSync(meetingDir(UP), { recursive: true });
      const pcmFile = path.join(meetingDir(UP), 'audio.pcm');
      fs.writeFileSync(pcmFile, Buffer.alloc(200_000, 7));
      duringUpload.set(`meetings/${UP}/audio.wav`, () => fs.appendFileSync(pcmFile, Buffer.alloc(100_000, 9)));
      await gcs.uploadAudioFromFile(UP, pcmFile, 200_000);
      duringUpload.clear();
      const uploaded = bucket.get(`meetings/${UP}/audio.wav`);
      check(
        'the upload sends only the bytes it reserved for, even as the recording grows',
        fs.statSync(pcmFile).size === 300_000 &&
          uploaded?.length === 44 + 200_000 &&
          uploaded.readUInt32LE(40) === 200_000 &&
          !uploaded.subarray(44).includes(9),
        `${uploaded?.length} bytes uploaded of a ${fs.statSync(pcmFile).size}-byte file`,
      );

      // The case as reported (#5): a cold start, where boot restores only the
      // meeting index and its stall scan resumes the draft -- nobody opens it.
      const D5 = '2026-12-05-colddrf5';
      stalled(D5, { status: 'drafting', runId: 'run-drf5', ...stale });
      put(`meetings/${D5}/transcript.json`, JSON.stringify(COLD_TRANSCRIPT));
      put(`meetings/${D5}/speakers.json`, JSON.stringify(SPEAKERS));
      sdk = pipelineSdk();
      const nD5 = requests.length;
      await coldStart();
      await until(() => ['complete', 'failed'].includes(stored(D5).status));
      check(
        'after a cold start the boot scan resumes the draft with the bucket transcript (#5)',
        stored(D5).status === 'complete' &&
          !stored(D5).error &&
          draftedFrom(nD5).length === 1 &&
          !requests.slice(nD5).some((r) => JSON.stringify(r.contents).includes(`meetings/${D5}/audio`)) &&
          draftedFrom(nD5).every((r) => stageOfRequest(r) === 'minutes') &&
          draftText(nD5).includes('Cheryl Lau: COLDFIVE-BRAVO'),
        `${stored(D5).status} ${stored(D5).error ?? ''}; ${draftedFrom(nD5).map(stageOfRequest).join() || 'no calls'} for this meeting`,
      );

      /* ---- a deleted meeting stays deleted (#9) ---- */
      section('10b. A deleted meeting stays deleted (#9)');
      {
        Object.assign(config.run, DEFAULT_RUN);
        sdk = pipelineSdk();
        const baseD = await coldStart();
        const objectsOf = (id) => [...bucket.keys()].filter((n) => n.startsWith(`meetings/${id}/`));
        const shortNames = (id) => objectsOf(id).map((n) => n.slice(`meetings/${id}/`.length)).join(', ');
        const listed = async (base, ids) => {
          const r = await api(base, 'GET', '/api/meetings');
          return (r.body ?? []).map((m) => m.id).filter((id) => ids.includes(id));
        };
        const mentions = (n, marker) => requests.slice(n).filter((r) => JSON.stringify(r.contents).includes(marker));
        /** A meeting archived whole in the bucket, as another instance left it. */
        const archivedMeeting = (id, marker, extra = {}) => {
          stalled(id, { status: 'complete', ...extra });
          const transcript = TRANSCRIPT.map((s) => ({ ...s, text: `${marker} ${s.text}` }));
          put(`meetings/${id}/transcript.json`, JSON.stringify(transcript));
          put(`meetings/${id}/speakers.json`, JSON.stringify(SPEAKERS));
          put(`meetings/${id}/minutes.json`, JSON.stringify(MINUTES));
          put(`meetings/${id}/minutes.md`, '# minutes');
          put(`meetings/${id}/usage.jsonl`, '');
          put(`meetings/${id}/transcript-pieces/01.json`, '{}');
          put(`meetings/${id}/pieces/01.audio.wav`, Buffer.alloc(44));
        };

        // 1. The report: a finished meeting opened and deleted.
        const X1 = '2026-12-05-deleted1';
        archivedMeeting(X1, 'DELETED-ONE');
        await api(baseD, 'GET', `/api/meetings/${X1}`);
        const del1 = await api(baseD, 'DELETE', `/api/meetings/${X1}`);
        check(
          'deleting a meeting removes all of its objects from the bucket (#9)',
          del1.status === 200 && objectsOf(X1).length === 0,
          `${del1.status}; left: ${shortNames(X1) || 'none'}`,
        );

        // 2. Opened again on the same instance (a stale tab still polling it, a
        //    download link): GET restores whatever the bucket still has.
        const X2 = '2026-12-05-deleted2';
        archivedMeeting(X2, 'DELETED-TWO');
        await api(baseD, 'GET', `/api/meetings/${X2}`);
        await api(baseD, 'DELETE', `/api/meetings/${X2}`);
        const again2 = await api(baseD, 'GET', `/api/meetings/${X2}`);
        const md2 = await api(baseD, 'GET', `/api/meetings/${X2}/minutes.md`);
        const listed2 = (await listed(baseD, [X2])).length > 0;
        check(
          'opening a deleted meeting does not bring it back on a warm instance (#9)',
          again2.status === 404 && md2.status === 404 && !listed2,
          `GET ${again2.status} (${again2.body?.meta?.status ?? again2.body?.error}), minutes.md ${md2.status}, ` +
            `listed: ${listed2}, local meta.json: ${fs.existsSync(path.join(meetingDir(X2), 'meta.json'))}`,
        );

        // 3. Deleted mid-pipeline while another instance held its lease; that
        //    instance is then lost, and its lease goes stale.
        const X3 = '2026-12-05-deleted3';
        archivedMeeting(X3, 'DELETED-THREE', {
          status: 'identifying', runId: 'run-del3', heartbeatAt: minutesAgo(0), runOwner: OTHER,
        });
        await api(baseD, 'GET', `/api/meetings/${X3}`);
        await sleep(100);
        const del3 = await api(baseD, 'DELETE', `/api/meetings/${X3}`);
        const metaName3 = `meetings/${X3}/meta.json`;
        // Only what is still there goes stale: nothing is put back.
        if (bucket.has(metaName3)) put(metaName3, JSON.stringify({ ...stored(X3), heartbeatAt: minutesAgo(10) }));

        // 4. Deleted while this instance is drafting it, the model call in flight.
        const X4 = '2026-12-05-deleted4';
        seedMeeting(X4, { status: 'complete' }, {
          'transcript.json': TRANSCRIPT.map((s) => ({ ...s, text: `DELETED-FOUR ${s.text}` })),
          'speakers.json': SPEAKERS,
          'minutes.json': MINUTES,
          'minutes.md': '# m',
          'usage.jsonl': '',
        });
        Object.assign(config.run, { heartbeatSeconds: 0.05 });
        const slow4 = deferred();
        sdk = () => slow4.promise;
        const n4 = requests.length;
        const regen4 = await api(baseD, 'POST', `/api/meetings/${X4}/minutes/regenerate`);
        await until(() => requests.length > n4);
        const del4 = await api(baseD, 'DELETE', `/api/meetings/${X4}`);
        const saves4 = saveLog.length;
        await sleep(200); // heartbeats due meanwhile
        slow4.resolve(pipelineSdk()(requests[n4]));
        await sleep(500);
        const late4 = saveLog.slice(saves4).filter((n) => n.startsWith(`meetings/${X4}/`));
        const listed4 = (await listed(baseD, [X4])).length > 0;
        const meta4 = path.join(meetingDir(X4), 'meta.json');
        check(
          'a draft that finishes after the delete does not bring the meeting back (#9)',
          regen4.status === 200 && del4.status === 200 && !fs.existsSync(meetingDir(X4)) && late4.length === 0 && !listed4,
          `local folder: ${fs.existsSync(meetingDir(X4)) ? `back, ${fs.existsSync(meta4) ? `meta ${metaOf(X4).status}, error ${JSON.stringify(metaOf(X4).error?.slice(0, 40))}` : 'no meta'}` : 'gone'}; ` +
            `written to the bucket after the delete: ${late4.map((n) => n.split('/').pop()).join(', ') || 'nothing'}; ` +
            `listed: ${listed4}`,
        );
        Object.assign(config.run, DEFAULT_RUN);

        // 5. Deleted while this instance is uploading the recording for its
        //    transcription.
        const X5 = '2026-12-05-deleted5';
        seedMeeting(X5, { status: 'recording', source: 'mic' }, { 'audio.pcm': ONE_SECOND });
        sdk = pipelineSdk();
        let n5 = null;
        let del5 = null;
        duringUpload.set(`meetings/${X5}/audio.wav`, async () => {
          del5 = await api(baseD, 'DELETE', `/api/meetings/${X5}`);
          n5 = requests.length;
        });
        const stop5 = await api(baseD, 'POST', `/api/meetings/${X5}/stop`);
        await until(() => n5 !== null);
        await sleep(500);
        duringUpload.clear();
        const paid5 = requests
          .slice(n5 ?? requests.length)
          .filter((r) => JSON.stringify(r.contents).includes(`meetings/${X5}/`));
        check(
          'an upload in flight when the meeting is deleted leaves no recording in the bucket (#9)',
          stop5.status === 200 && del5?.status === 200 && !bucket.has(`meetings/${X5}/audio.wav`),
          `stop ${stop5.status}, delete ${del5?.status}; left: ${shortNames(X5) || 'none'}`,
        );
        check(
          'nothing is paid for a meeting after it is deleted (#9)',
          paid5.length === 0,
          `${paid5.length} model call(s) after the delete: ${paid5.map(stageOfRequest).join(', ') || 'none'}`,
        );

        // The next cold start: the index restore, then the boot scan's resumes.
        sdk = pipelineSdk();
        const n6 = requests.length;
        const base6 = await coldStart();
        await until(() => mentions(n6, 'DELETED-THREE').length > 0, 1_500);
        await sleep(300);
        const back = await listed(base6, [X1, X2, X3, X4, X5]);
        check(
          'after a cold start no deleted meeting is back in the list (#9)',
          back.length === 0,
          back.map((id) => `${id.slice(-8)} (${stored(id)?.status})`).join(', ') || 'none',
        );
        check(
          'after a cold start a meeting deleted mid-pipeline is not resumed and paid for (#9)',
          del3.status === 200 && mentions(n6, 'DELETED-THREE').length === 0,
          `${mentions(n6, 'DELETED-THREE').map(stageOfRequest).join(', ') || 'no'} model call(s) for it`,
        );

        /* -- the delete itself, and what can still arrive after it -- */
        const forMeeting = (n, id) => requests.slice(n).filter((r) => JSON.stringify(r.contents).includes(`meetings/${id}/`));
        const hasLocal = (id) => fs.existsSync(meetingDir(id));
        sdk = pipelineSdk();

        // 6. The bucket does not take the tombstone: the meeting is kept whole,
        //    and can be deleted once the bucket answers.
        const X6 = '2026-12-05-deltomb1';
        archivedMeeting(X6, 'KEPT-SIX');
        await api(base6, 'GET', `/api/meetings/${X6}`);
        const before6 = shortNames(X6);
        failSave.add(`deleted/${X6}`);
        const del6 = await api(base6, 'DELETE', `/api/meetings/${X6}`);
        failSave.clear();
        const get6 = await api(base6, 'GET', `/api/meetings/${X6}`);
        const listed6 = (await listed(base6, [X6])).length > 0;
        const marked6 = store.isDeleted(X6);
        check(
          'a delete whose tombstone the bucket refuses is a 503 { error }, and the meeting is kept (#9)',
          del6.status === 503 &&
            typeof del6.body?.error === 'string' &&
            del6.body.error.length > 0 &&
            fs.existsSync(path.join(meetingDir(X6), 'meta.json')) &&
            get6.status === 200 &&
            listed6 &&
            shortNames(X6) === before6 &&
            !bucket.has(`deleted/${X6}`) &&
            !marked6,
          `delete ${del6.status} ${JSON.stringify(del6.body)}; GET ${get6.status}; listed ${listed6}; ` +
            `marked deleted ${marked6}; bucket ${shortNames(X6) === before6 ? 'intact' : `now ${shortNames(X6)}`}`,
        );
        const again6 = await api(base6, 'DELETE', `/api/meetings/${X6}`);
        const after6 = await api(base6, 'GET', `/api/meetings/${X6}`);
        check(
          'and deleting it again once the bucket answers works (#9)',
          again6.status === 200 && after6.status === 404 && !hasLocal(X6) && objectsOf(X6).length === 0 && bucket.has(`deleted/${X6}`),
          `delete ${again6.status}, GET ${after6.status}; local ${hasLocal(X6)}; left: ${shortNames(X6) || 'none'}`,
        );

        // 7. No bucket at all: the local delete is the whole of it.
        const X7 = '2026-12-05-delnobk1';
        let del7;
        let get7;
        let listed7;
        config.gcsBucket = undefined;
        try {
          seedMeeting(X7, { status: 'complete' }, { 'transcript.json': TRANSCRIPT, 'minutes.md': '# m' });
          del7 = await api(base6, 'DELETE', `/api/meetings/${X7}`);
          get7 = await api(base6, 'GET', `/api/meetings/${X7}`);
          listed7 = (await listed(base6, [X7])).length > 0;
        } finally {
          config.gcsBucket = 'NOT A REAL BUCKET';
        }
        check(
          'with no bucket configured, a delete still removes the meeting (#9)',
          del7.status === 200 && !hasLocal(X7) && get7.status === 404 && !listed7 && !bucket.has(`deleted/${X7}`),
          `delete ${del7.status} ${JSON.stringify(del7.body)}; GET ${get7.status}; local ${hasLocal(X7)}; listed ${listed7}`,
        );

        // 8. Transcribed in pieces: the first piece's answer arrives after the
        //    delete, and its piece is then saved.
        const X8 = '2026-12-05-delpiec1';
        const realPiece = config.transcribePieceSeconds;
        config.transcribePieceSeconds = 60;
        const hold8 = deferred();
        let held8 = null;
        let del8 = null;
        let stop8 = null;
        try {
          seedMeeting(X8, { status: 'recording', source: 'mic' }, { 'audio.pcm': Buffer.alloc(130 * 32_000) });
          sdk = (req, i) => {
            if (held8 === null && stageOfRequest(req) === 'transcribe' && JSON.stringify(req.contents).includes(`meetings/${X8}/pieces/`)) {
              held8 = i;
              return hold8.promise;
            }
            return pipelineSdk()(req);
          };
          stop8 = await api(base6, 'POST', `/api/meetings/${X8}/stop`);
          await until(() => held8 !== null, 5_000);
          del8 = await api(base6, 'DELETE', `/api/meetings/${X8}`);
          hold8.resolve(ok200(JSON.stringify({ segments: TRANSCRIPT }), usage(1_000, 200)));
          await sleep(500);
        } finally {
          config.transcribePieceSeconds = realPiece;
          sdk = pipelineSdk();
        }
        const paid8 = held8 === null ? [] : forMeeting(held8 + 1, X8);
        check(
          'a transcript piece finished after the delete brings back neither the folder nor a bucket object (#9)',
          stop8?.status === 200 && held8 !== null && del8?.status === 200 && !hasLocal(X8) && objectsOf(X8).length === 0,
          `stop ${stop8?.status}, piece held ${held8 !== null}, delete ${del8?.status}; ` +
            `local ${hasLocal(X8) ? fs.readdirSync(meetingDir(X8)).join(',') : 'gone'}; left: ${shortNames(X8) || 'none'}`,
        );
        check('and the next piece is not paid for (#9)', paid8.length === 0, `${paid8.length} call(s) after the delete`);
        // Each writer refuses on its own, whoever calls it.
        const local8 = await settled(store.writeTranscriptPiece(X8, '02', '{"segments":[]}'));
        const remote8 = await settled(gcs.saveTranscriptPiece(X8, '02', '{"segments":[]}'));
        check(
          'a piece saved for a deleted meeting is refused here and in the bucket (#9)',
          local8.error !== undefined && remote8.error !== undefined && !hasLocal(X8) && objectsOf(X8).length === 0,
          `here ${local8.error?.name ?? 'saved'}, bucket ${remote8.error?.name ?? 'saved'}; local ${hasLocal(X8)}; left: ${shortNames(X8) || 'none'}`,
        );

        // 9. Deleted on another instance: this one still has its copy.
        const X9 = '2026-12-05-delelse1';
        seedMeeting(X9, { status: 'complete' }, { 'transcript.json': TRANSCRIPT });
        put(`meetings/${X9}/meta.json`, JSON.stringify(metaOf(X9)));
        put(`meetings/${X9}/transcript.json`, JSON.stringify(TRANSCRIPT));
        put(`deleted/${X9}`, JSON.stringify({ deletedAt: new Date().toISOString() }));
        const get9 = await api(base6, 'GET', `/api/meetings/${X9}`);
        const listed9 = (await listed(base6, [X9])).length > 0;
        check(
          'opening a meeting deleted on another instance is a 404, and the copy here goes (#9)',
          get9.status === 404 && !hasLocal(X9) && !listed9,
          `GET ${get9.status} ${get9.body?.meta?.status ?? get9.body?.error ?? ''}; local ${hasLocal(X9)}; listed ${listed9}`,
        );

        // 10. Paid calls retry: deleted while one waits to retry.
        const X10 = '2026-12-05-delretr1';
        seedMeeting(X10, { status: 'complete' });
        let attempts10 = 0;
        let del10 = null;
        const backoffs10 = backoffs.length;
        sdk = () => {
          attempts10++;
          if (attempts10 === 1) throw new ApiError({ status: 503, message: 'overloaded' });
          return okText();
        };
        onBackoff = async () => {
          onBackoff = null;
          del10 = await api(base6, 'DELETE', `/api/meetings/${X10}`);
        };
        const n10r = requests.length;
        const call10 = await settled(textCall(X10));
        onBackoff = null;
        sdk = pipelineSdk();
        check(
          'a call that failed and is waiting to retry is not retried once the meeting is deleted (#9)',
          del10?.status === 200 &&
            backoffs.length === backoffs10 + 1 &&
            requests.length - n10r === 1 &&
            attempts10 === 1 &&
            call10.error?.name === 'MeetingDeleted',
          `delete ${del10?.status}; ${requests.length - n10r} attempt(s); ${call10.error ? `${call10.error.name}: ${call10.error.message}` : `answered ${call10.value}`}`,
        );

        // 11. A cold start finds a tombstone and the meeting's objects, which an
        //     instance that did not know of the delete wrote afterwards.
        //     One was mid-draft, the other finished: nothing resumes it.
        const X11 = '2026-12-05-delcold1';
        const X12 = '2026-12-05-delcold2';
        archivedMeeting(X11, 'TOMBSTONED-ELEVEN', { status: 'drafting', runId: 'run-delcold1' });
        archivedMeeting(X12, 'TOMBSTONED-TWELVE');
        for (const id of [X11, X12]) put(`deleted/${id}`, JSON.stringify({ deletedAt: new Date().toISOString() }));
        const n11 = requests.length;
        const base11 = await coldStart();
        await until(() => objectsOf(X11).length === 0 && objectsOf(X12).length === 0, 2_000);
        await sleep(300);
        const listed11 = await listed(base11, [X11, X12]);
        const paid11 = [...mentions(n11, 'TOMBSTONED-ELEVEN'), ...forMeeting(n11, X11)];
        check(
          'a cold start with a tombstone neither lists nor resumes the meeting, and pays nothing for it (#9)',
          listed11.length === 0 && !hasLocal(X11) && !hasLocal(X12) && paid11.length === 0 && store.isDeleted(X11) && store.isDeleted(X12),
          `listed ${listed11.map((id) => id.slice(-8)).join(', ') || 'none'}; local ${hasLocal(X11)}/${hasLocal(X12)}; ` +
            `${paid11.length} model call(s); marked deleted ${store.isDeleted(X11)}/${store.isDeleted(X12)}`,
        );
        check(
          'and removes the objects left behind, keeping the tombstone (#9)',
          objectsOf(X11).length === 0 && objectsOf(X12).length === 0 && bucket.has(`deleted/${X11}`) && bucket.has(`deleted/${X12}`),
          `left: ${shortNames(X11) || 'none'} / ${shortNames(X12) || 'none'}; tombstones ${bucket.has(`deleted/${X11}`)}/${bucket.has(`deleted/${X12}`)}`,
        );

        /* -- Revision 2: `deleting` until the tombstone is confirmed, then `deleted` (#9) -- */
        const { STOPPED_FOR_DELETE } = await import('../dist/meeting-delete.js');
        const tombName = (id) => `deleted/${id}`;
        const metaObject = (id) => `meetings/${id}/meta.json`;
        const triedSaving = (n, name) => saveAttempts.slice(n).filter((s) => s === name).length;
        const unavailable = () => Object.assign(new Error('service unavailable'), { code: 503 });
        const marks = (id) => `deleting ${store.isDeleting(id)}, deleted ${store.isDeleted(id)}`;
        /** The bucket's meta.json of a meeting, or null when there is none. */
        const archivedOf = (id) => (bucket.has(metaObject(id)) ? stored(id) : null);
        const fullMeeting = {
          'transcript.json': TRANSCRIPT,
          'speakers.json': SPEAKERS,
          'minutes.json': MINUTES,
          'minutes.md': '# m',
          'usage.jsonl': '',
        };

        // R1. A redraft is waiting to retry a paid call when the delete starts.
        //     The tombstone's write hangs: a heartbeat's meta.json write already
        //     on its way lands, audio arrives, the retry comes due. Then the
        //     bucket refuses the tombstone.
        const R1 = '2026-12-05-delhold1';
        seedMeeting(R1, { status: 'complete' }, { ...fullMeeting, 'audio.pcm': ONE_SECOND });
        Object.assign(config.run, { heartbeatSeconds: 0.05 });
        const tombR1 = deferred();
        const metaR1 = deferred();
        let delR1 = null;
        let duringR1 = null;
        let paidFromR1 = null;
        let callsR1 = 0;
        sdk = (req) => {
          callsR1++;
          if (callsR1 === 1) throw new ApiError({ status: 503, message: 'overloaded' });
          return pipelineSdk()(req);
        };
        onBackoff = async () => {
          onBackoff = null;
          // A heartbeat's meta.json write, sent before the delete starts.
          const nMeta = saveAttempts.length;
          holdSave.set(metaObject(R1), metaR1.promise);
          await until(() => triedSaving(nMeta, metaObject(R1)) > 0);
          holdSave.delete(metaObject(R1));
          // The delete starts, and its tombstone write hangs.
          const nTomb = saveAttempts.length;
          holdSave.set(tombName(R1), tombR1.promise);
          delR1 = api(base11, 'DELETE', `/api/meetings/${R1}`);
          await until(() => triedSaving(nTomb, tombName(R1)) > 0);
          const marked = { deleting: store.isDeleting(R1), deleted: store.isDeleted(R1) };
          // Audio that arrives meanwhile is written.
          const appended = await settled(store.appendPcm(R1, Buffer.alloc(3_200, 7)));
          await store.closePcm(R1);
          // The heartbeat's write lands while the delete is being tried.
          const generationBefore = generation(metaObject(R1));
          metaR1.resolve();
          await until(() => generation(metaObject(R1)) > generationBefore);
          await sleep(50);
          duringR1 = { marked, appended, metaLanded: bucket.has(metaObject(R1)) };
          paidFromR1 = requests.length;
          // Returning lets the retry go ahead: it is refused.
        };
        const regenR1 = await api(base11, 'POST', `/api/meetings/${R1}/minutes/regenerate`);
        await until(() => paidFromR1 !== null, 5_000);
        await sleep(300);
        const paidR1 = paidFromR1 === null ? null : requests.length - paidFromR1;
        const statusWhileDeleting = metaOf(R1).status;
        holdSave.delete(tombName(R1));
        tombR1.reject(unavailable());
        const delR1Done = delR1 ? await delR1 : null;
        await until(() => metaOf(R1).status !== 'drafting' && archivedOf(R1)?.error === STOPPED_FOR_DELETE, 3_000);
        onBackoff = null;
        Object.assign(config.run, DEFAULT_RUN);
        sdk = pipelineSdk();
        const localR1 = metaOf(R1);
        const pcmR1 = fs.existsSync(path.join(meetingDir(R1), 'audio.pcm')) ? fs.statSync(path.join(meetingDir(R1), 'audio.pcm')).size : -1;
        check(
          'while the tombstone is being written the meeting is deleting, not deleted (#9)',
          duringR1?.marked.deleting === true && duringR1.marked.deleted === false,
          JSON.stringify(duringR1?.marked),
        );
        check(
          'a meta.json write already on its way that lands while deleting is left in the bucket (#9)',
          duringR1?.metaLanded === true,
          `meta.json in the bucket after it landed: ${duringR1?.metaLanded}`,
        );
        check(
          'a retry that comes due while deleting is not paid for (#9)',
          paidR1 === 0 && callsR1 === 1,
          `${paidR1} call(s) while deleting; ${callsR1} in all`,
        );
        check(
          'the refused work is not recorded until the delete has settled (#9)',
          statusWhileDeleting === 'drafting',
          `status while deleting: ${statusWhileDeleting}`,
        );
        check(
          'the bucket refusing the tombstone: 503, and the meeting is neither deleting nor deleted (#9)',
          regenR1.status === 200 && delR1Done?.status === 503 && !store.isDeleting(R1) && !store.isDeleted(R1) && bucket.has(metaObject(R1)),
          `regenerate ${regenR1.status}; delete ${delR1Done?.status} ${JSON.stringify(delR1Done?.body)}; ${marks(R1)}; meta.json in the bucket ${bucket.has(metaObject(R1))}`,
        );
        check(
          'the redraft refused meanwhile ends complete with STOPPED_FOR_DELETE, here and in the bucket (#9)',
          localR1.status === 'complete' &&
            localR1.error === STOPPED_FOR_DELETE &&
            archivedOf(R1)?.status === 'complete' &&
            archivedOf(R1)?.error === STOPPED_FOR_DELETE &&
            fs.existsSync(path.join(meetingDir(R1), 'minutes.json')),
          `here ${localR1.status} ${JSON.stringify(localR1.error)}; bucket ${archivedOf(R1)?.status} ${JSON.stringify(archivedOf(R1)?.error)}`,
        );
        check(
          'the recording here is intact, with the audio that arrived while deleting (#9)',
          duringR1?.appended.error === undefined && pcmR1 === ONE_SECOND.length + 3_200,
          `append ${duringR1?.appended.error?.name ?? 'ok'}; audio.pcm ${pcmR1} bytes`,
        );

        // R2. A change made while deleting, whose archive was refused, reaches
        //     the bucket once the delete fails. (There is no route that edits
        //     a meeting's title: the change is made as one would make it, and
        //     archived with the same writer the routes use.)
        const R2 = '2026-12-05-deltitl1';
        seedMeeting(R2, { status: 'complete', title: 'TITLE-BEFORE' }, fullMeeting);
        put(metaObject(R2), JSON.stringify(metaOf(R2)));
        const tombR2 = deferred();
        holdSave.set(tombName(R2), tombR2.promise);
        const nR2 = saveAttempts.length;
        const delR2p = api(base11, 'DELETE', `/api/meetings/${R2}`);
        await until(() => triedSaving(nR2, tombName(R2)) > 0);
        await store.patchMeta(R2, { title: 'TITLE-AFTER' });
        const archivedR2 = await settled(gcs.archiveMeta(R2, meetingDir(R2)));
        const titleWhileR2 = archivedOf(R2)?.title;
        holdSave.delete(tombName(R2));
        tombR2.reject(unavailable());
        const delR2 = await delR2p;
        await until(() => archivedOf(R2)?.title === 'TITLE-AFTER', 3_000);
        check(
          'an archive refused while deleting is not written then (#9)',
          archivedR2.error === undefined && archivedR2.value === undefined && titleWhileR2 === 'TITLE-BEFORE',
          `archiveMeta ${archivedR2.error ? archivedR2.error.name : `returned ${archivedR2.value}`}; bucket title ${titleWhileR2}`,
        );
        check(
          'and is made up for once the delete fails: the bucket has the new title (#9)',
          delR2.status === 503 && archivedOf(R2)?.title === 'TITLE-AFTER' && !store.deletedOrDeleting(R2),
          `delete ${delR2.status}; bucket title ${archivedOf(R2)?.title}; ${marks(R2)}`,
        );

        // R3. The tombstone's write reports a failure after the bucket took it.
        const R3 = '2026-12-05-deltime1';
        archivedMeeting(R3, 'TIMED-OUT-THREE');
        await api(base11, 'GET', `/api/meetings/${R3}`);
        saveThenFail.add(tombName(R3));
        const delR3 = await api(base11, 'DELETE', `/api/meetings/${R3}`);
        saveThenFail.clear();
        check(
          'a tombstone reported not written but in the bucket: 200, the meeting gone and its objects cleared (#9)',
          delR3.status === 200 && bucket.has(tombName(R3)) && !hasLocal(R3) && objectsOf(R3).length === 0 && store.isDeleted(R3),
          `delete ${delR3.status}; tombstone ${bucket.has(tombName(R3))}; local ${hasLocal(R3)}; left: ${shortNames(R3) || 'none'}; ${marks(R3)}`,
        );

        // R4. The write fails and the bucket cannot say whether it landed.
        const R4 = '2026-12-05-delnochk';
        archivedMeeting(R4, 'UNCHECKED-FOUR');
        await api(base11, 'GET', `/api/meetings/${R4}`);
        const beforeR4 = shortNames(R4);
        failSave.add(tombName(R4));
        failExists.add(tombName(R4));
        const delR4 = await api(base11, 'DELETE', `/api/meetings/${R4}`);
        failSave.clear();
        failExists.clear();
        check(
          'the tombstone write failing and the check for it failing too: 503, kept and unmarked (#9)',
          delR4.status === 503 &&
            fs.existsSync(path.join(meetingDir(R4), 'meta.json')) &&
            shortNames(R4) === beforeR4 &&
            !bucket.has(tombName(R4)) &&
            !store.deletedOrDeleting(R4),
          `delete ${delR4.status}; local meta ${fs.existsSync(path.join(meetingDir(R4), 'meta.json'))}; ` +
            `bucket ${shortNames(R4) === beforeR4 ? 'intact' : shortNames(R4)}; ${marks(R4)}`,
        );
        check(
          'and its answer does not say the meeting was kept: the bucket could not say whether the tombstone landed (#9)',
          typeof delR4.body?.error === 'string' && !/kept/.test(delR4.body.error) && /could not be deleted just now/.test(delR4.body.error),
          JSON.stringify(delR4.body),
        );
        check(
          'while a 503 for a tombstone the bucket confirms is not there still says the meeting was kept (#9)',
          /kept/.test(del6.body?.error ?? '') && /kept/.test(delR1Done?.body?.error ?? ''),
          `${JSON.stringify(del6.body)}; ${JSON.stringify(delR1Done?.body)}`,
        );

        // R4b. The tombstone lands but its write reports a failure, and the
        //      bucket cannot be asked whether it is there.
        const R4b = '2026-12-05-delnochb';
        archivedMeeting(R4b, 'UNCHECKED-FOUR-B');
        await api(base11, 'GET', `/api/meetings/${R4b}`);
        saveThenFail.add(tombName(R4b));
        failExists.add(tombName(R4b));
        let delR4b;
        try {
          delR4b = await api(base11, 'DELETE', `/api/meetings/${R4b}`);
        } finally {
          saveThenFail.clear();
          failExists.clear();
        }
        const landedR4b = bucket.has(tombName(R4b));
        check(
          'a tombstone that landed though its write failed, and cannot be checked: 503 that does not say kept (#9)',
          delR4b.status === 503 &&
            landedR4b &&
            typeof delR4b.body?.error === 'string' &&
            !/kept/.test(delR4b.body.error) &&
            /could not be deleted just now/.test(delR4b.body.error) &&
            !store.deletedOrDeleting(R4b),
          `delete ${delR4b.status} ${JSON.stringify(delR4b.body)}; tombstone ${landedR4b}; ${marks(R4b)}`,
        );
        // Finished, so no later restore finds it half deleted.
        await api(base11, 'DELETE', `/api/meetings/${R4b}`);

        // R4c. A redraft refused while that delete is tried: what it records
        //      promises nothing either.
        const R4c = '2026-12-05-delnochc';
        seedMeeting(R4c, { status: 'complete' }, fullMeeting);
        const tombR4c = deferred();
        let delR4c = null;
        let refusedR4c = false;
        let callsR4c = 0;
        sdk = (req) => {
          callsR4c++;
          if (callsR4c === 1) throw new ApiError({ status: 503, message: 'overloaded' });
          return pipelineSdk()(req);
        };
        onBackoff = async () => {
          onBackoff = null;
          const n = saveAttempts.length;
          holdSave.set(tombName(R4c), tombR4c.promise);
          delR4c = api(base11, 'DELETE', `/api/meetings/${R4c}`);
          await until(() => triedSaving(n, tombName(R4c)) > 0);
          refusedR4c = true;
        };
        let regenR4c;
        let delR4cDone = null;
        try {
          regenR4c = await api(base11, 'POST', `/api/meetings/${R4c}/minutes/regenerate`);
          await until(() => refusedR4c, 5_000);
          await sleep(150);
          failExists.add(tombName(R4c));
          holdSave.delete(tombName(R4c));
          tombR4c.reject(unavailable());
          delR4cDone = delR4c ? await delR4c : null;
        } finally {
          failExists.clear();
          holdSave.delete(tombName(R4c));
          onBackoff = null;
        }
        await until(() => metaOf(R4c).status !== 'drafting', 3_000);
        sdk = pipelineSdk();
        const localR4c = metaOf(R4c);
        check(
          'a redraft refused while an unconfirmed delete was tried records STOPPED_FOR_DELETE, which does not say kept (#9)',
          regenR4c.status === 200 &&
            delR4cDone?.status === 503 &&
            !/kept/.test(delR4cDone.body?.error ?? 'kept') &&
            localR4c.status === 'complete' &&
            localR4c.error === STOPPED_FOR_DELETE &&
            !/kept/.test(localR4c.error) &&
            !store.deletedOrDeleting(R4c),
          `regenerate ${regenR4c.status}; delete ${delR4cDone?.status} ${JSON.stringify(delR4cDone?.body)}; ` +
            `here ${localR4c.status} ${JSON.stringify(localR4c.error)}; ${marks(R4c)}`,
        );

        // R5. Two DELETEs of the same meeting at once share one attempt.
        const R5 = '2026-12-05-deltwin1';
        archivedMeeting(R5, 'TWICE-FIVE');
        await api(base11, 'GET', `/api/meetings/${R5}`);
        const tombR5 = deferred();
        holdSave.set(tombName(R5), tombR5.promise);
        const nR5 = saveAttempts.length;
        const firstR5 = api(base11, 'DELETE', `/api/meetings/${R5}`);
        await until(() => triedSaving(nR5, tombName(R5)) > 0);
        const secondR5 = api(base11, 'DELETE', `/api/meetings/${R5}`);
        await sleep(150);
        holdSave.delete(tombName(R5));
        tombR5.resolve();
        const [oneR5, twoR5] = await Promise.all([firstR5, secondR5]);
        check(
          'two DELETEs at once: one tombstone write, and the same answer for both (#9)',
          triedSaving(nR5, tombName(R5)) === 1 && oneR5.status === 200 && twoR5.status === 200 && store.isDeleted(R5),
          `${triedSaving(nR5, tombName(R5))} tombstone write(s); ${oneR5.status} and ${twoR5.status}; ${marks(R5)}`,
        );
        // Again once confirmed, with the bucket unable to write or answer.
        const nR5b = saveAttempts.length;
        failSave.add(tombName(R5));
        failExists.add(tombName(R5));
        const againR5 = await api(base11, 'DELETE', `/api/meetings/${R5}`);
        failSave.clear();
        failExists.clear();
        const getR5 = await api(base11, 'GET', `/api/meetings/${R5}`);
        check(
          'a DELETE of a meeting already deleted here is a 200 and writes nothing (#9)',
          againR5.status === 200 && triedSaving(nR5b, tombName(R5)) === 0 && store.isDeleted(R5) && getR5.status === 404 && bucket.has(tombName(R5)),
          `delete ${againR5.status} ${JSON.stringify(againR5.body)}; ${triedSaving(nR5b, tombName(R5))} tombstone write(s); ${marks(R5)}; GET ${getR5.status}`,
        );

        // R6. Which ids a DELETE acts on.
        const BAD = 'not-a-meeting';
        put(metaObject(BAD), JSON.stringify({ id: BAD, status: 'complete' }));
        const delBad = await api(base11, 'DELETE', `/api/meetings/${BAD}`);
        const badLeft = bucket.has(metaObject(BAD));
        bucket.delete(metaObject(BAD));
        check(
          'DELETE of an id that is not a meeting id: 404, nothing written or removed (#9)',
          delBad.status === 404 && !bucket.has(tombName(BAD)) && badLeft && !store.deletedOrDeleting(BAD),
          `delete ${delBad.status} ${JSON.stringify(delBad.body)}; tombstone ${bucket.has(tombName(BAD))}; its object kept ${badLeft}`,
        );
        const NOWHERE = '2026-12-05-nowhere1';
        const nNowhere = saveAttempts.length;
        const delNowhere = await api(base11, 'DELETE', `/api/meetings/${NOWHERE}`);
        check(
          'DELETE of a meeting that exists nowhere: 404, no tombstone, not marked (#9)',
          delNowhere.status === 404 &&
            !bucket.has(tombName(NOWHERE)) &&
            triedSaving(nNowhere, tombName(NOWHERE)) === 0 &&
            !store.deletedOrDeleting(NOWHERE),
          `delete ${delNowhere.status}; tombstone ${bucket.has(tombName(NOWHERE))}; ${marks(NOWHERE)}`,
        );
        const ONLY_BUCKET = '2026-12-05-delbkonl';
        archivedMeeting(ONLY_BUCKET, 'BUCKET-ONLY');
        const delOnly = await api(base11, 'DELETE', `/api/meetings/${ONLY_BUCKET}`);
        check(
          'DELETE of a meeting only in the bucket: 200, tombstoned, its objects removed (#9)',
          delOnly.status === 200 && bucket.has(tombName(ONLY_BUCKET)) && objectsOf(ONLY_BUCKET).length === 0 && !hasLocal(ONLY_BUCKET) && store.isDeleted(ONLY_BUCKET),
          `delete ${delOnly.status}; tombstone ${bucket.has(tombName(ONLY_BUCKET))}; left: ${shortNames(ONLY_BUCKET) || 'none'}; ${marks(ONLY_BUCKET)}`,
        );
        const TOMBED = '2026-12-05-deltombd';
        archivedMeeting(TOMBED, 'TOMBSTONED-ALREADY');
        put(tombName(TOMBED), JSON.stringify({ deletedAt: new Date().toISOString() }));
        const nTombed = saveAttempts.length;
        const delTombed = await api(base11, 'DELETE', `/api/meetings/${TOMBED}`);
        check(
          'DELETE of a meeting tombstoned elsewhere, not here: 200, no new tombstone, its objects removed (#9)',
          delTombed.status === 200 && triedSaving(nTombed, tombName(TOMBED)) === 0 && objectsOf(TOMBED).length === 0 && store.isDeleted(TOMBED),
          `delete ${delTombed.status}; ${triedSaving(nTombed, tombName(TOMBED))} tombstone write(s); left: ${shortNames(TOMBED) || 'none'}; ${marks(TOMBED)}`,
        );
        const UNLISTED = '2026-12-05-delnolst';
        archivedMeeting(UNLISTED, 'UNLISTED');
        const beforeUnlisted = shortNames(UNLISTED);
        failList = (prefix) => prefix === `meetings/${UNLISTED}/`;
        let delUnlisted;
        try {
          delUnlisted = await api(base11, 'DELETE', `/api/meetings/${UNLISTED}`);
        } finally {
          failList = null;
        }
        check(
          'DELETE when the bucket cannot list the meeting (none here): 503, nothing marked or written (#9)',
          delUnlisted.status === 503 && !bucket.has(tombName(UNLISTED)) && !store.deletedOrDeleting(UNLISTED) && shortNames(UNLISTED) === beforeUnlisted,
          `delete ${delUnlisted.status} ${JSON.stringify(delUnlisted.body)}; tombstone ${bucket.has(tombName(UNLISTED))}; ${marks(UNLISTED)}`,
        );

        // R7. A new meeting is never given an id that is deleted or being deleted.
        {
          const nodeCrypto = (await import('node:crypto')).default;
          const realRandomBytes = nodeCrypto.randomBytes;
          const today = new Date().toISOString().slice(0, 10);
          const rolls = ['dead0001', 'dead0002', 'dead0003'];
          const deadId = `${today}-${rolls[0]}`;
          const dyingId = `${today}-${rolls[1]}`;
          store.markDeleted(deadId);
          store.markDeleting(dyingId);
          const handed = [];
          nodeCrypto.randomBytes = function (size, ...rest) {
            if (size === 4 && rest.length === 0 && rolls.length > 0) {
              const hex = rolls.shift();
              handed.push(hex);
              return Buffer.from(hex, 'hex');
            }
            return realRandomBytes.call(this, size, ...rest);
          };
          let created;
          try {
            created = await api(base11, 'POST', '/api/meetings', { title: 'Re-rolled' });
          } finally {
            nodeCrypto.randomBytes = realRandomBytes;
            store.unmarkDeleting(dyingId);
          }
          check(
            'a new meeting whose random id is deleted, then being deleted, gets another (#9)',
            created.status === 201 && created.body?.id === `${today}-dead0003` && handed.length === 3,
            `${created.status} ${created.body?.id}; ids tried ${handed.join(', ') || 'none from the patched source'}`,
          );
          if (created.body?.id) await api(base11, 'DELETE', `/api/meetings/${created.body.id}`);
        }

        // R8. A deleted meeting whose folder is back (a write that was under way).
        const BACK = '2026-12-05-delback1';
        store.markDeleted(BACK);
        seedMeeting(BACK, { status: 'complete' }, { 'transcript.json': TRANSCRIPT });
        const listedBack = (await listed(base11, [BACK])).length > 0;
        const getBack = await api(base11, 'GET', `/api/meetings/${BACK}`);
        check(
          'a deleted meeting whose folder came back is not listed (#9)',
          !listedBack,
          `listed ${listedBack}`,
        );
        check(
          'and opening it is a 404 that removes the folder (#9)',
          getBack.status === 404 && !hasLocal(BACK),
          `GET ${getBack.status}; local ${hasLocal(BACK) ? fs.readdirSync(meetingDir(BACK)).join(',') : 'gone'}`,
        );

        // R9. Deleted on another instance: one GET here removes what the bucket
        //     still has of it, without waiting for a restart.
        const ELSE = '2026-12-05-delelse2';
        seedMeeting(ELSE, { status: 'complete' }, { 'transcript.json': TRANSCRIPT });
        archivedMeeting(ELSE, 'ELSEWHERE-NINE');
        put(tombName(ELSE), JSON.stringify({ deletedAt: new Date().toISOString() }));
        const getElse = await api(base11, 'GET', `/api/meetings/${ELSE}`);
        await until(() => objectsOf(ELSE).length === 0, 2_000);
        check(
          'opening a meeting tombstoned elsewhere removes its objects from the bucket, warm (#9)',
          getElse.status === 404 && objectsOf(ELSE).length === 0 && bucket.has(tombName(ELSE)) && !hasLocal(ELSE),
          `GET ${getElse.status}; left: ${shortNames(ELSE) || 'none'}; tombstone ${bucket.has(tombName(ELSE))}; local ${hasLocal(ELSE)}`,
        );

        // R10. A cold start that cannot list deleted/: each meeting is asked
        //      about instead. Fresh ids: the deleted set outlives a boot here.
        const KEEP = '2026-12-05-coldkeep';
        const GONE = '2026-12-05-coldgone';
        const ASK = '2026-12-05-coldask1';
        archivedMeeting(KEEP, 'COLD-KEEP');
        archivedMeeting(GONE, 'COLD-GONE');
        archivedMeeting(ASK, 'COLD-ASK');
        put(tombName(GONE), JSON.stringify({ deletedAt: new Date().toISOString() }));
        failList = (prefix) => prefix === 'deleted/';
        failExists.add(tombName(ASK));
        let base12;
        let listedCold;
        try {
          base12 = await coldStart();
          listedCold = await listed(base12, [KEEP, GONE, ASK]);
        } finally {
          failList = null;
          failExists.clear();
        }
        check(
          'deleted/ unlistable at a cold start: meetings with no tombstone are still listed (#9)',
          listedCold.includes(KEEP),
          `listed ${listedCold.map((id) => id.slice(-8)).join(', ') || 'none'}`,
        );
        check(
          'a tombstoned one is not listed, and is marked deleted (#9)',
          !listedCold.includes(GONE) && store.isDeleted(GONE) && !hasLocal(GONE),
          `listed ${listedCold.includes(GONE)}; ${marks(GONE)}; local ${hasLocal(GONE)}`,
        );
        check(
          'one whose tombstone cannot be checked is left out of this boot, not marked (#9)',
          !listedCold.includes(ASK) && !hasLocal(ASK) && !store.deletedOrDeleting(ASK),
          `listed ${listedCold.includes(ASK)}; local ${hasLocal(ASK)}; ${marks(ASK)}`,
        );
        const getAsk = await api(base12, 'GET', `/api/meetings/${ASK}`);
        check(
          'and opening it once the bucket answers restores it (#9)',
          getAsk.status === 200 && getAsk.body?.meta?.id === ASK,
          `GET ${getAsk.status} ${getAsk.body?.meta?.status ?? getAsk.body?.error ?? ''}`,
        );

        /* -- A stage refused while deleting waits for the decision, not the clearing away (#9) -- */
        /** 'settled' if `p` settles within `ms`, else 'pending'. */
        const within = (p, ms = 40) => Promise.race([p.then(() => 'settled'), sleep(ms).then(() => 'pending')]);
        /**
         * A redraft of `id` whose paid call fails once; during its backoff a
         * DELETE starts whose tombstone write waits for `tomb`. Resolves once
         * the retry has been refused and is waiting on the delete.
         */
        const redraftRefusedWhileDeleting = async (base, id, tomb) => {
          let calls = 0;
          let refused = false;
          const run = { del: null, delDone: null, regen: null };
          sdk = (req) => {
            calls++;
            if (calls === 1) throw new ApiError({ status: 503, message: 'overloaded' });
            return pipelineSdk()(req);
          };
          onBackoff = async () => {
            onBackoff = null;
            const n = saveAttempts.length;
            holdSave.set(tombName(id), tomb.promise);
            run.del = api(base, 'DELETE', `/api/meetings/${id}`).then((r) => (run.delDone = r));
            await until(() => triedSaving(n, tombName(id)) > 0);
            refused = true;
          };
          try {
            run.regen = await api(base, 'POST', `/api/meetings/${id}/minutes/regenerate`);
            await until(() => refused, 5_000);
            await sleep(200);
          } finally {
            onBackoff = null;
          }
          sdk = pipelineSdk();
          return run;
        };

        // R11. One run at a time. The tombstone lands; clearing the meeting's
        //      objects from the bucket is held. The refused redraft lets go of
        //      its run slot before that clearing is done.
        {
          const F = '2026-12-05-delslot1';
          const G = '2026-12-05-delslot2';
          seedMeeting(F, { status: 'complete' }, fullMeeting);
          seedMeeting(G, { status: 'complete' }, fullMeeting);
          const tombF = deferred();
          const clearingF = deferred();
          let holdClearing = false;
          let clearingReached = false;
          const realGetFiles = GcsBucket.prototype.getFiles;
          GcsBucket.prototype.getFiles = async function (query = {}) {
            if (holdClearing && query.prefix === `meetings/${F}/`) {
              clearingReached = true;
              await clearingF.promise;
            }
            return realGetFiles.call(this, query);
          };
          config.run.maxConcurrent = 1;
          let runF = null;
          let statusWaiting;
          let slotWaiting;
          let slotDecided;
          let delPending;
          let delF = null;
          try {
            runF = await redraftRefusedWhileDeleting(base12, F, tombF);
            statusWaiting = metaOf(F).status;
            slotWaiting = await api(base12, 'POST', `/api/meetings/${G}/minutes/regenerate`);
            holdClearing = true;
            holdSave.delete(tombName(F));
            tombF.resolve();
            await until(() => clearingReached && store.isDeleted(F), 3_000);
            await sleep(200);
            delPending = runF.delDone === null;
            slotDecided = await api(base12, 'POST', `/api/meetings/${G}/minutes/regenerate`);
          } finally {
            clearingF.resolve();
            holdSave.delete(tombName(F));
            delF = runF?.del ? await runF.del : null;
            GcsBucket.prototype.getFiles = realGetFiles;
            config.run.maxConcurrent = DEFAULT_RUN.maxConcurrent;
          }
          await until(() => metaOf(G).status === 'complete', 3_000);
          check(
            'a redraft refused while deleting holds its run slot while the delete is undecided (#9)',
            runF?.regen?.status === 200 && statusWaiting === 'drafting' && slotWaiting?.status === 409,
            `regenerate ${runF?.regen?.status}; status while deleting ${statusWaiting}; another meeting's redraft ${slotWaiting?.status}`,
          );
          check(
            'once the tombstone lands it lets go of the slot without waiting for the bucket to be cleared (#9)',
            clearingReached && delPending === true && slotDecided?.status === 200,
            `clearing held ${clearingReached}; delete still answering ${delPending}; ` +
              `another meeting's redraft ${slotDecided?.status} ${slotDecided?.body?.error ?? ''}`,
          );
          check(
            'and the delete then finishes: 200, nothing of the meeting left here or in the bucket (#9)',
            delF?.status === 200 && objectsOf(F).length === 0 && !hasLocal(F) && store.isDeleted(F),
            `delete ${delF?.status}; local ${hasLocal(F)}; left: ${shortNames(F) || 'none'}; ${marks(F)}`,
          );
        }

        // R12. The tombstone lands, then the local folder cannot be removed:
        //      the delete fails after it is decided. The refused redraft still
        //      ends quietly, its failure neither thrown nor unhandled.
        {
          const F2 = '2026-12-05-delrmfl1';
          seedMeeting(F2, { status: 'complete' }, fullMeeting);
          const tombF2 = deferred();
          const realRm = fsp.rm;
          const folderF2 = path.resolve(meetingDir(F2));
          let rmRefused = 0;
          const logged = [];
          const quietError = console.error;
          console.error = (...args) => {
            logged.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(' '));
            quietError(...args);
          };
          let runF2 = null;
          let delF2 = null;
          try {
            runF2 = await redraftRefusedWhileDeleting(base12, F2, tombF2);
            fsp.rm = function (target, ...rest) {
              if (path.resolve(String(target)) === folderF2) {
                rmRefused++;
                return Promise.reject(Object.assign(new Error(`EACCES: permission denied, rmdir '${target}'`), { code: 'EACCES' }));
              }
              return realRm.call(this, target, ...rest);
            };
            holdSave.delete(tombName(F2));
            tombF2.resolve();
            delF2 = runF2.del ? await runF2.del : null;
            await sleep(300);
          } finally {
            fsp.rm = realRm;
            console.error = quietError;
            holdSave.delete(tombName(F2));
          }
          const thrown = logged.filter((l) => l.includes(`run for ${F2} failed`) || l.startsWith('[fatal]') || l.includes(`could not record the failure for ${F2}`));
          check(
            'the delete failing after its tombstone landed: the redraft refused meanwhile ends without a throw or an unhandled rejection (#9)',
            runF2?.regen?.status === 200 && rmRefused > 0 && delF2 !== null && store.isDeleted(F2) && thrown.length === 0,
            `regenerate ${runF2?.regen?.status}; folder removal refused ${rmRefused}x; delete ${delF2?.status}; ${marks(F2)}; ` +
              `${thrown.join(' | ') || 'nothing thrown'}`,
          );
          // The folder can go now.
          await api(base12, 'DELETE', `/api/meetings/${F2}`);
        }

        // R13. store.deletingDecided itself.
        {
          const D1 = '2026-12-05-decided1';
          const D2 = '2026-12-05-decided2';
          const unmarked = await within(store.deletingDecided(D1));
          store.markDeleting(D1);
          const onD1 = store.deletingDecided(D1);
          const whileDeleting = await within(onD1);
          store.unmarkDeleting(D1);
          const afterUnmark = await within(onD1);
          store.markDeleting(D2);
          const onD2 = store.deletingDecided(D2);
          // Given up, and another delete started in the same moment.
          store.unmarkDeleting(D2);
          store.markDeleting(D2);
          const afterRestart = await within(onD2);
          store.markDeleted(D2);
          const afterDeleted = await within(onD2);
          check(
            'deletingDecided: at once for a meeting not being deleted (#9)',
            unmarked === 'settled',
            unmarked,
          );
          check(
            'deletingDecided: pending while deleting, settled when the delete is given up (#9)',
            whileDeleting === 'pending' && afterUnmark === 'settled',
            `while deleting ${whileDeleting}; after unmarkDeleting ${afterUnmark}`,
          );
          check(
            'deletingDecided: given up and started again, it waits on until markDeleted (#9)',
            afterRestart === 'pending' && afterDeleted === 'settled',
            `after unmark and mark again ${afterRestart}; after markDeleted ${afterDeleted}`,
          );
        }
      }
    } finally {
      config.gcsBucket = undefined;
      config.dataDir = DATA;
      Object.assign(proto, {
        save: saved.save,
        exists: saved.exists,
        download: saved.download,
        getMetadata: saved.getMetadata,
        delete: saved.delete,
        createWriteStream: saved.createWriteStream,
        createReadStream: saved.createReadStream,
      });
      GcsBucket.prototype.getFiles = saved.getFiles;
      GcsBucket.prototype.deleteFiles = saved.deleteFiles;
      sdk = null;
      // Kept for the privacy check below, then removed.
      bucketFiles.push(...listFiles(DATA2));
      cleanup.push(DATA2);
    }
  }

  section('11. Nothing said in the meeting is kept with the costs');
  {
    const files = [...listFiles(DATA), ...bucketFiles].filter((f) => f.name.endsWith('usage.jsonl'));
    const ledgerTexts = storages.flatMap((s) => [...s.docs.values()].map((d) => d.text));
    const forbidden = ['ZEBRA', 'Cheryl Lau', 'Raymond Pun', 'Shirley', 'SECRET-TITLE', 'xxxxxxxxxxxxxxxx', 'Transcribe', 'minutes of'];
    const leaks = [];
    for (const f of files) for (const word of forbidden) if (f.text.includes(word)) leaks.push(`${word} in ${f.name}`);
    for (const t of ledgerTexts) for (const word of forbidden) if (t.includes(word)) leaks.push(`${word} in the ledger`);
    const lines = files.flatMap((f) => f.text.split('\n').filter(Boolean).map((l) => JSON.parse(l)));
    const allowed = new Set([
      'time', 'label', 'stage', 'model', 'inputTokens', 'audioInputTokens', 'outputTokens',
      'thinkingTokens', 'usd', 'priceAssumed', 'assumed', 'noResponse',
    ]);
    const extra = [...new Set(lines.flatMap((l) => Object.keys(l)).filter((k) => !allowed.has(k)))];
    const longLabel = lines.filter((l) => String(l.label).length > 40);
    check(
      'no transcript text, names, titles or prompts in usage.jsonl or the ledger',
      leaks.length === 0 && files.length > 10 && ledgerTexts.length > 5,
      leaks.slice(0, 4).join('; ') || `${files.length} logs, ${lines.length} lines, ${ledgerTexts.length} ledger documents`,
    );
    const blocked = globalThis[Symbol.for('no-network.blocked')];
    check('no network access was attempted', blocked === 0, `${blocked} blocked attempt(s)`);
    check(
      'usage lines hold counts and cost only',
      extra.length === 0 && longLabel.length === 0,
      extra.join(', ') || 'time, label, stage, model, tokens, usd, flags',
    );
  }
} catch (err) {
  loud();
  console.error('\nFATAL', err);
  failures++;
} finally {
  sdk = null;
  loud();
  fs.rmSync(DATA, { recursive: true, force: true });
  for (const dir of cleanup) fs.rmSync(dir, { recursive: true, force: true });
}

out(`\n${passes} passed, ${failures} failed${knownBugs ? `, ${knownBugs} known bug(s)` : ''}`);
out(`${failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`}\n`);
process.exit(failures === 0 ? 0 : 1);
