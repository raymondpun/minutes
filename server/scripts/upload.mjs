/**
 * Using a recording instead of the microphone (#12), and the .env loading (#3).
 *
 *   npm test                       (builds dist/ first, runs this with the others)
 *   node scripts/upload.mjs        (after npm run build)
 *
 * The server is booted in this process, as in spend.mjs, with the model stubbed
 * at the generator for most sections and at the SDK, with the real ledger, for
 * the one that checks the price offered is a ceiling. ffprobe and ffmpeg are
 * small fake programs written into a temp folder, so every route, the run, its
 * resume and Try again can be driven without either installed; what each fake
 * does is chosen per call through FAKE_* variables, which the server passes on
 * to them. A last section runs the real programs, when they are installed, over
 * files they make themselves.
 *
 * Nothing here reads server/data or a real .env: the data folder is a temp
 * folder, the .env checks build their own tree, and the runner sets
 * MINUTES_IGNORE_DOTENV.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const ROOT = path.resolve(SERVER, '..');

// Assigned, not defaulted: nothing here may run against a real project.
process.env.GOOGLE_CLOUD_PROJECT = 'upload-test';
process.env.GOOGLE_CLOUD_LOCATION = 'global';
process.env.MINUTES_IGNORE_DOTENV = '1';
delete process.env.GCS_BUCKET;
delete process.env.RETAIN_AUDIO_DAYS;
for (const stage of ['LIVE', 'DIGEST', 'TRANSCRIBE', 'IDENTIFY', 'MINUTES']) delete process.env[`MODEL_${stage}`];
for (const name of ['UPLOAD_MAX_BYTES', 'UPLOAD_MAX_SECONDS', 'SPEND_LIMIT_MEETING_USD', 'SPEND_LIMIT_MONTH_USD', 'SPEND_LIMIT_DAY_USD']) {
  delete process.env[name];
}

// A space, a quote, a dollar and a semicolon: a path that only survives being
// passed to ffprobe/ffmpeg as one argument, never through a shell.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "minutes-upload $HOME;'x "));
const DATA = path.join(TMP, 'data');
const FAKE = path.join(TMP, 'fake');
const FAKE_LOG = path.join(TMP, 'fake.log');
fs.mkdirSync(DATA);
fs.mkdirSync(FAKE);
process.env.DATA_DIR = DATA;
process.env.FAKE_LOG = FAKE_LOG;

/* ------------------------------------------------------ fake programs --- */

// Each logs its pid and argument list, then does what FAKE_*_MODE says.
const FAKE_FFPROBE = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const env = process.env;
fs.appendFileSync(env.FAKE_LOG, JSON.stringify({ bin: 'ffprobe', pid: process.pid, args }) + '\\n');
const mode = env.FAKE_PROBE_MODE || '';
if (mode === 'fail') { process.stderr.write('Invalid data found when processing input\\n'); process.exit(1); }
if (mode === 'hang') { setInterval(() => {}, 1e6); return; }
if (mode === 'garbage') { process.stdout.write('this is not json'); process.exit(0); }
if (mode === 'flood') {
  const b = Buffer.alloc(65536, 0x20);
  const w = () => { while (process.stdout.write(b)) {} process.stdout.once('drain', w); };
  w();
  return;
}
const file = args[args.length - 1].replace(/^file:/, '');
const size = fs.statSync(file).size;
if (args.includes('packet=pts_time,duration_time')) {
  // The packet scan: one line a second, to FAKE_PACKETS seconds or the file's.
  if (env.FAKE_PACKETS === 'none') process.exit(0);
  const end = Number(env.FAKE_PACKETS ?? size / 32000);
  let text = '';
  for (let t = 0; t < end; t += 1) text += t.toFixed(6) + ',' + Math.min(1, end - t).toFixed(6) + '\\n';
  process.stdout.write(text, () => process.exit(0));
  return;
}
if (env.FAKE_GUESS) process.stderr.write('[mp3 @ 0x1] Estimating duration from bitrate, this may be inaccurate\\n');
const duration = env.FAKE_DURATION ?? String(size / 32000);
const format = { format_name: env.FAKE_FORMAT || 'mov,mp4,m4a,3gp,3g2,mj2' };
if (duration !== 'none') format.duration = duration;
const streams = env.FAKE_NO_AUDIO
  ? [{ codec_type: 'video', duration }]
  : [{ codec_type: 'video' }, { codec_type: 'audio', ...(duration !== 'none' ? { duration } : {}) }];
process.stdout.write(JSON.stringify({ streams, format }));
`;

const FAKE_FFMPEG = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const env = process.env;
fs.appendFileSync(env.FAKE_LOG, JSON.stringify({ bin: 'ffmpeg', pid: process.pid, args }) + '\\n');
const mode = env.FAKE_FFMPEG_MODE || '';
if (mode === 'fail') {
  process.stdout.write(Buffer.alloc(50000, 7), () => {
    process.stderr.write('Invalid data found when processing input\\n');
    process.exit(1);
  });
  return;
}
if (mode === 'flood') {
  const b = Buffer.alloc(65536, 1);
  const w = () => { while (process.stdout.write(b)) {} process.stdout.once('drain', w); };
  process.stdout.on('error', () => {});
  w();
  return;
}
if (mode === 'hang') { process.stdout.write(Buffer.alloc(40000, 3)); setInterval(() => {}, 1e6); return; }
if (mode === 'short') { process.stdout.write(Buffer.alloc(1000, 3), () => process.exit(0)); return; }
const file = args[args.indexOf('-i') + 1].replace(/^file:/, '');
const copy = () => fs.createReadStream(file).pipe(process.stdout);
if (mode === 'slow') setTimeout(copy, 600);
else copy();
`;

fs.writeFileSync(path.join(FAKE, 'ffprobe'), FAKE_FFPROBE, { mode: 0o755 });
fs.writeFileSync(path.join(FAKE, 'ffmpeg'), FAKE_FFMPEG, { mode: 0o755 });
process.env.FFPROBE_PATH = path.join(FAKE, 'ffprobe');
process.env.FFMPEG_PATH = path.join(FAKE, 'ffmpeg');

const fakeCalls = () =>
  fs.existsSync(FAKE_LOG)
    ? fs.readFileSync(FAKE_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
const fakeMark = () => fakeCalls().length;
const fakeSince = (mark, bin) => fakeCalls().slice(mark).filter((c) => !bin || c.bin === bin);
const setFake = (vars) => {
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
};
const clearFakes = () =>
  setFake({
    FAKE_PROBE_MODE: undefined,
    FAKE_FFMPEG_MODE: undefined,
    FAKE_FORMAT: undefined,
    FAKE_NO_AUDIO: undefined,
    FAKE_DURATION: undefined,
    FAKE_PACKETS: undefined,
    FAKE_GUESS: undefined,
  });
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/* -------------------------------------------------------- the server --- */

const out = console.log.bind(console);
const real = { warn: console.warn, error: console.error, log: console.log };
const verbose = Boolean(process.env.UPLOAD_TEST_VERBOSE);
// The server logs every refused file and failed stage on purpose; these
// sections cause plenty of both.
/** What the server logged, for the checks that read it (the [align] line). */
const serverLog = [];
if (!verbose) {
  console.log = console.warn = console.error = (...args) => {
    serverLog.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(' '));
    if (serverLog.length > 20_000) serverLog.splice(0, 10_000);
  };
}

const realSetTimeout = globalThis.setTimeout;
const sleep = (ms) => new Promise((r) => realSetTimeout(r, ms));
/** callVertex backs off 2s, 4s, 8s between attempts. Those fire at once here. */
const BACKOFF = new Set([2000, 4000, 8000]);
/** Set by a section to shorten one of convert.ts's time limits. */
let shorten = null;
globalThis.setTimeout = function (fn, ms, ...args) {
  if (BACKOFF.has(ms)) return realSetTimeout(fn, 0, ...args);
  if (shorten && shorten.from === ms) return realSetTimeout(fn, shorten.to, ...args);
  return realSetTimeout(fn, ms, ...args);
};

const { config } = await import('../dist/config.js');
const { __setGeneratorForTests, ai, MAX_ATTEMPTS } = await import('../dist/gemini.js');
const { ApiError } = await import('@google/genai');
const { SpendLimitError } = await import('../dist/ledger.js');
const spend = await import('../dist/spend.js');
const convert = await import('../dist/convert.js');
const { liveReplayCeiling, priceRun } = await import('../dist/estimate.js');
const { toUsd } = await import('../dist/pricing.js');
const { liveChunkBytes, bytesPerSecond } = await import('../dist/config.js');

config.gcsBucket = undefined;
config.location = 'global';
const LIMITS = { meetingUsd: 3.9, monthUsd: 13, dayUsd: 5 };
const resetLimits = () => Object.assign(config.spend, LIMITS);
resetLimits();
const UPLOAD_DEFAULTS = { ...config.upload };
const resetUpload = () => Object.assign(config.upload, UPLOAD_DEFAULTS);
const DIGEST_DEFAULT = config.digestIntervalSeconds;

let failures = 0;
let passes = 0;
function check(name, ok, detail = '') {
  const line = String(detail).replace(/\s*\n\s*/g, ' | ');
  out(`${ok ? '  PASS' : '  FAIL'}  ${name}${line ? ` — ${line}` : ''}`);
  if (ok) passes++;
  else failures++;
}
const section = (title) => out(`\n${title}`);

/** Resolves with the value, or with `timedOut` after ms: a hang is a failure, not a stuck run. */
const within = (work, ms) =>
  Promise.race([
    work.then((value) => ({ value }), (error) => ({ error })),
    sleep(ms).then(() => ({ timedOut: true })),
  ]);
async function until(done, ms = 10_000) {
  const end = Date.now() + ms;
  while (!(await done()) && Date.now() < end) await sleep(20);
  return done();
}
function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

const freePort = () =>
  new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
config.port = await freePort();
const BASE = `http://127.0.0.1:${config.port}`;
await import('../dist/index.js');
await until(async () => (await fetch(`${BASE}/api/meetings`).catch(() => null))?.ok === true);

async function api(method, route, body, { type } = {}) {
  const isBuf = Buffer.isBuffer(body);
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = type ?? (isBuf ? 'application/octet-stream' : 'application/json');
  const res = await fetch(`${BASE}${route}`, {
    method,
    headers,
    body: body === undefined ? undefined : isBuf ? body : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, body: json, text };
}
const short = (r) => `${r.status} ${JSON.stringify(r.body ?? r.text).slice(0, 220)}`;

const meetingDir = (id) => path.join(DATA, 'meetings', id);
const srcOf = (id) => path.join(meetingDir(id), 'upload.src');
const pcmOf = (id) => path.join(meetingDir(id), 'audio.pcm');
const metaOf = (id) => JSON.parse(fs.readFileSync(path.join(meetingDir(id), 'meta.json'), 'utf8'));
const jsonl = (id, name) => {
  try {
    return fs.readFileSync(path.join(meetingDir(id), name), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};
const FINAL = new Set(['complete', 'failed', 'awaiting_speakers', 'setup', 'uploaded']);
/** Until a meeting leaves `converting`: finish converts in the background. */
const converted = async (id, ms = 20_000) => {
  await until(() => metaOf(id).status !== 'converting', ms);
  // upload.src is deleted just after the status says uploaded: wait for that
  // too, for a short while, so checks on it do not race it.
  if (metaOf(id).status === 'uploaded') await until(() => !fs.existsSync(srcOf(id)), 3_000);
};
const settledRun = (id, ms = 20_000) => until(() => FINAL.has(metaOf(id).status), ms);

/** Bytes that differ from place to place, so a misplaced piece shows. */
function audioBytes(seconds) {
  const b = Buffer.alloc(Math.round(seconds * 32_000));
  for (let i = 0; i < b.length; i++) b[i] = (i * 7 + (i >> 9)) & 0xff;
  return b;
}
const put = (id, offset, total, body, name = 'meeting.m4a') =>
  api('PUT', `/api/meetings/${id}/upload?offset=${offset}&total=${total}&name=${encodeURIComponent(name)}`, body);

async function createUpload(extra = {}) {
  const r = await api('POST', '/api/meetings', { title: 'Upload', source: 'upload', ...extra });
  return r.body.id;
}
/** The whole file sent, in pieces of the most a request takes. */
async function sendAll(id, bytes, name = 'meeting.m4a') {
  const CHUNK = config.upload.chunkBytes;
  for (let at = 0; at < bytes.length; at += CHUNK) {
    const r = await put(id, at, bytes.length, bytes.subarray(at, at + CHUNK), name);
    if (r.status !== 200) throw new Error(`upload piece at ${at}: ${short(r)}`);
  }
}
/**
 * An upload meeting with the whole file received, checked and converted:
 * status `uploaded`, and the confirm screen's offer for it.
 */
async function uploaded(bytes, name = 'meeting.m4a') {
  const id = await createUpload();
  await sendAll(id, bytes, name);
  const fin = await api('POST', `/api/meetings/${id}/upload/finish`);
  if (fin.status !== 202) throw new Error(`finish: ${short(fin)}`);
  await converted(id);
  if (metaOf(id).status !== 'uploaded') throw new Error(`conversion: ${metaOf(id).status} ${metaOf(id).error ?? ''}`);
  const offer = await api('GET', `/api/meetings/${id}/upload/offer`);
  if (offer.status !== 200) throw new Error(`offer: ${short(offer)}`);
  return { id, offer: offer.body, finish: fin.body };
}

/* ------------------------------------------------------- model stubs --- */

const TRANSCRIPT = [
  { start: 0, end: 4, speaker: 'Speaker 1', text: 'we open the meeting' },
  { start: 5, end: 9, speaker: 'Speaker 2', text: 'the budget is late' },
];
const SPEAKERS_RAW = {
  speakers: [
    { speakerId: 'Speaker 1', name: 'Raymond Pun', confidence: 'high', evidence: null, evidenceTime: null },
    { speakerId: 'Speaker 2', name: 'Cheryl Lau', confidence: 'high', evidence: null, evidenceTime: null },
  ],
};
const MINUTES = {
  bodyName: 'Board',
  title: 'Upload',
  date: '2026-12-02',
  location: '',
  present: [],
  items: [{ number: '1', heading: 'Budget', discussion: 'Discussed.', resolutions: [], motions: [], actions: [], evidence: [] }],
  flaggedForReview: [],
};
const DIGEST = { heading: 'Topic', bullets: ['a point'], decisions: [], continuesPrevious: false };

/**
 * Every call the pipeline makes, by label, with what the meeting looked like
 * when it was made. `live` decides a live chunk's answer.
 */
const calls = [];
let liveAnswer = (opts) => `words for ${opts.audioSeconds}s`;
/** The transcript the stub returns for a call. */
let transcriptFor = () => TRANSCRIPT;
let liveInFlight = 0;
let maxLiveInFlight = 0;
function stubModel() {
  __setGeneratorForTests(async (opts) => {
    let meta = null;
    try {
      meta = metaOf(opts.meetingId);
    } catch {}
    const call = { label: opts.label, id: opts.meetingId, audioSeconds: opts.audioSeconds, meta };
    calls.push(call);
    if (opts.label === 'live-chunk') {
      liveInFlight++;
      maxLiveInFlight = Math.max(maxLiveInFlight, liveInFlight);
      try {
        return await liveAnswer(opts, calls.filter((c) => c.id === opts.meetingId && c.label === 'live-chunk').length);
      } finally {
        liveInFlight--;
      }
    }
    if (opts.label.startsWith('digest')) return JSON.stringify(DIGEST);
    if (opts.label.startsWith('transcribe')) return JSON.stringify({ segments: transcriptFor(opts) });
    if (opts.label === 'identify-speakers') return JSON.stringify(SPEAKERS_RAW);
    if (opts.label === 'draft-minutes') return JSON.stringify(MINUTES);
    throw Object.assign(new Error(`stub: unexpected call ${opts.label}`), { status: 400 });
  });
}
const callsOf = (id, label) => calls.filter((c) => c.id === id && (!label || (label instanceof RegExp ? label.test(c.label) : c.label === label)));
stubModel();

/**
 * The live chunks a meeting recorded through the microphone gets, from the
 * config alone: frames of a second, a chunk once the audio held reaches the
 * size for how far the meeting has got, whatever is left at the end.
 */
function expectedLiveChunks(totalBytes) {
  const chunks = [];
  let held = 0;
  let at = 0;
  while (at < totalBytes) {
    const frame = Math.min(bytesPerSecond, totalBytes - at);
    at += frame;
    held += frame;
    if (held >= liveChunkBytes(at / bytesPerSecond) || at >= totalBytes) {
      chunks.push({ seconds: held / bytesPerSecond, end: at / bytesPerSecond });
      held = 0;
    }
  }
  return chunks;
}

try {
  /* ------------------------------------------------------------ env.ts --- */

  section('1. .env files: the environment wins, then the root file, then server/.env');
  {
    // A copy of the built env.js two levels below a temp "repo", exactly where
    // it sits in the real one, so its root and server/ folders are temp ones.
    const tree = path.join(TMP, 'envtree');
    fs.mkdirSync(path.join(tree, 'server', 'dist'), { recursive: true });
    fs.copyFileSync(path.join(SERVER, 'dist', 'env.js'), path.join(tree, 'server', 'dist', 'env.js'));
    fs.writeFileSync(path.join(tree, 'server', 'package.json'), '{"type":"module"}');
    fs.symlinkSync(fs.realpathSync(path.join(ROOT, 'node_modules')), path.join(tree, 'node_modules'));
    const envUrl = pathToFileURL(path.join(tree, 'server', 'dist', 'env.js')).href;
    const KEYS = ['T_ROOT_ONLY', 'T_SERVER_ONLY', 'T_BOTH', 'T_ENV_WINS', 'T_EMPTY'];

    /** Load in a fresh process with only `env`, and report what the keys came out as. */
    function load(files, env = {}, twice = null) {
      for (const where of ['', 'server']) {
        const file = path.join(tree, where, '.env');
        fs.rmSync(file, { force: true });
        const text = files[where || 'root'];
        if (text !== undefined) fs.writeFileSync(file, text);
      }
      const script = `
        const { loadEnv } = await import(${JSON.stringify(envUrl)});
        loadEnv();
        ${twice ? `(await import('node:fs')).writeFileSync(${JSON.stringify(path.join(tree, '.env'))}, ${JSON.stringify(twice)}); loadEnv();` : ''}
        const keys = ${JSON.stringify(KEYS)};
        process.stdout.write(JSON.stringify(Object.fromEntries(keys.map((k) => [k, process.env[k] ?? null]))));
      `;
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: tree,
        env: { PATH: process.env.PATH, NODE_OPTIONS: process.env.NODE_OPTIONS ?? '', ...env },
        encoding: 'utf8',
      });
      try {
        return JSON.parse(r.stdout);
      } catch {
        return { error: r.stderr.slice(0, 300) };
      }
    }

    const ROOT_ENV = 'T_ROOT_ONLY=root\nT_BOTH=root\nT_ENV_WINS=root\nT_EMPTY=root\n';
    const SERVER_ENV = 'T_SERVER_ONLY=server\nT_BOTH=server\nT_ENV_WINS=server\n';
    const both = load({ root: ROOT_ENV, server: SERVER_ENV }, { T_ENV_WINS: 'real', T_EMPTY: '' });
    check('a key only in the root .env is read', both.T_ROOT_ONLY === 'root', JSON.stringify(both));
    check('a key only in server/.env is still read', both.T_SERVER_ONLY === 'server');
    check('where both files set a key, the root file wins', both.T_BOTH === 'root', both.T_BOTH);
    check('a key already in the environment wins over both files', both.T_ENV_WINS === 'real', both.T_ENV_WINS);
    check('set to an empty string counts as set: no file puts it back', both.T_EMPTY === '', JSON.stringify(both.T_EMPTY));

    const serverOnly = load({ server: SERVER_ENV });
    check('with only server/.env present, it is read', serverOnly.T_SERVER_ONLY === 'server' && serverOnly.T_BOTH === 'server', JSON.stringify(serverOnly));
    const none = load({});
    check('with neither file, nothing is set and nothing throws', KEYS.every((k) => none[k] === null), JSON.stringify(none));

    const skipped = load({ root: ROOT_ENV, server: SERVER_ENV }, { MINUTES_IGNORE_DOTENV: '1' });
    check('MINUTES_IGNORE_DOTENV=1 skips both files', KEYS.every((k) => skipped[k] === null), JSON.stringify(skipped));
    const notOne = load({ root: ROOT_ENV }, { MINUTES_IGNORE_DOTENV: 'true' });
    check('only exactly "1" skips them', notOne.T_ROOT_ONLY === 'root', JSON.stringify(notOne));

    const again = load({ root: ROOT_ENV }, {}, 'T_ROOT_ONLY=changed\n');
    check('a second loadEnv() does not read the files again', again.T_ROOT_ONLY === 'root', JSON.stringify(again.T_ROOT_ONLY));

    check(
      'this test process ignored any real .env (runner sets the skip flag)',
      process.env.MINUTES_IGNORE_DOTENV === '1' && config.gcsBucket === undefined && config.projectId === 'upload-test',
      `${config.projectId}, ${config.gcsBucket}`,
    );
  }

  /* ------------------------------------------------------ creating one --- */

  section('2. POST /api/meetings takes a source');
  {
    const mic = await api('POST', '/api/meetings', { title: 'Mic' });
    check('no source means microphone', mic.status === 201 && mic.body.source === 'microphone', short(mic));
    const up = await api('POST', '/api/meetings', { title: 'Up', source: 'upload' });
    check('source upload starts in setup', up.status === 201 && up.body.source === 'upload' && up.body.status === 'setup', short(up));
    const micExplicit = await api('POST', '/api/meetings', { source: 'microphone' });
    check("source 'microphone' is accepted", micExplicit.status === 201 && micExplicit.body.source === 'microphone', short(micExplicit));
    for (const bad of ['tape', 'Upload', '', 1, true, ['upload'], { a: 1 }]) {
      const r = await api('POST', '/api/meetings', { source: bad });
      check(`source ${JSON.stringify(bad)} is a 400 with an error`, r.status === 400 && typeof r.body?.error === 'string', short(r));
    }
    const started = await api('POST', `/api/meetings/${up.body.id}/start`);
    check('an upload meeting cannot start recording from the microphone', started.status === 409 && metaOf(up.body.id).status === 'setup', short(started));
  }

  /* ------------------------------------------------------------- PUT --- */

  section('3. PUT /upload: pieces, offsets, resuming and limits');
  {
    const CHUNK = config.upload.chunkBytes;
    const file = audioBytes(300); // 9.6 MB: two pieces
    const total = file.length;
    const mic = (await api('POST', '/api/meetings', {})).body.id;
    const micPut = await put(mic, 0, 10, Buffer.alloc(10));
    check('PUT to a microphone meeting is a 409', micPut.status === 409 && typeof micPut.body?.error === 'string', short(micPut));
    check('and writes nothing', !fs.existsSync(srcOf(mic)));

    const id = await createUpload();
    for (const [query, why] of [
      [`offset=abc&total=10`, 'a word as the offset'],
      [`offset=-1&total=10`, 'a negative offset'],
      [`offset=1.5&total=10`, 'a fractional offset'],
      [`total=10`, 'no offset'],
      [`offset=0`, 'no total'],
      [`offset=0&total=1e3`, 'a total in exponent form'],
    ]) {
      const r = await api('PUT', `/api/meetings/${id}/upload?${query}&name=x`, Buffer.alloc(10));
      check(`${why} is a 400`, r.status === 400 && typeof r.body?.error === 'string', short(r));
    }
    const zero = await put(id, 0, 0, Buffer.alloc(0));
    check('total 0 is a 413', zero.status === 413 && typeof zero.body?.error === 'string', short(zero));
    const over = await put(id, 0, config.upload.maxBytes + 1, Buffer.alloc(10));
    check('total over UPLOAD_MAX_BYTES is a 413', over.status === 413 && /MB/.test(over.body?.error), short(over));
    const bigPiece = await put(id, 0, total, Buffer.alloc(CHUNK + 1));
    check('a piece over 8 MiB is a 413, as JSON', bigPiece.status === 413 && typeof bigPiece.body?.error === 'string', short(bigPiece));
    const asJson = await api('PUT', `/api/meetings/${id}/upload?offset=0&total=${total}&name=x`, { a: 1 });
    check('a JSON body is a 415', asJson.status === 415, short(asJson));
    const asText = await api('PUT', `/api/meetings/${id}/upload?offset=0&total=${total}&name=x`, 'hello', { type: 'text/plain' });
    check('a text/plain body is a 415', asText.status === 415, short(asText));
    check('none of those created upload.src or an upload record', !fs.existsSync(srcOf(id)) && metaOf(id).upload === undefined);

    // A name that would mean something as a path, with control and
    // direction-changing characters, and too long.
    const name = `../../${'evil'}\u0007‮⁦gpj.m4a${'x'.repeat(300)}`;
    const first = await put(id, 0, total, file.subarray(0, CHUNK), name);
    check(
      'first piece of exactly 8 MiB is taken',
      first.status === 200 && first.body.receivedBytes === CHUNK && first.body.totalBytes === total,
      short(first),
    );
    const meta1 = metaOf(id);
    check(
      'name kept for display only: control and direction characters gone, 200 at most',
      meta1.upload.fileName.length === 200 && !/[\u0000-\u001f‮⁦]/.test(meta1.upload.fileName) && meta1.upload.fileName.startsWith('../../evilgpj.m4a'),
      JSON.stringify(meta1.upload.fileName.slice(0, 30)),
    );
    check(
      'the file is upload.src in the meeting folder, nowhere the name points',
      fs.readdirSync(meetingDir(id)).sort().join(',') === 'meta.json,upload.src' &&
        !fs.existsSync(path.join(DATA, 'evil')) &&
        !fs.readdirSync(DATA).some((f) => /evil|gpj/.test(f)),
      fs.readdirSync(meetingDir(id)).join(','),
    );

    const repeat = await put(id, 0, total, file.subarray(0, CHUNK));
    check('a piece at the wrong offset is a 409 that says where to continue', repeat.status === 409 && repeat.body.receivedBytes === CHUNK, short(repeat));
    const ahead = await put(id, CHUNK + 5, total, Buffer.alloc(5));
    check('a piece past where the server is is a 409 too', ahead.status === 409 && ahead.body.receivedBytes === CHUNK, short(ahead));
    const otherTotal = await put(id, CHUNK, total + 1, file.subarray(CHUNK));
    check('a different total from the first piece is a 409', otherTotal.status === 409 && /different file/.test(otherTotal.body?.error), short(otherTotal));
    const past = await put(id, CHUNK, total, Buffer.concat([file.subarray(CHUNK), Buffer.alloc(1)]));
    check('a piece that runs past the total is a 413', past.status === 413, short(past));
    check('none of those changed what was received', metaOf(id).upload.receivedBytes === CHUNK && fs.statSync(srcOf(id)).size === CHUNK);

    // After a restart the file can be shorter than the record says.
    const KEPT = 1_000_000;
    fs.truncateSync(srcOf(id), KEPT);
    const shorter = await put(id, CHUNK, total, file.subarray(CHUNK));
    check(
      'a file on disk shorter than the record: 409 with what is really there',
      shorter.status === 409 && shorter.body.receivedBytes === KEPT,
      short(shorter),
    );
    check('and the record is corrected to it', metaOf(id).upload.receivedBytes === KEPT, String(metaOf(id).upload.receivedBytes));
    const resumed = await put(id, KEPT, total, file.subarray(KEPT, KEPT + CHUNK));
    check('continuing from the 409\'s receivedBytes works', resumed.status === 200 && resumed.body.receivedBytes === KEPT + CHUNK, short(resumed));
    const last = await put(id, KEPT + CHUNK, total, file.subarray(KEPT + CHUNK));
    check('the last piece completes it', last.status === 200 && last.body.receivedBytes === total, short(last));
    check('upload.src is the file, byte for byte', fs.readFileSync(srcOf(id)).equals(file));

    // The whole file gone (another instance, a cleared disk).
    const gone = await createUpload();
    await put(gone, 0, 64_000, audioBytes(2).subarray(0, 32_000));
    fs.rmSync(srcOf(gone));
    const g = await put(gone, 32_000, 64_000, audioBytes(2).subarray(32_000));
    check('upload.src gone: 409 saying start from 0', g.status === 409 && g.body.receivedBytes === 0, short(g));
    const g0 = await put(gone, 0, 64_000, audioBytes(2).subarray(0, 32_000));
    const g1 = await put(gone, 32_000, 64_000, audioBytes(2).subarray(32_000));
    check('and starting again from 0 completes it', g0.status === 200 && g1.status === 200 && fs.readFileSync(srcOf(gone)).equals(audioBytes(2)), `${short(g0)} / ${short(g1)}`);

    // Two copies of the same piece at once: one is written, the other told where to go on.
    const race = await createUpload();
    const piece = audioBytes(2);
    const [r1, r2] = await Promise.all([put(race, 0, piece.length * 2, piece), put(race, 0, piece.length * 2, piece)]);
    const statuses = [r1.status, r2.status].sort().join(',');
    check(
      'two requests with the same offset at once: one 200, one 409',
      statuses === '200,409' && metaOf(race).upload.receivedBytes === piece.length && fs.statSync(srcOf(race)).size === piece.length,
      `${statuses}, received ${metaOf(race).upload.receivedBytes}`,
    );

    // Past setup.
    const { id: done } = await uploaded(audioBytes(3));
    const late = await put(done, 0, 3 * 32_000, Buffer.alloc(10));
    check('PUT once the upload is finished (uploaded) is a 409', late.status === 409, short(late));
  }

  /* ---------------------------------------------------------- finish --- */

  section('4. POST /upload/finish: checked with ffprobe and priced');
  {
    const mic = (await api('POST', '/api/meetings', {})).body.id;
    const micFin = await api('POST', `/api/meetings/${mic}/upload/finish`);
    check('finish on a microphone meeting is a 409', micFin.status === 409, short(micFin));
    const empty = await createUpload();
    const emptyFin = await api('POST', `/api/meetings/${empty}/upload/finish`);
    check('finish with nothing uploaded is a 409', emptyFin.status === 409 && emptyFin.body.receivedBytes === 0, short(emptyFin));

    const file = audioBytes(90);
    const id = await createUpload();
    await put(id, 0, file.length, file.subarray(0, 1_000_000));
    const early = await api('POST', `/api/meetings/${id}/upload/finish`);
    check('finish before the whole file is here is a 409 with receivedBytes', early.status === 409 && early.body.receivedBytes === 1_000_000, short(early));
    await put(id, 1_000_000, file.length, file.subarray(1_000_000));
    fs.truncateSync(srcOf(id), file.length - 10);
    const truncated = await api('POST', `/api/meetings/${id}/upload/finish`);
    check('finish when the file on disk is shorter than the record is a 409', truncated.status === 409 && truncated.body.receivedBytes === file.length - 10, short(truncated));
    fs.writeFileSync(srcOf(id), file);

    const offerEarly = await api('GET', `/api/meetings/${id}/upload/offer`);
    check('the offer before finish (setup) is a 409', offerEarly.status === 409, short(offerEarly));

    config.upload.ffprobePath = path.join(TMP, 'no-such-dir', 'ffprobe');
    const missing = await api('POST', `/api/meetings/${id}/upload/finish`);
    resetUpload();
    check(
      'ffprobe not installed is the 503 with the contract\'s message',
      missing.status === 503 && missing.body.error === 'ffmpeg is not installed on the server, so recordings cannot be converted.',
      short(missing),
    );
    check('and the meeting stays in setup', metaOf(id).status === 'setup');

    const refusals = [
      [{ FAKE_FORMAT: 'hls' }, 'an HLS playlist'],
      [{ FAKE_FORMAT: 'concat' }, 'a concat list'],
      [{ FAKE_FORMAT: 'image2' }, 'an image'],
      [{ FAKE_FORMAT: 'mov,mp4' }, 'a near-miss format name'],
      [{ FAKE_FORMAT: '__proto__' }, 'a format named like an object key'],
      [{ FAKE_NO_AUDIO: '1' }, 'no audio stream'],
      [{ FAKE_DURATION: String(config.upload.maxSeconds + 1) }, 'longer than UPLOAD_MAX_SECONDS'],
      [{ FAKE_DURATION: '0.5' }, 'shorter than a second'],
      [{ FAKE_PROBE_MODE: 'fail' }, 'ffprobe exiting with an error'],
      [{ FAKE_PROBE_MODE: 'garbage' }, 'ffprobe printing something other than JSON'],
    ];
    for (const [vars, why] of refusals) {
      setFake(vars);
      const r = await api('POST', `/api/meetings/${id}/upload/finish`);
      clearFakes();
      check(
        `422 for ${why}, with a reason that names no path`,
        r.status === 422 && typeof r.body?.error === 'string' && r.body.error.length > 20 && !r.body.error.includes(DATA) && !/upload\.src|ffprobe/.test(r.body.error),
        short(r),
      );
    }
    check('after all those refusals the meeting is still in setup', metaOf(id).status === 'setup' && metaOf(id).upload.durationSeconds === undefined);

    const at = fakeMark();
    // Slow enough to be caught converting.
    setFake({ FAKE_FFMPEG_MODE: 'slow' });
    const fin = await api('POST', `/api/meetings/${id}/upload/finish`);
    check(
      'an accepted file: 202 at once, with the meta, converting',
      fin.status === 202 && fin.body.id === id && fin.body.status === 'converting' && fin.body.upload.durationSeconds === undefined,
      short(fin),
    );
    const offerDuring = await api('GET', `/api/meetings/${id}/upload/offer`);
    const finDuring = await api('POST', `/api/meetings/${id}/upload/finish`);
    const putDuring = await put(id, 0, file.length, file.subarray(0, 10));
    check('while it converts: no offer yet (409), no second finish (409), no more pieces (409)', offerDuring.status === 409 && finDuring.status === 409 && putDuring.status === 409, `${offerDuring.status} ${finDuring.status} ${putDuring.status}`);
    await converted(id);
    clearFakes();
    const done = metaOf(id);
    check(
      'then uploaded, with the length of the converted audio',
      done.status === 'uploaded' && done.upload.durationSeconds === 90 && done.durationSeconds === 90 && done.progress === undefined,
      JSON.stringify({ status: done.status, upload: done.upload, durationSeconds: done.durationSeconds, error: done.error }),
    );
    check('audio.pcm is the converted file and upload.src is deleted', fs.existsSync(pcmOf(id)) && fs.readFileSync(pcmOf(id)).equals(file) && !fs.existsSync(srcOf(id)));
    check('ffmpeg ran once and no model was called: converting is free', fakeSince(at, 'ffmpeg').length === 1 && callsOf(id).length === 0, `${fakeSince(at, 'ffmpeg').length} ffmpeg, ${callsOf(id).length} model calls`);
    const firstOffer = await api('GET', `/api/meetings/${id}/upload/offer`);
    check('the offer: a price and nothing blocking', firstOffer.status === 200 && firstOffer.body.maxUsd > 0 && firstOffer.body.blockedBy === null && firstOffer.body.meta.status === 'uploaded', short(firstOffer));
    const probe = fakeSince(at, 'ffprobe').at(-1);
    check('ffprobe was run once, without a shell (the path with a space, $ and ; arrived whole)', fakeSince(at, 'ffprobe').length === 1 && probe.args.at(-1) === `file:${srcOf(id)}`, JSON.stringify(probe?.args.at(-1)));
    const pa = probe.args;
    const after = (flag) => pa[pa.indexOf(flag) + 1];
    check('ffprobe reads local files only (-protocol_whitelist file)', after('-protocol_whitelist') === 'file', pa.join(' '));
    check(
      'ffprobe may use only the accepted demuxers (-format_whitelist)',
      after('-format_whitelist')?.split(',').sort().join(',') === 'aac,flac,matroska,mov,mp3,ogg,wav',
      after('-format_whitelist'),
    );
    check('the browser\'s name for the file reaches no argument', !pa.some((a) => /meeting\.m4a/.test(a)));

    const offer = await api('GET', `/api/meetings/${id}/upload/offer`);
    check('the offer after a reload is the same', offer.status === 200 && offer.body.maxUsd === firstOffer.body.maxUsd && offer.body.blockedBy === null, short(offer));
    check('UPLOAD_MAX_SECONDS defaults to 4 hours', UPLOAD_DEFAULTS.maxSeconds === 14_400, String(UPLOAD_DEFAULTS.maxSeconds));
    const finAgain = await api('POST', `/api/meetings/${id}/upload/finish`);
    check('finish again once uploaded is a 409', finAgain.status === 409, short(finAgain));
  }

  /* --------------------------------------------------------- process --- */

  section('5. POST /upload/process: consent, status, limits, a lost file');
  {
    const { id } = await uploaded(audioBytes(5));
    for (const body of [undefined, {}, { consent: false }, { consent: 'true' }, { consent: 1 }, { consent: [true] }]) {
      const r = await api('POST', `/api/meetings/${id}/upload/process`, body);
      check(
        `consent ${body === undefined ? 'with no body' : JSON.stringify(body)} is a 400 with the contract's message`,
        r.status === 400 && r.body?.error === 'Confirm that everyone recorded agreed to it.',
        short(r),
      );
    }
    check('none of those started anything', metaOf(id).status === 'uploaded' && callsOf(id).length === 0, `${metaOf(id).status}, ${callsOf(id).length} model calls`);

    const setup = await createUpload();
    const notYet = await api('POST', `/api/meetings/${setup}/upload/process`, { consent: true });
    check('process before the upload is finished (setup) is a 409', notYet.status === 409, short(notYet));

    // Spending blocked.
    config.spend.monthUsd = 1e-9;
    const blockedOffer = await api('GET', `/api/meetings/${id}/upload/offer`);
    const blocked = await api('POST', `/api/meetings/${id}/upload/process`, { consent: true });
    resetLimits();
    check('the offer names the month limit', blockedOffer.body?.blockedBy === 'month', short(blockedOffer));
    check(
      'process with the month limit used up is a 409 that names it, and nothing starts',
      blocked.status === 409 && /month/.test(blocked.body?.error) && metaOf(id).status === 'uploaded',
      short(blocked),
    );
    config.spend.dayUsd = 1e-9;
    const blockedDay = await api('POST', `/api/meetings/${id}/upload/process`, { consent: true });
    resetLimits();
    check('and with the day limit used up, it names that', blockedDay.status === 409 && /today/.test(blockedDay.body?.error), short(blockedDay));

    // The converted audio lost between finish and process (an instance
    // replaced, no bucket): upload.src went at `uploaded`, so audio.pcm is all
    // there was.
    const { id: lost } = await uploaded(audioBytes(5));
    check('an uploaded meeting keeps audio.pcm and no upload.src', fs.existsSync(pcmOf(lost)) && !fs.existsSync(srcOf(lost)));
    fs.rmSync(pcmOf(lost));
    const l = await api('POST', `/api/meetings/${lost}/upload/process`, { consent: true });
    const lm = metaOf(lost);
    check('audio.pcm gone at process: 409 saying to choose the file again', l.status === 409 && l.body.receivedBytes === 0 && /again/.test(l.body.error), short(l));
    check(
      'and the meeting is back in setup, ready for the same file again, saying why',
      lm.status === 'setup' && lm.upload.receivedBytes === 0 && lm.upload.durationSeconds === undefined && lm.upload.totalBytes === 5 * 32_000 && /restarted/.test(lm.error ?? ''),
      JSON.stringify({ status: lm.status, upload: lm.upload, error: lm.error }),
    );
    check('no paid step started for it', callsOf(lost).length === 0);
    const re0 = await put(lost, 0, 5 * 32_000, audioBytes(5));
    const reFin = await api('POST', `/api/meetings/${lost}/upload/finish`);
    await converted(lost);
    check('the same file can then be uploaded and finished again', re0.status === 200 && reFin.status === 202 && metaOf(lost).status === 'uploaded', `${short(re0)} / ${short(reFin)} / ${metaOf(lost).status}`);

    // Two runs going: a third is a 429.
    const hold = deferred();
    liveAnswer = async () => {
      await hold.promise;
      return 'held text';
    };
    const a = await uploaded(audioBytes(25));
    const b = await uploaded(audioBytes(25));
    const c = await uploaded(audioBytes(25));
    const pa = await api('POST', `/api/meetings/${a.id}/upload/process`, { consent: true });
    const pb = await api('POST', `/api/meetings/${b.id}/upload/process`, { consent: true });
    check('process answers with the meta, replaying', pa.status === 200 && pa.body.status === 'replaying' && pa.body.id === a.id, short(pa));
    await until(() => callsOf(a.id, 'live-chunk').length > 0 && callsOf(b.id, 'live-chunk').length > 0);
    const again = await api('POST', `/api/meetings/${a.id}/upload/process`, { consent: true });
    check('process again on a meeting already running is a 409', again.status === 409, short(again));

    // A microphone websocket opened on it by mistake while it replays.
    const { WebSocket } = await import('ws');
    const ws = new WebSocket(`ws://127.0.0.1:${config.port}/ws?meeting=${a.id}`);
    const events = [];
    ws.on('message', (d) => events.push(JSON.parse(d.toString())));
    const opened = await within(new Promise((resolve, reject) => (ws.on('open', resolve), ws.on('error', reject))), 3_000);
    if (opened.error === undefined && !opened.timedOut) {
      await until(() => events.some((e) => e.type === 'ready'), 2_000);
      ws.send(Buffer.alloc(32_000, 9));
      await until(() => events.some((e) => e.type === 'error' || e.type === 'chunk_ack'), 2_000);
    }
    ws.close();
    check(
      'a websocket frame sent while it replays does not reach the converted audio',
      fs.statSync(pcmOf(a.id)).size === 25 * 32_000 && fs.readFileSync(pcmOf(a.id)).equals(audioBytes(25)),
      `${fs.statSync(pcmOf(a.id)).size} bytes; events ${events.map((e) => e.type).join(',')}`,
    );

    const pc =await api('POST', `/api/meetings/${c.id}/upload/process`, { consent: true });
    check('a third run while two are going is a 429', pc.status === 429 && typeof pc.body?.error === 'string', short(pc));
    check('and the third meeting is untouched, still uploaded with its audio', metaOf(c.id).status === 'uploaded' && fs.readFileSync(pcmOf(c.id)).equals(audioBytes(25)));
    // Converting takes no run slot: finishing another upload is not held up.
    const d = await createUpload();
    await sendAll(d, audioBytes(4));
    const fd = await api('POST', `/api/meetings/${d}/upload/finish`);
    await converted(d);
    check('a finish while two runs are going is still taken (202) and converts', fd.status === 202 && metaOf(d).status === 'uploaded', `${short(fd)} ${metaOf(d).status}`);
    hold.resolve();
    await settledRun(a.id);
    await settledRun(b.id);
    liveAnswer = (opts) => `words for ${opts.audioSeconds}s`;
    check('the two held runs then finish', metaOf(a.id).status === 'complete' && metaOf(b.id).status === 'complete', `${metaOf(a.id).status} ${metaOf(b.id).status}`);
    const pc2 = await api('POST', `/api/meetings/${c.id}/upload/process`, { consent: true });
    await settledRun(c.id);
    check('and the third can be processed after them', pc2.status === 200 && metaOf(c.id).status === 'complete', `${short(pc2)} ${metaOf(c.id).status}`);
  }

  /* --------------------------------------------------------- the run --- */

  section('6. The run: converted at finish, then read through the live steps without roll call, transcribed');
  {
    config.digestIntervalSeconds = 80;
    const SECONDS = 260.5; // past the ramp to 60 s chunks, with half a second at the end
    const file = audioBytes(SECONDS);
    const at = fakeMark();
    const { id, offer } = await uploaded(file, 'board.m4a');
    check('the offer is for the converted length', offer.meta.upload.durationSeconds === SECONDS, String(offer.meta.upload.durationSeconds));
    const atProcess = fakeMark();
    maxLiveInFlight = 0;
    // A model that takes a moment, so a replay that read on without waiting
    // for it would be seen to.
    liveAnswer = async (opts) => {
      await sleep(25);
      return `words for ${opts.audioSeconds}s`;
    };
    const r = await api('POST', `/api/meetings/${id}/upload/process`, { consent: true });
    check('process: 200, straight to replaying, a fresh run', r.status === 200 && r.body.status === 'replaying' && r.body.autoResumes === 0 && typeof r.body.runId === 'string', short(r));
    await settledRun(id);
    liveAnswer = (opts) => `words for ${opts.audioSeconds}s`;
    const meta = metaOf(id);
    check('the run ends complete', meta.status === 'complete', `${meta.status} ${meta.failedStage ?? ''} ${meta.error ?? ''}`);

    const ff = fakeSince(at, 'ffmpeg');
    check('ffmpeg ran once, at finish, and not again at process', ff.length === 1 && fakeSince(atProcess).length === 0, `${ff.length} ffmpeg, ${fakeSince(atProcess).length} programs after process`);
    const args = ff[0]?.args ?? [];
    const after = (flag, from = 0) => args[args.indexOf(flag, from) + 1];
    const iAt = args.indexOf('-i');
    check('ffmpeg: -nostdin', args[0] === '-nostdin', args.slice(0, 3).join(' '));
    check('ffmpeg: input from local files only (-protocol_whitelist file, before -i)', after('-protocol_whitelist') === 'file' && args.indexOf('-protocol_whitelist') < iAt);
    check(
      'ffmpeg: -format_whitelist of the accepted demuxers, before -i',
      after('-format_whitelist')?.split(',').sort().join(',') === 'aac,flac,matroska,mov,mp3,ogg,wav' && args.indexOf('-format_whitelist') < iAt,
    );
    check('ffmpeg: the input format named with -f, the one ffprobe found', args[iAt - 2] === '-f' && args[iAt - 1] === 'mov', args.slice(iAt - 2, iAt).join(' '));
    check('ffmpeg: the input is upload.src as one argument, file: protocol', args[iAt + 1] === `file:${srcOf(id)}`, args[iAt + 1]);
    check(
      'ffmpeg: 16 kHz mono s16le, no video, to stdout',
      args.includes('-vn') && after('-ar') === '16000' && after('-ac') === '1' && after('-c:a') === 'pcm_s16le' && after('-f', iAt) === 's16le' && args.at(-1) === 'pipe:1',
      args.slice(iAt + 2).join(' '),
    );
    check('ffmpeg: the browser\'s file name reaches no argument', !args.some((a) => /board/.test(a)));
    check('ffmpeg: no -t, so a recording is never cut at the limit', !args.includes('-t'), args.join(' '));

    check('upload.src is deleted once audio.pcm is complete', !fs.existsSync(srcOf(id)));
    check('audio.pcm is what ffmpeg wrote', fs.existsSync(pcmOf(id)) && fs.readFileSync(pcmOf(id)).equals(file));
    check('no temp file left in the meeting folder', !fs.readdirSync(meetingDir(id)).some((f) => /\.tmp$/.test(f)), fs.readdirSync(meetingDir(id)).join(','));
    check('durationSeconds set from the converted audio', meta.durationSeconds === SECONDS && meta.upload.durationSeconds === SECONDS, `${meta.durationSeconds} ${meta.upload.durationSeconds}`);

    const live = callsOf(id, 'live-chunk');
    const expected = expectedLiveChunks(file.length);
    check(
      'live chunks are the sizes a microphone meeting gets (liveChunkBytes), the remainder last',
      live.map((c) => c.audioSeconds).join(',') === expected.map((c) => c.seconds).join(','),
      `got ${live.map((c) => c.audioSeconds).join(',')}; want ${expected.map((c) => c.seconds).join(',')}`,
    );
    check('each live chunk waits for the one before: never two at once', maxLiveInFlight === 1, String(maxLiveInFlight));
    check('every live call was made while replaying', live.every((c) => c.meta?.status === 'replaying'), live.map((c) => c.meta?.status).join(','));
    const progressOk = live.every((c, k) => {
      const want = k === 0 ? 0 : expected[k - 1].end;
      return c.meta?.upload?.replayedSeconds === want && c.meta?.progress === `Reading through the recording: ${Math.floor(want / 60)} of 5 min`;
    });
    check(
      'replayedSeconds and progress are written as each chunk finishes',
      progressOk,
      live.map((c) => `${c.meta?.upload?.replayedSeconds}|${c.meta?.progress}`).slice(0, 4).join('; '),
    );
    check('at the end replayedSeconds is the whole recording', meta.upload.replayedSeconds === SECONDS, String(meta.upload.replayedSeconds));

    check('no roll-call model calls', callsOf(id, /roll/).length === 0, callsOf(id, /roll/).map((c) => c.label).join(','));
    check('rollCallEndedAt stays unset', meta.rollCallEndedAt === undefined && !('rollCallEndedAt' in meta), String(meta.rollCallEndedAt));
    check('no liveLimit', meta.liveLimit === undefined);

    const liveLines = jsonl(id, 'live.jsonl');
    check(
      'live.jsonl has a line per chunk, with the chunk\'s times',
      liveLines.length === expected.length &&
        liveLines.every((l, k) => Math.abs(l.end - expected[k].end) < 1e-9 && Math.abs(l.start - (expected[k].end - expected[k].seconds)) < 1e-9 && /^words for/.test(l.text)),
      JSON.stringify(liveLines.map((l) => [l.start, l.end])),
    );
    const digest = jsonl(id, 'digest.jsonl');
    check(
      'digest.jsonl has a block per summary window and a last one to the end of the recording',
      digest.length === 3 && digest[0].start === 0 && digest[0].end === 80 && digest[1].start === 80 && digest[1].end === 160 && digest[2].start === 160 && digest[2].end === SECONDS,
      JSON.stringify(digest.map((d) => [d.start, d.end])),
    );
    const snap = await api('GET', `/api/meetings/${id}`);
    check('GET /api/meetings/:id serves the live text and summaries', snap.body.live?.length === expected.length && snap.body.digest?.length === 3, `${snap.body.live?.length} ${snap.body.digest?.length}`);
    const lateOffer = await api('GET', `/api/meetings/${id}/upload/offer`);
    check('the offer once the meeting is complete is a 409', lateOffer.status === 409, short(lateOffer));

    const order = callsOf(id).map((c) => c.label.replace(/-\d+s$/, ''));
    const firstTranscribe = order.findIndex((l) => l.startsWith('transcribe'));
    check(
      'transcription starts only after the last live step, then names and minutes',
      firstTranscribe > order.lastIndexOf('live-chunk') && firstTranscribe > order.lastIndexOf('digest') && order.includes('identify-speakers') && order.at(-1) === 'draft-minutes',
      order.join(','),
    );
    check('transcription ran with the meeting in transcribing', callsOf(id, /^transcribe/).every((c) => c.meta?.status === 'transcribing'));
    config.digestIntervalSeconds = DIGEST_DEFAULT;
  }

  section('7. A failed or refused live call during a replay');
  {
    // A failed live call is skipped, as in a live meeting.
    const { id } = await uploaded(audioBytes(70));
    liveAnswer = (opts, n) => {
      if (n === 2) throw Object.assign(new Error('model says no'), { status: 400 });
      return `words for ${opts.audioSeconds}s`;
    };
    await api('POST', `/api/meetings/${id}/upload/process`, { consent: true });
    await settledRun(id);
    const m = metaOf(id);
    const lines = jsonl(id, 'live.jsonl');
    check(
      'a failed live chunk is skipped and the rest are read',
      callsOf(id, 'live-chunk').length === 4 && lines.length === 3 && lines.map((l) => l.end).join(',') === '20,60,70',
      `${callsOf(id, 'live-chunk').length} calls, lines end ${lines.map((l) => l.end).join(',')}`,
    );
    check('it is not a failure or a limit', m.status === 'complete' && m.liveLimit === undefined, `${m.status} ${m.liveLimit}`);

    // A live spending limit: the live steps stop, the transcript still runs.
    const { id: lim } = await uploaded(audioBytes(120));
    liveAnswer = (opts, n) => {
      if (n >= 3) throw new SpendLimitError('live', 'SPEND_LIMIT_MEETING_USD', { spent: 1, held: 0, needed: 1, limit: 1 });
      return `words for ${opts.audioSeconds}s`;
    };
    await api('POST', `/api/meetings/${lim}/upload/process`, { consent: true });
    await settledRun(lim);
    const lm = metaOf(lim);
    check('a live limit sets liveLimit to its scope', lm.liveLimit === 'live', String(lm.liveLimit));
    check('and stops the live steps there: no more live calls after the refused one', callsOf(lim, 'live-chunk').length === 3, String(callsOf(lim, 'live-chunk').length));
    check('the live text before it is kept', jsonl(lim, 'live.jsonl').length === 2);
    check(
      'and the transcript, names and minutes still run: not a failure',
      lm.status === 'complete' && callsOf(lim, /^transcribe/).length > 0 && lm.failedStage === undefined,
      `${lm.status} ${lm.failedStage ?? ''}`,
    );
    check('replayedSeconds stops short of the end', lm.upload.replayedSeconds < 120, String(lm.upload.replayedSeconds));
    liveAnswer = (opts) => `words for ${opts.audioSeconds}s`;

    // A day limit on a summary is a limit too.
    config.digestIntervalSeconds = 20;
    const { id: dl } = await uploaded(audioBytes(70));
    __setGeneratorForTests(async (opts) => {
      calls.push({ label: opts.label, id: opts.meetingId, meta: metaOf(opts.meetingId) });
      if (opts.label.startsWith('digest')) throw new SpendLimitError('day', 'SPEND_LIMIT_DAY_USD', { spent: 1, held: 0, needed: 1, limit: 1 });
      if (opts.label === 'live-chunk') return 'some words';
      if (opts.label.startsWith('transcribe')) return JSON.stringify({ segments: TRANSCRIPT });
      if (opts.label === 'identify-speakers') return JSON.stringify(SPEAKERS_RAW);
      return JSON.stringify(MINUTES);
    });
    await api('POST', `/api/meetings/${dl}/upload/process`, { consent: true });
    await settledRun(dl);
    stubModel();
    config.digestIntervalSeconds = DIGEST_DEFAULT;
    check('a limit on a summary call sets liveLimit too, and the run completes', metaOf(dl).liveLimit === 'day' && metaOf(dl).status === 'complete', `${metaOf(dl).liveLimit} ${metaOf(dl).status}`);
  }

  /* ------------------------------------------------- failed conversion --- */

  section('8. A failed conversion, before consent, and Try again');
  {
    /** Sent and finished with the fakes set; resolves once the conversion has ended. */
    async function finishWith(bytes, fakes) {
      const id = await createUpload();
      await sendAll(id, bytes);
      setFake(fakes);
      const fin = await api('POST', `/api/meetings/${id}/upload/finish`);
      await converted(id);
      clearFakes();
      return { id, fin };
    }

    const file = audioBytes(45);
    const { id, fin } = await finishWith(file, { FAKE_FFMPEG_MODE: 'fail' });
    let m = metaOf(id);
    check('ffmpeg failing at finish: 202, then failed at converting', fin.status === 202 && m.status === 'failed' && m.failedStage === 'converting', `${fin.status} ${m.status} ${m.failedStage}`);
    check('with a plain reason that names no path or program output', /could not be converted/.test(m.error) && !m.error.includes(DATA) && !/Invalid data/.test(m.error), m.error);
    check('upload.src is kept for Try again', fs.existsSync(srcOf(id)) && fs.readFileSync(srcOf(id)).equals(file));
    check('no audio.pcm and no temp file after the failure', !fs.existsSync(pcmOf(id)) && !fs.readdirSync(meetingDir(id)).some((f) => /\.tmp$/.test(f)), fs.readdirSync(meetingDir(id)).join(','));
    check('before consent, so no model call of any kind', callsOf(id).length === 0);
    const snap = await api('GET', `/api/meetings/${id}`);
    check('Try again is offered from converting, at $0', snap.body.retry?.from === 'converting' && snap.body.retry.maxUsd === 0 && snap.body.retry.blockedBy === null, JSON.stringify(snap.body.retry));

    const ffBefore = fakeMark();
    const retry = await api('POST', `/api/meetings/${id}/retry`);
    check('Try again starts converting again', retry.status === 200 && retry.body.status === 'converting', short(retry));
    await converted(id);
    m = metaOf(id);
    check(
      'it converts and stops at uploaded, waiting for consent again',
      m.status === 'uploaded' && m.failedStage === undefined && m.upload.durationSeconds === 45 && fakeSince(ffBefore, 'ffmpeg').length === 1,
      `${m.status} ${m.failedStage ?? ''} ${m.error ?? ''}`,
    );
    check('without any paid step: no model calls at all', callsOf(id).length === 0, callsOf(id).map((c) => c.label).join(','));
    check('the converted audio is the file, and upload.src is gone', fs.readFileSync(pcmOf(id)).equals(file) && !fs.existsSync(srcOf(id)));
    const after = await api('GET', `/api/meetings/${id}/upload/offer`);
    check('and it is priced again on the confirm screen', after.status === 200 && after.body.maxUsd > 0, short(after));

    // Try again while two paid runs are going: converting takes no slot.
    {
      const { id: busy } = await finishWith(file, { FAKE_FFMPEG_MODE: 'fail' });
      const hold = deferred();
      liveAnswer = async () => {
        await hold.promise;
        return 'held';
      };
      const a = await uploaded(audioBytes(25));
      const b = await uploaded(audioBytes(25));
      await api('POST', `/api/meetings/${a.id}/upload/process`, { consent: true });
      await api('POST', `/api/meetings/${b.id}/upload/process`, { consent: true });
      await until(() => callsOf(a.id, 'live-chunk').length > 0 && callsOf(b.id, 'live-chunk').length > 0);
      const r = await api('POST', `/api/meetings/${busy}/retry`);
      await converted(busy);
      check('Try again on a conversion while two runs are going is taken, not a 409', r.status === 200 && metaOf(busy).status === 'uploaded', `${short(r)} ${metaOf(busy).status}`);
      hold.resolve();
      await settledRun(a.id);
      await settledRun(b.id);
      liveAnswer = (opts) => `words for ${opts.audioSeconds}s`;
    }

    // The file gone before Try again: back to setup for it, and anything left
    // of the old recording goes.
    const { id: gone } = await finishWith(file, { FAKE_FFMPEG_MODE: 'fail' });
    fs.rmSync(srcOf(gone));
    fs.writeFileSync(pcmOf(gone), audioBytes(3)); // audio from an earlier attempt
    const gsnap = await api('GET', `/api/meetings/${gone}`);
    check('with upload.src gone, Try again is still offered at $0', gsnap.body.retry?.from === 'converting' && gsnap.body.retry.maxUsd === 0, JSON.stringify(gsnap.body.retry));
    const gr = await api('POST', `/api/meetings/${gone}/retry`);
    const gm = metaOf(gone);
    check(
      'Try again with upload.src gone: 409 {error, receivedBytes: 0} saying to choose the file again',
      gr.status === 409 && gr.body?.receivedBytes === 0 && /Choose the same file again/.test(gr.body?.error),
      short(gr),
    );
    check(
      'and the meeting is back in setup with nothing received, the reason on it',
      gm.status === 'setup' && gm.upload.receivedBytes === 0 && gm.failedStage === undefined && /Choose the same file again/.test(gm.error ?? ''),
      JSON.stringify({ status: gm.status, upload: gm.upload, failedStage: gm.failedStage, error: gm.error }),
    );
    check('the old audio is deleted', !fs.existsSync(pcmOf(gone)) && !fs.existsSync(srcOf(gone)));
    await sendAll(gone, file);
    const regone = await api('POST', `/api/meetings/${gone}/upload/finish`);
    await converted(gone);
    check('the same file then uploads and converts', regone.status === 202 && metaOf(gone).status === 'uploaded');

    // Longer than UPLOAD_MAX_SECONDS once decoded, though ffprobe said less:
    // refused, never cut.
    config.upload.maxSeconds = 4;
    const { id: long } = await finishWith(audioBytes(6), { FAKE_DURATION: '3' });
    resetUpload();
    const lm = metaOf(long);
    check(
      'decoding to more than UPLOAD_MAX_SECONDS: failed at converting, saying the limit',
      lm.status === 'failed' && lm.failedStage === 'converting' && /longer than 4 s, the most the app takes/.test(lm.error),
      `${lm.status} ${lm.failedStage} ${lm.error}`,
    );
    check('and never cut: no audio.pcm, no temp file', !fs.existsSync(pcmOf(long)) && !fs.readdirSync(meetingDir(long)).some((f) => /\.tmp$/.test(f)));

    // Less than a second of sound once decoded.
    const { id: tiny } = await finishWith(audioBytes(5), { FAKE_FFMPEG_MODE: 'short' });
    check(
      'less than a second of sound once decoded: failed at converting with that reason',
      metaOf(tiny).failedStage === 'converting' && /less than a second/.test(metaOf(tiny).error),
      `${metaOf(tiny).failedStage} ${metaOf(tiny).error}`,
    );

    // ffmpeg missing (ffprobe present).
    const noff = await createUpload();
    await sendAll(noff, audioBytes(5));
    config.upload.ffmpegPath = path.join(TMP, 'no-such-dir', 'ffmpeg');
    await api('POST', `/api/meetings/${noff}/upload/finish`);
    await converted(noff);
    resetUpload();
    check(
      'ffmpeg missing at conversion fails at converting with the not-installed message',
      metaOf(noff).failedStage === 'converting' && metaOf(noff).error === convert.FFMPEG_MISSING,
      `${metaOf(noff).failedStage} ${metaOf(noff).error}`,
    );
  }

  /* ----------------------------------------------------------- resume --- */

  section('9. Interrupted runs: a replay is not run again, a conversion is');
  {
    const seed = (id, meta, files = {}) => {
      fs.mkdirSync(meetingDir(id), { recursive: true });
      fs.writeFileSync(
        path.join(meetingDir(id), 'meta.json'),
        JSON.stringify({
          id,
          title: 'Seeded',
          body: '',
          location: '',
          date: '2026-12-02',
          expectedAttendees: [],
          apologies: [],
          agenda: [],
          pauses: [],
          createdAt: '2026-12-02T09:00:00.000Z',
          source: 'upload',
          ...meta,
        }),
      );
      for (const [name, contents] of Object.entries(files)) fs.writeFileSync(path.join(meetingDir(id), name), contents);
    };
    const pcm = audioBytes(30);
    const upload = { fileName: 'a.m4a', totalBytes: pcm.length, receivedBytes: pcm.length, durationSeconds: 30 };

    const R = '2026-12-02-replay01';
    seed(R, { status: 'replaying', upload: { ...upload, replayedSeconds: 10 } }, { 'audio.pcm': pcm });
    let at = fakeMark();
    await api('GET', `/api/meetings/${R}`);
    await settledRun(R);
    check(
      'a run cut off while replaying resumes at transcription, to complete',
      metaOf(R).status === 'complete' && metaOf(R).autoResumes === 1 && callsOf(R, /^transcribe/).length > 0,
      `${metaOf(R).status} ${metaOf(R).failedStage ?? ''} resumes=${metaOf(R).autoResumes}`,
    );
    check('without replaying: no live or summary calls', callsOf(R, 'live-chunk').length === 0 && callsOf(R, /^digest/).length === 0);
    check('and without converting: no ffprobe or ffmpeg', fakeSince(at).length === 0);

    const C = '2026-12-02-convert1';
    // With what a killed conversion leaves: a temp file, and no audio.pcm.
    seed(C, { status: 'converting', upload: { ...upload, durationSeconds: undefined } }, { 'upload.src': pcm, 'audio.pcm.4242.deadbeef.tmp': Buffer.alloc(5000) });
    at = fakeMark();
    await api('GET', `/api/meetings/${C}`);
    await converted(C);
    check(
      'a conversion cut off converts again and returns to uploaded',
      metaOf(C).status === 'uploaded' && fakeSince(at, 'ffmpeg').length === 1 && metaOf(C).upload.durationSeconds === 30,
      `${metaOf(C).status} ${metaOf(C).failedStage ?? ''} ${metaOf(C).error ?? ''}`,
    );
    check('without any model call: it waits for consent', callsOf(C).length === 0, callsOf(C).map((c) => c.label).join(','));
    check('the converted audio is the file and upload.src is gone', fs.readFileSync(pcmOf(C)).equals(pcm) && !fs.existsSync(srcOf(C)));
    check('the stale temp file is removed', !fs.readdirSync(meetingDir(C)).some((f) => /\.tmp$/.test(f)), fs.readdirSync(meetingDir(C)).join(','));

    const G = '2026-12-02-convert2';
    seed(G, { status: 'converting', upload }, { 'audio.pcm': audioBytes(2) });
    await api('GET', `/api/meetings/${G}`);
    await converted(G);
    check(
      'converting with upload.src gone (a restart): back to setup, saying to choose the file again',
      metaOf(G).status === 'setup' && metaOf(G).upload.receivedBytes === 0 && metaOf(G).failedStage === undefined && /restarted/.test(metaOf(G).error ?? ''),
      `${metaOf(G).status} ${metaOf(G).failedStage} ${metaOf(G).error}`,
    );
    check('no model calls for it, and the old audio deleted', callsOf(G).length === 0 && !fs.existsSync(pcmOf(G)));

    // Polled while it runs: resumed once, not again.
    const P = '2026-12-02-convert3';
    seed(P, { status: 'converting', upload }, { 'upload.src': pcm });
    at = fakeMark();
    await Promise.all(Array.from({ length: 5 }, () => api('GET', `/api/meetings/${P}`)));
    await settledRun(P);
    check('five polls of a stalled conversion convert it once', fakeSince(at, 'ffmpeg').length === 1 && metaOf(P).status === 'uploaded', `${fakeSince(at, 'ffmpeg').length} ffmpeg runs, ${metaOf(P).status}`);
  }

  /* ---------------------------------------------------------- delete --- */

  section('10. Deleting removes the uploaded file');
  {
    const id = await createUpload();
    await put(id, 0, 64_000, audioBytes(1));
    check('a part-uploaded file is on disk', fs.existsSync(srcOf(id)));
    const del = await api('DELETE', `/api/meetings/${id}`);
    check('DELETE meeting removes upload.src and the folder', del.status === 200 && !fs.existsSync(srcOf(id)) && !fs.existsSync(meetingDir(id)), short(del));

    const { id: up } = await uploaded(audioBytes(3));
    const delAudio = await api('DELETE', `/api/meetings/${up}/audio`);
    check('DELETE audio removes upload.src too', delAudio.status === 200 && !fs.existsSync(srcOf(up)), short(delAudio));
  }

  /* -------------------------------------------------------- estimates --- */

  section('11. liveReplayCeiling and priceRun');
  {
    resetLimits();
    const now = Date.now();
    const zero = liveReplayCeiling(0, now);
    const c20 = liveReplayCeiling(20, now);
    const c21 = liveReplayCeiling(21, now);
    const c600 = liveReplayCeiling(600, now);
    const c3600 = liveReplayCeiling(3600, now);
    check('the first call is a 20 s live chunk, whatever the length', c20.firstCall > 0 && c600.firstCall === c20.firstCall && c3600.firstCall === c20.firstCall, `${c20.firstCall} ${c600.firstCall}`);
    check('a recording shorter than a chunk is priced on its own length', liveReplayCeiling(5, now).firstCall < c20.firstCall);
    check('longer costs more', zero.total <= c20.total && c20.total < c21.total && c21.total < c600.total && c600.total <= c3600.total, `${zero.total} ${c20.total} ${c21.total} ${c600.total} ${c3600.total}`);
    config.spend.meetingUsd = 0.01;
    const share = Math.floor(Math.round(0.01 * 1e9) / 2);
    const capped = liveReplayCeiling(3600, now);
    check('capped at live text\'s share (half) of the meeting limit', capped.total === share, `${capped.total} ${share}`);
    config.spend.meetingUsd = 1_000;
    const big = liveReplayCeiling(3600, now);
    check('with a meeting limit out of reach, it is not capped', big.total > share && big.total < 500e9, `${big.total}`);
    resetLimits();

    const meta = { id: '2026-12-02-price001', status: 'uploaded', expectedAttendees: [], apologies: [], agenda: [], pauses: [], title: 'T', body: '', location: '', date: '2026-12-02' };
    const saved = { transcript: null, speakers: [] };
    config.spend.meetingUsd = 1_000;
    config.spend.monthUsd = 1_000;
    config.spend.dayUsd = 1_000;
    const before = liveReplayCeiling(600, now);
    const plain = await priceRun(meta, 'transcribing', 600, saved);
    const withLive = await priceRun(meta, 'transcribing', 600, saved, before);
    check(
      'priceRun adds the work before the stage to the ceiling',
      Math.abs(withLive.maxUsd - (plain.maxUsd + toUsd(before.total))) < 1e-6,
      `${withLive.maxUsd} vs ${plain.maxUsd} + ${toUsd(before.total)}`,
    );
    const conv = await priceRun(meta, 'converting', 600, saved);
    check('converting is priced as transcribing (converting itself is free)', conv.maxUsd === plain.maxUsd, `${conv.maxUsd} ${plain.maxUsd}`);
    const unknown = await priceRun(meta, 'converting', null, saved);
    check('converting an unknown length is capped by the limits, not infinite', unknown.maxUsd === 1_000, String(unknown.maxUsd));
    config.spend.meetingUsd = 0.5;
    const cappedRun = await priceRun(meta, 'transcribing', 3600, saved, liveReplayCeiling(3600, now));
    check('capped by the meeting limit', cappedRun.maxUsd === 0.5, String(cappedRun.maxUsd));
    resetLimits();

    // Whether it can start: the larger of the two first calls.
    config.spend.meetingUsd = 1_000;
    config.spend.monthUsd = 1_000;
    config.spend.dayUsd = 1_000;
    const huge = { total: 1e9, firstCall: 5e11 }; // a first call of $500
    const blockedByBefore = await priceRun(meta, 'transcribing', 60, saved, huge);
    config.spend.dayUsd = 400; // under the $500 first call
    const blockedDay = await priceRun(meta, 'transcribing', 60, saved, huge);
    check('a first call before the stage that fits is not blocked', blockedByBefore.blockedBy === null, String(blockedByBefore.blockedBy));
    check('a first call before the stage that does not fit today blocks the run', blockedDay.blockedBy === 'day', String(blockedDay.blockedBy));
    resetLimits();

    // The upload's offer is priceRun from transcribing with the live ceiling.
    config.spend.meetingUsd = 1_000;
    config.spend.monthUsd = 1_000;
    config.spend.dayUsd = 1_000;
    const { id, offer } = await uploaded(audioBytes(600));
    const m = metaOf(id);
    const expect = await priceRun(m, 'transcribing', 600, saved, liveReplayCeiling(600, Date.now()));
    check('the upload offer is the transcription ceiling plus the live ceiling', Math.abs(offer.maxUsd - expect.maxUsd) < 1e-6, `${offer.maxUsd} vs ${expect.maxUsd}`);
    const noLive = await priceRun(m, 'transcribing', 600, saved);
    check('which is more than transcription alone', offer.maxUsd > noLive.maxUsd, `${offer.maxUsd} > ${noLive.maxUsd}`);
    resetLimits();
    await api('DELETE', `/api/meetings/${id}`);
  }

  section('12. The offer is a ceiling: what a run actually reserves stays under it');
  {
    // The SDK itself stubbed, so every call goes through the real reservation
    // and the real ledger. Each call fails three times with a 503 and succeeds
    // on its last attempt: the most attempts a call can be reserved for.
    async function reservedRun(bytes, fakes = {}) {
      config.spend.meetingUsd = 1_000;
      config.spend.monthUsd = 10_000;
      config.spend.dayUsd = 10_000;
      config.digestIntervalSeconds = DIGEST_DEFAULT;
      setFake(fakes);
      const { id, offer } = await uploaded(bytes);
      const l = spend.ledger();
      const reserved = {};
      const realReserve = l.reserve.bind(l);
      l.reserve = (op) => {
        if (op.meetingId === id) reserved[op.stage] = (reserved[op.stage] ?? 0) + op.nano;
        return realReserve(op);
      };
      const attempts = new Map();
      const usage = { promptTokenCount: 1_000, candidatesTokenCount: 200, totalTokenCount: 1_200 };
      const ok = (text) => ({ text, candidates: [{ finishReason: 'STOP' }], usageMetadata: usage });
      __setGeneratorForTests(undefined);
      ai.models.generateContent = async (req) => {
        // The same request again is another attempt at the same call.
        const key = createHash('sha256').update(JSON.stringify([req.contents, req.config.responseSchema ?? null])).digest('hex');
        const n = (attempts.get(key) ?? 0) + 1;
        attempts.set(key, n);
        if (n < MAX_ATTEMPTS) throw new ApiError({ status: 503, message: 'overloaded' });
        const schema = JSON.stringify(req.config.responseSchema ?? {});
        if (/heading/.test(schema)) return ok(JSON.stringify(DIGEST));
        if (/segments/.test(schema)) return ok(JSON.stringify({ segments: TRANSCRIPT }));
        if (/speakerId/.test(schema)) return ok(JSON.stringify(SPEAKERS_RAW));
        if (req.config.responseSchema) return ok(JSON.stringify(MINUTES));
        // Live text as long as a chunk can plausibly carry, in three-byte characters.
        return ok('字'.repeat(400));
      };
      const r = await api('POST', `/api/meetings/${id}/upload/process`, { consent: true });
      await settledRun(id, 30_000);
      clearFakes();
      l.reserve = realReserve;
      ai.models.generateContent = async () => {
        throw new Error('SDK called outside section 12');
      };
      stubModel();
      resetLimits();
      const nano = (stages) => stages.reduce((n, s) => n + (reserved[s] ?? 0), 0);
      return { id, offer, r, meta: metaOf(id), reserved, liveNano: nano(['live', 'digest', 'rollcall']), allNano: nano(Object.keys(reserved)) };
    }

    const SECONDS = 420; // past the ramp, more than one summary window
    const run = await reservedRun(audioBytes(SECONDS));
    check('the run completed with every call retried to its last attempt', run.r.status === 200 && run.meta.status === 'complete', `${run.meta.status} ${run.meta.failedStage ?? ''} ${run.meta.error ?? ''}`);
    check('live steps and summaries were reserved', (run.reserved.live ?? 0) > 0 && (run.reserved.digest ?? 0) > 0, JSON.stringify(run.reserved));
    check(
      'what the live steps reserved is within liveReplayCeiling for that length',
      run.liveNano <= liveReplayCeiling(SECONDS, Date.now()).total,
      `${toUsd(run.liveNano)} <= ${toUsd(liveReplayCeiling(SECONDS, Date.now()).total)}`,
    );
    check(
      'what the whole run reserved is within the maxUsd the offer showed',
      toUsd(run.allNano) <= run.offer.maxUsd,
      `reserved $${toUsd(run.allNano)}, offered at most $${run.offer.maxUsd}`,
    );

    // BUG-2. ffprobe's length is an estimate for some files -- a VBR mp3 with
    // no Xing header is reported from its first frames' bitrate (section 14
    // shows a real one reported at 34 s that decodes to 120 s). The offer is
    // priced on that estimate; the run then reads, and pays for, the real length.
    const longer = await reservedRun(audioBytes(SECONDS), { FAKE_DURATION: '60' });
    check(
      'BUG-2 (offer understated): a file that decodes to longer than ffprobe said still costs no more than the offer',
      toUsd(longer.allNano) <= longer.offer.maxUsd,
      `ffprobe said 60 s, decoded ${longer.meta.durationSeconds} s: reserved $${toUsd(longer.allNano)}, offered at most $${longer.offer.maxUsd}`,
    );
  }

  /* ------------------------------------------------------- convert.ts --- */

  section('13. convert.ts: limits, kills and the temp file');
  {
    const dir = path.join(TMP, 'convert');
    fs.mkdirSync(dir);
    const input = path.join(dir, 'in.src');
    const dest = path.join(dir, 'audio.pcm');
    fs.writeFileSync(input, audioBytes(3));
    const tmpLeft = () => fs.readdirSync(dir).filter((f) => /\.tmp$/.test(f));
    const found = { demuxer: 'mov', durationSeconds: 3 };

    const progress = [];
    const ok = await convert.toPcm(input, found, dest, (s) => progress.push(s));
    check('toPcm writes the output and reports its size', ok.bytes === 96_000 && fs.readFileSync(dest).equals(audioBytes(3)), String(ok.bytes));
    check('progress is reported in seconds, rising', progress.length > 0 && progress.every((s, i) => i === 0 || s >= progress[i - 1]) && progress.at(-1) === 3, progress.join(','));
    check('no temp file left after success', tmpLeft().length === 0, tmpLeft().join(','));

    let at = fakeMark();
    const refused = await within(convert.toPcm(input, { demuxer: 'hls', durationSeconds: 3 }, dest), 5_000);
    check('a demuxer outside the allowlist is refused before ffmpeg runs', refused.error instanceof convert.UnsupportedRecording && fakeSince(at).length === 0, String(refused.error));
    const proto = await within(convert.toPcm(input, { demuxer: 'concat', durationSeconds: 3 }, dest), 5_000);
    check('concat is refused the same way', proto.error instanceof convert.UnsupportedRecording);

    // Output size cap: the longest recording accepted, in bytes.
    const before = fs.readFileSync(dest);
    config.upload.maxSeconds = 2;
    setFake({ FAKE_FFMPEG_MODE: 'flood' });
    at = fakeMark();
    let floodSeconds = 0;
    const flood = await within(convert.toPcm(input, found, dest, (s) => (floodSeconds = Math.max(floodSeconds, s))), 10_000);
    clearFakes();
    resetUpload();
    const floodPid = fakeSince(at, 'ffmpeg')[0]?.pid;
    check('ffmpeg writing past UPLOAD_MAX_SECONDS x 32000 bytes is stopped: RecordingTooLong', !flood.timedOut && flood.error instanceof convert.RecordingTooLong && /more than 64000 bytes/.test(flood.error.message), flood.timedOut ? 'timed out' : String(flood.error));
    // One pipe read past the cap at most (64 KiB, two seconds).
    check('stopped at the cap: nothing more than a pipe read past 2 s was taken', floodSeconds <= 2 + 65_536 / 32_000, `${floodSeconds} s passed on`);
    check('and killed', floodPid !== undefined && (await until(() => !alive(floodPid), 3_000)), String(floodPid));
    check('leaving the previous audio.pcm as it was, and no temp file', fs.existsSync(dest) && fs.readFileSync(dest).equals(before) && tmpLeft().length === 0, `${fs.existsSync(dest) ? 'audio.pcm kept' : 'audio.pcm gone'}; temp ${tmpLeft().join(',') || 'none'}`);

    // Time limit (120 s plus a tenth of the length), shortened here.
    fs.rmSync(dest, { force: true });
    shorten = { from: 120_000 + 3 * 100, to: 300 };
    setFake({ FAKE_FFMPEG_MODE: 'hang' });
    at = fakeMark();
    const hang = await within(convert.toPcm(input, found, dest), 10_000);
    clearFakes();
    shorten = null;
    const hangPid = fakeSince(at, 'ffmpeg')[0]?.pid;
    check('ffmpeg running past its time limit is stopped with an error', !hang.timedOut && hang.error && /did not finish/.test(hang.error.message), hang.timedOut ? 'timed out' : String(hang.error));
    check('and killed', hangPid !== undefined && (await until(() => !alive(hangPid), 3_000)), String(hangPid));
    check('no partial audio.pcm and no temp file after it', !fs.existsSync(dest) && tmpLeft().length === 0, fs.readdirSync(dir).join(','));

    setFake({ FAKE_FFMPEG_MODE: 'fail' });
    const failed = await within(convert.toPcm(input, found, dest), 10_000);
    clearFakes();
    check('ffmpeg exiting with an error after writing: an error, no partial audio.pcm, no temp file', failed.error && !fs.existsSync(dest) && tmpLeft().length === 0, String(failed.error));
    setFake({ FAKE_FFMPEG_MODE: 'short' });
    const tiny = await within(convert.toPcm(input, found, dest), 10_000);
    clearFakes();
    check('less than a second of output is refused as the recording\'s fault, not an audio.pcm', tiny.error instanceof convert.UnsupportedRecording && /less than a second/.test(tiny.error.message) && !fs.existsSync(dest), String(tiny.error));

    config.upload.ffmpegPath = path.join(dir, 'missing-ffmpeg');
    const noFfmpeg = await within(convert.toPcm(input, found, dest), 5_000);
    config.upload.ffprobePath = path.join(dir, 'missing-ffprobe');
    const noFfprobe = await within(convert.probe(input), 5_000);
    resetUpload();
    check('ffmpeg not found is FfmpegMissing', noFfmpeg.error instanceof convert.FfmpegMissing && tmpLeft().length === 0, String(noFfmpeg.error));
    check('ffprobe not found is FfmpegMissing', noFfprobe.error instanceof convert.FfmpegMissing, String(noFfprobe.error));

    shorten = { from: 30_000, to: 300 };
    setFake({ FAKE_PROBE_MODE: 'hang' });
    at = fakeMark();
    const probeHang = await within(convert.probe(input), 10_000);
    clearFakes();
    shorten = null;
    const probePid = fakeSince(at, 'ffprobe')[0]?.pid;
    check('ffprobe running past 30 s: refused as not a recording', probeHang.error instanceof convert.UnsupportedRecording, probeHang.timedOut ? 'timed out' : String(probeHang.error));
    check('and killed', probePid !== undefined && (await until(() => !alive(probePid), 3_000)));

    setFake({ FAKE_PROBE_MODE: 'flood' });
    at = fakeMark();
    const probeFlood = await within(convert.probe(input), 10_000);
    clearFakes();
    const floodProbePid = fakeSince(at, 'ffprobe')[0]?.pid;
    check('ffprobe printing more than 1 MiB: refused as not a recording', probeFlood.error instanceof convert.UnsupportedRecording, probeFlood.timedOut ? 'timed out' : String(probeFlood.error));
    check('and killed', floodProbePid !== undefined && (await until(() => !alive(floodProbePid), 3_000)));

    for (const [format, demuxer] of [
      ['mov,mp4,m4a,3gp,3g2,mj2', 'mov'],
      ['mp3', 'mp3'],
      ['wav', 'wav'],
      ['ogg', 'ogg'],
      ['matroska,webm', 'matroska'],
      ['flac', 'flac'],
      ['aac', 'aac'],
    ]) {
      setFake({ FAKE_FORMAT: format });
      const p = await within(convert.probe(input), 5_000);
      clearFakes();
      check(`ffprobe's ${format} is accepted and read with -f ${demuxer}`, p.value?.demuxer === demuxer && p.value.durationSeconds === 3, JSON.stringify(p.value ?? String(p.error)));
    }
    setFake({ FAKE_DURATION: String(config.upload.maxSeconds) });
    const atMax = await within(convert.probe(input), 5_000);
    setFake({ FAKE_DURATION: '1' });
    const atMin = await within(convert.probe(input), 5_000);
    clearFakes();
    check('exactly UPLOAD_MAX_SECONDS and exactly 1 s are accepted', atMax.value?.durationSeconds === config.upload.maxSeconds && atMin.value?.durationSeconds === 1, `${JSON.stringify(atMax.value ?? String(atMax.error))} ${JSON.stringify(atMin.value ?? String(atMin.error))}`);

    // A length the container does not have, or only guessed: the packets say.
    const lengthWith = async (fakes) => {
      setFake(fakes);
      const before = fakeMark();
      const p = await within(convert.probe(input), 5_000);
      const scans = fakeSince(before, 'ffprobe').filter((c) => c.args.includes('packet=pts_time,duration_time'));
      clearFakes();
      return { p, scans };
    };
    const noLength = await lengthWith({ FAKE_DURATION: 'none', FAKE_PACKETS: '7.5' });
    check('no length in the container: measured from the packets, not refused', noLength.p.value?.durationSeconds === 7.5 && noLength.scans.length === 1, JSON.stringify(noLength.p.value ?? String(noLength.p.error)));
    const scan = noLength.scans[0]?.args ?? [];
    check(
      'the packet scan is held to the same limits: local files, the accepted demuxers, -f the one found',
      scan[scan.indexOf('-protocol_whitelist') + 1] === 'file' &&
        scan[scan.indexOf('-format_whitelist') + 1]?.split(',').sort().join(',') === 'aac,flac,matroska,mov,mp3,ogg,wav' &&
        scan[scan.indexOf('-f') + 1] === 'mov' &&
        scan.at(-1) === `file:${input}`,
      scan.join(' '),
    );
    const guessed = await lengthWith({ FAKE_DURATION: '2', FAKE_GUESS: '1', FAKE_PACKETS: '9' });
    check('a length ffprobe says it guessed from the bitrate is replaced by the packets\' length', guessed.p.value?.durationSeconds === 9 && guessed.scans.length === 1, JSON.stringify(guessed.p.value ?? String(guessed.p.error)));
    const stated = await lengthWith({ FAKE_DURATION: '2', FAKE_PACKETS: '9' });
    check('a length the container states is used without a scan', stated.p.value?.durationSeconds === 2 && stated.scans.length === 0, JSON.stringify(stated.p.value ?? String(stated.p.error)));
    const unknown = await lengthWith({ FAKE_DURATION: 'none', FAKE_PACKETS: 'none' });
    check('no length anywhere: accepted with none, the conversion measures it', unknown.p.value !== undefined && unknown.p.value.durationSeconds === undefined, JSON.stringify(unknown.p.value ?? String(unknown.p.error)));
    const tooLong = await lengthWith({ FAKE_DURATION: 'none', FAKE_PACKETS: String(config.upload.maxSeconds + 60) });
    check('packets longer than UPLOAD_MAX_SECONDS: refused before converting', tooLong.p.error instanceof convert.UnsupportedRecording && /the most the app takes/.test(tooLong.p.error.message), String(tooLong.p.error ?? JSON.stringify(tooLong.p.value)));
    const tooShort = await lengthWith({ FAKE_DURATION: 'none', FAKE_PACKETS: '0.5' });
    check('packets shorter than a second: refused', tooShort.p.error instanceof convert.UnsupportedRecording && /shorter than a second/.test(tooShort.p.error.message), String(tooShort.p.error ?? JSON.stringify(tooShort.p.value)));

    // With no length known, the time limit allows for the longest recording.
    shorten = { from: 120_000 + config.upload.maxSeconds * 100, to: 300 };
    setFake({ FAKE_FFMPEG_MODE: 'hang' });
    const hangUnknown = await within(convert.toPcm(input, { demuxer: 'mov' }, dest), 10_000);
    clearFakes();
    shorten = null;
    check('with no length known, ffmpeg still has a time limit (the longest recording\'s)', !hangUnknown.timedOut && /did not finish/.test(hangUnknown.error?.message ?? ''), hangUnknown.timedOut ? 'timed out' : String(hangUnknown.error));
  }

  /* -------------------------------------------------------- real ffmpeg --- */

  section('14. Real ffmpeg and ffprobe over files they make');
  {
    const has = (bin) => spawnSync(bin, ['-version'], { stdio: 'ignore' }).status === 0;
    if (!has('ffmpeg') || !has('ffprobe')) {
      out('  SKIPPED (ffmpeg not installed): install ffmpeg to run the real-ffmpeg checks');
    } else {
      config.upload.ffmpegPath = 'ffmpeg';
      config.upload.ffprobePath = 'ffprobe';
      const dir = path.join(TMP, 'real');
      fs.mkdirSync(dir);
      const ff = (args) =>
        new Promise((resolve) => {
          const child = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] });
          let err = '';
          child.stderr.on('data', (d) => (err += d));
          child.on('close', (code) => resolve(code === 0 ? null : err.trim().slice(-300) || `exit ${code}`));
        });
      const SINE = ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=3'];
      const VIDEO = ['-f', 'lavfi', '-i', 'testsrc=duration=3:size=64x64:rate=10'];
      // Each made under its real name, then tried as upload.src is: no extension to go on.
      const audioFiles = [
        ['wav', 'a.wav', [...SINE, '-ac', '2', 'a.wav']],
        ['mp3', 'a.mp3', [...SINE, '-c:a', 'libmp3lame', 'a.mp3']],
        ['m4a (aac)', 'a.m4a', [...SINE, '-c:a', 'aac', 'a.m4a']],
        ['aac (adts)', 'a.aac', [...SINE, '-c:a', 'aac', '-f', 'adts', 'a.aac']],
        ['ogg (opus)', 'a.ogg', [...SINE, '-c:a', 'libopus', 'a.ogg']],
        ['ogg (vorbis)', 'v.ogg', [...SINE, '-c:a', 'libvorbis', 'v.ogg']],
        ['webm (opus)', 'a.webm', [...SINE, '-c:a', 'libopus', 'a.webm']],
        ['flac', 'a.flac', [...SINE, 'a.flac']],
        ['mp4 video with an audio track', 'v.mp4', [...VIDEO, ...SINE, '-c:v', 'mpeg4', '-c:a', 'aac', '-shortest', 'v.mp4']],
        ['mkv video with an audio track', 'v.mkv', [...VIDEO, ...SINE, '-c:v', 'mpeg4', '-c:a', 'flac', '-shortest', 'v.mkv']],
      ];
      const asUpload = (name) => {
        const sub = fs.mkdtempSync(path.join(dir, 'm-'));
        const to = path.join(sub, 'upload.src');
        fs.copyFileSync(path.join(dir, name), to);
        return to;
      };
      for (const [label, name, args] of audioFiles) {
        const made = await ff(args);
        if (made) {
          out(`  SKIPPED  ${label}: this ffmpeg could not make one (${made.split('\n').at(-1)})`);
          continue;
        }
        const src = asUpload(name);
        const p = await within(convert.probe(src), 30_000);
        if (!p.value) {
          check(`${label}: accepted by probe`, false, p.timedOut ? 'timed out' : String(p.error));
          continue;
        }
        const dest = path.join(path.dirname(src), 'audio.pcm');
        const c = await within(convert.toPcm(src, p.value, dest), 60_000);
        const bytes = fs.existsSync(dest) ? fs.statSync(dest).size : 0;
        const pcm = bytes ? fs.readFileSync(dest) : Buffer.alloc(0);
        let peak = 0;
        for (let i = 0; i + 1 < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
        check(
          `${label}: accepted (${p.value.demuxer}, ${p.value.durationSeconds.toFixed(2)} s) and converted to 3 s of 16 kHz mono s16le`,
          !c.error && !c.timedOut && Math.abs(bytes - 96_000) <= 3_200 && bytes % 2 === 0 && peak > 1_000,
          `${bytes} bytes, peak ${peak}${c.error ? `, ${c.error.message}` : ''}`,
        );
      }

      const refusedFiles = [];
      if (!(await ff([...VIDEO, '-c:v', 'mpeg4', 'silent.mp4']))) refusedFiles.push(['a video with no audio stream', 'silent.mp4', /no sound/]);
      fs.writeFileSync(path.join(dir, 'notes.txt'), 'Minutes of the meeting held on Tuesday.\n'.repeat(50));
      refusedFiles.push(['a text file', 'notes.txt', /not a recording/]);
      if (!(await ff(['-f', 'lavfi', '-i', 'testsrc=size=64x64', '-frames:v', '1', 'pic.png']))) refusedFiles.push(['a PNG image', 'pic.png', /not a recording/]);
      if (!(await ff(['-f', 'lavfi', '-i', 'sine=duration=0.4', 'blip.wav']))) refusedFiles.push(['a 0.4 s wav', 'blip.wav', /shorter than a second/]);
      // Playlists that point at a file that is a perfectly good recording.
      const target = path.join(dir, 'a.wav');
      fs.writeFileSync(path.join(dir, 'list.m3u8'), `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:3\n#EXTINF:3.0,\n${target}\n#EXT-X-ENDLIST\n`);
      refusedFiles.push(['an HLS playlist pointing at a local wav', 'list.m3u8', /not a recording/]);
      fs.writeFileSync(path.join(dir, 'list.ffconcat'), `ffconcat version 1.0\nfile '${target}'\n`);
      refusedFiles.push(['an ffconcat list pointing at a local wav', 'list.ffconcat', /not a recording/]);
      for (const [label, name, reason] of refusedFiles) {
        const src = asUpload(name);
        const p = await within(convert.probe(src), 30_000);
        check(`${label}: refused with a reason`, p.error instanceof convert.UnsupportedRecording && reason.test(p.error.message), p.value ? `accepted as ${JSON.stringify(p.value)}` : String(p.error));
      }
      // Even told it is an accepted format, ffmpeg must not follow a playlist.
      for (const name of ['list.m3u8', 'list.ffconcat']) {
        const src = asUpload(name);
        const dest = path.join(path.dirname(src), 'audio.pcm');
        const c = await within(convert.toPcm(src, { demuxer: 'wav', durationSeconds: 3 }, dest), 30_000);
        check(`${name} converted with -f wav does not read the file it lists`, Boolean(c.error) && !fs.existsSync(dest), c.error ? c.error.message.slice(0, 120) : 'converted');
      }

      // BUG-1. A webm written as it is recorded -- by a browser's
      // MediaRecorder, or any muxer that cannot seek back -- has no length in
      // its header. ffprobe then reports none, and finish refuses the file.
      if (!(await ff(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=5', '-c:a', 'libopus', '-live', '1', '-f', 'webm', 'live.webm']))) {
        const src = asUpload('live.webm');
        const p = await within(convert.probe(src), 30_000);
        check(
          'BUG-1 (webm refused): a 5 s webm with no length in its header, as browsers record, is accepted',
          p.value !== undefined && Math.abs(p.value.durationSeconds - 5) < 0.5,
          p.value ? JSON.stringify(p.value) : String(p.error),
        );
      }

      // BUG-2. A VBR mp3 with no Xing header: ffprobe estimates its length from
      // the first frames' bitrate. Loud noise first, then silence, so the
      // estimate is far too short -- and the offer is priced on it.
      if (
        !(await ff([
          '-f', 'lavfi', '-i', 'anoisesrc=d=5:a=0.9', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono',
          '-filter_complex', '[0][1]concat=n=2:v=0:a=1[o]', '-map', '[o]', '-t', '120',
          '-ar', '44100', '-ac', '1', '-c:a', 'libmp3lame', '-q:a', '0', '-write_xing', '0', 'vbr.mp3',
        ]))
      ) {
        const src = asUpload('vbr.mp3');
        const p = await within(convert.probe(src), 30_000);
        const dest = path.join(path.dirname(src), 'audio.pcm');
        const c = p.value ? await within(convert.toPcm(src, p.value, dest), 60_000) : {};
        const decoded = fs.existsSync(dest) ? fs.statSync(dest).size / 32_000 : 0;
        check(
          'BUG-2 (offer understated): the length the offer is priced on is the length that is converted and processed, for a VBR mp3 without a Xing header',
          p.value !== undefined && decoded > 0 && Math.abs(p.value.durationSeconds - decoded) <= decoded * 0.1,
          `ffprobe ${p.value?.durationSeconds?.toFixed(1)} s, converted ${decoded.toFixed(1)} s${c.error ? `, ${c.error.message}` : ''}`,
        );
      }
      resetUpload();
    }
  }
  /* ------------------------------------------------------------ clips --- */

  section('15. Quote clips play the sentence at `at` (#11)');
  {
    // Each tenth of a second of audio holds its own number, so a clip's first
    // sample says where it starts and its length where it ends.
    const C = '2026-12-02-clip0001';
    fs.mkdirSync(meetingDir(C), { recursive: true });
    fs.writeFileSync(
      path.join(meetingDir(C), 'meta.json'),
      JSON.stringify({ id: C, status: 'complete', title: 'Clips', body: '', location: '', date: '2026-12-02', expectedAttendees: [], apologies: [], agenda: [], pauses: [], createdAt: '2026-12-02T09:00:00.000Z' }),
    );
    const pcm = Buffer.alloc(200 * 32_000);
    for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.floor(i / 1_600) + 1, i * 2);
    fs.writeFileSync(pcmOf(C), pcm);
    const writeTranscript = (t) => fs.writeFileSync(path.join(meetingDir(C), 'transcript.json'), typeof t === 'string' ? t : JSON.stringify(t));
    async function clip(query) {
      const r = await fetch(`${BASE}/api/meetings/${C}/clip?${query}`);
      const b = Buffer.from(await r.arrayBuffer());
      if (r.status !== 200 || b.length <= 44) return { status: r.status };
      const from = (b.readInt16LE(44) - 1) / 10;
      return { status: 200, from, to: from + (b.length - 44) / 32_000 };
    }
    const near = (got, from, to) => got.status === 200 && Math.abs(got.from - from) < 0.051 && Math.abs(got.to - to) < 0.051;
    const show = (got) => (got.status === 200 ? `${got.from.toFixed(2)}..${got.to.toFixed(2)}` : `HTTP ${got.status}`);
    const expect = async (why, query, from, to) => {
      const got = await clip(query);
      check(`${why}: ${from}..${to}`, near(got, from, to), show(got));
    };

    await expect('no transcript: ±6 s around at', 'at=12', 6, 18);
    writeTranscript([
      { start: 0.5, end: 3, speaker: 'Speaker 1', text: 'first' },
      { start: 10, end: 14.5, speaker: 'Speaker 1', text: 'a' },
      { start: 20, end: 80, speaker: 'Speaker 1', text: 'a monologue never split' },
      { start: 100.4, end: 103, speaker: 'Speaker 2', text: 'b' },
      { start: 150, end: 152, speaker: 'Speaker 1', text: 'c' },
      { start: 151, end: 156, speaker: 'Speaker 2', text: 'd, over c' },
    ]);
    await expect('at inside a segment: its start - 1 to its end + 1', 'at=12', 9, 15.5);
    await expect('pad is ignored when a segment is found', 'at=12&pad=2', 9, 15.5);
    await expect('at 1 s before a segment still means it', 'at=9', 9, 15.5);
    await expect('at 0.9 s after a segment still means it', 'at=15.4', 9, 15.5);
    await expect('at 1.5 s from any segment: ±6 s instead', 'at=16', 10, 22);
    await expect('at rounded to the second before a segment starting at .4', 'at=100', 99.4, 104);
    await expect('a 60 s segment is capped at 30 s from the clip start', 'at=20', 19, 49);
    await expect('a segment near 0 starts the clip at 0, not before', 'at=0', 0, 4);
    await expect('two overlapping segments: the one starting nearest at', 'at=151.2', 150, 157);
    await expect('containing beats nearby', 'at=150', 149, 153);
    await expect('nothing near, pad=2', 'at=180&pad=2', 178, 182);
    await expect('pad below 2 is 2', 'at=180&pad=1', 178, 182);
    await expect('pad above 30 is 30, cut at the end of the recording', 'at=180&pad=100', 150, 200);
    await expect('pad not a number is 6', 'at=180&pad=abc', 174, 186);
    writeTranscript('{not json');
    await expect('an unreadable transcript: ±6 s', 'at=12', 6, 18);
    writeTranscript({ segments: [{ start: 10, end: 14 }] });
    await expect('a transcript that is not a list: ±6 s', 'at=12', 6, 18);
    writeTranscript([null, 7, { start: 'x', end: 13 }, { start: 13, end: 11 }, { start: 11, end: 13 }]);
    await expect('junk rows are skipped, the good one used', 'at=12', 10, 14);
    const bad = await clip('at=-1');
    check('a negative at is a 400', bad.status === 400, show(bad));
  }

  /* ----------------------------------------------- live text → timings --- */

  section('16. An upload\'s replayed live text places its transcript (#11)');
  {
    // Speech in three bursts, one in each 20 s live chunk, silence between.
    const SECONDS = 60;
    const BURSTS = [
      [3, 8],
      [24, 30],
      [45, 52],
    ];
    const pcm = Buffer.alloc(SECONDS * 32_000);
    for (const [from, to] of BURSTS) {
      for (let i = from * 16_000; i < to * 16_000; i++) pcm.writeInt16LE(Math.round(Math.sin(i / 3) * 9_000), i * 2);
    }
    const WORDS = [
      'alpha bravo charlie delta echo',
      'foxtrot golf hotel india juliet',
      'kilo lima mike november oscar',
    ];
    // The model's own times are well off: the second and third sentences
    // early, where only silence is.
    const MODEL_TIMES = [
      [0, 2],
      [10, 13],
      [31, 34],
    ];
    const { id } = await uploaded(pcm);
    liveAnswer = (_opts, n) => WORDS[n - 1] ?? '';
    transcriptFor = (opts) =>
      opts.meetingId === id
        ? MODEL_TIMES.map(([start, end], k) => ({ start, end, speaker: `Speaker ${k + 1}`, text: WORDS[k] }))
        : TRANSCRIPT;
    const mark = serverLog.length;
    await api('POST', `/api/meetings/${id}/upload/process`, { consent: true });
    await settledRun(id);
    liveAnswer = (opts) => `words for ${opts.audioSeconds}s`;
    transcriptFor = () => TRANSCRIPT;
    const live = jsonl(id, 'live.jsonl');
    check('the replay wrote one live line per chunk, with its words', live.length === 3 && live.every((l, k) => l.text === WORDS[k]), JSON.stringify(live.map((l) => [l.start, l.end, l.text])));
    const line = serverLog.slice(mark).find((l) => l.startsWith(`[align] ${id}:`));
    check('the transcript was aligned by the live text', /: live, 3 of 3 segments matched to live text/.test(line ?? ''), line ?? 'no [align] line');
    let saved = [];
    try {
      saved = JSON.parse(fs.readFileSync(path.join(meetingDir(id), 'transcript.json'), 'utf8'));
    } catch {}
    check(
      'and each sentence moved onto its own burst of speech, within 1.5 s',
      saved.length === 3 && saved.every((s, k) => Math.abs(s.start - BURSTS[k][0]) <= 1.5 && Math.abs(s.end - BURSTS[k][1]) <= 1.5),
      JSON.stringify(saved.map((s) => [s.start, s.end])),
    );
  }

  /* ----------------------------------------------------------- bucket --- */

  section('17. With a bucket: the converted audio outlives the instance');
  {
    const { Bucket: GcsBucket, File: GcsFile } = await import('@google-cloud/storage');
    const { Ledger, fileLedgerStorage } = await import('../dist/ledger.js');
    const { wavHeader } = await import('../dist/wav.js');

    // Cloud Storage held in memory, with the order things were written in.
    const bucket = new Map();
    const generations = new Map();
    const generation = (name) => generations.get(name) ?? (bucket.has(name) ? 1 : 0);
    const writes = [];
    const rangeReads = [];
    const downloads = [];
    let failExists = false;
    const proto = GcsFile.prototype;
    const realProto = {
      save: proto.save,
      exists: proto.exists,
      download: proto.download,
      getMetadata: proto.getMetadata,
      delete: proto.delete,
      createWriteStream: proto.createWriteStream,
      createReadStream: proto.createReadStream,
      getFiles: GcsBucket.prototype.getFiles,
    };
    const stored = (name, contents) => {
      bucket.set(name, contents);
      generations.set(name, generation(name) + 1);
      let status;
      if (name.endsWith('/meta.json')) {
        try {
          status = JSON.parse(contents.toString('utf8')).status;
        } catch {}
      }
      writes.push({ name, status });
    };
    const audioName = (id) => `meetings/${id}/audio.wav`;
    const metaName = (id) => `meetings/${id}/meta.json`;
    const ledgerDir = path.join(TMP, 'bucket-ledger');
    fs.mkdirSync(ledgerDir);
    const realRetention = config.retainAudioDays;

    try {
      config.gcsBucket = 'NOT A REAL BUCKET';
      config.retainAudioDays = 30;
      spend.__setLedgerForTests(new Ledger({ storage: fileLedgerStorage(ledgerDir), limits: () => config.spend }));
      proto.save = async function (contents, options) {
        const expected = options?.preconditionOpts?.ifGenerationMatch;
        if (expected !== undefined && String(generation(this.name)) !== String(expected)) {
          throw Object.assign(new Error('precondition failed'), { code: 412 });
        }
        stored(this.name, Buffer.from(contents));
        this.metadata = { ...(this.metadata ?? {}), generation: String(generation(this.name)) };
      };
      proto.getMetadata = async function () {
        if (!bucket.has(this.name)) throw Object.assign(new Error('not found'), { code: 404 });
        return [{ size: bucket.get(this.name).length, generation: String(generation(this.name)) }];
      };
      proto.exists = async function () {
        if (failExists && this.name.endsWith('/audio.wav')) throw Object.assign(new Error('storage unavailable'), { code: 503 });
        return [bucket.has(this.name)];
      };
      proto.download = async function () {
        downloads.push(this.name);
        if (!bucket.has(this.name)) throw Object.assign(new Error('not found'), { code: 404 });
        return [bucket.get(this.name)];
      };
      proto.delete = async function () {
        bucket.delete(this.name);
        return [{}];
      };
      proto.createWriteStream = function () {
        const chunks = [];
        const name = this.name;
        return new Writable({
          write(chunk, _encoding, done) {
            chunks.push(chunk);
            done();
          },
          final(done) {
            stored(name, Buffer.concat(chunks));
            done();
          },
        });
      };
      proto.createReadStream = function (opts = {}) {
        const all = bucket.get(this.name) ?? Buffer.alloc(0);
        rangeReads.push({ name: this.name, start: opts.start, end: opts.end });
        return Readable.from([all.subarray(opts.start ?? 0, (opts.end ?? all.length - 1) + 1)]);
      };
      GcsBucket.prototype.getFiles = async function (query = {}) {
        return [[...bucket.keys()].filter((n) => n.startsWith(query.prefix ?? '')).map((n) => this.file(n))];
      };

      // Converted, then archived before `uploaded`.
      const file = audioBytes(30);
      const { id } = await uploaded(file);
      const object = bucket.get(audioName(id));
      check(
        'the converted audio is in the bucket as a WAV of exactly the converted bytes',
        object !== undefined && object.subarray(0, 44).equals(wavHeader(file.length)) && object.subarray(44).equals(file),
        object ? `${object.length} bytes` : 'no object',
      );
      const audioAt = writes.findIndex((w) => w.name === audioName(id));
      const uploadedAt = writes.findIndex((w) => w.name === metaName(id) && w.status === 'uploaded');
      check(
        'archived before the bucket ever says uploaded',
        audioAt >= 0 && uploadedAt > audioAt,
        writes.filter((w) => w.name.includes(id)).map((w) => `${w.name.split('/').pop()}${w.status ? `:${w.status}` : ''}`).join(', '),
      );
      check('the bucket\'s meta.json is uploaded', JSON.parse(bucket.get(metaName(id)).toString()).status === 'uploaded');

      // The instance replaced: process restores the audio from the bucket.
      fs.rmSync(pcmOf(id));
      let seenAtFirstLiveCall = null;
      liveAnswer = (opts, n) => {
        if (n === 1) seenAtFirstLiveCall = fs.existsSync(pcmOf(id)) ? fs.readFileSync(pcmOf(id)) : null;
        return `words for ${opts.audioSeconds}s`;
      };
      const reads = rangeReads.length;
      const dls = downloads.length;
      const p = await api('POST', `/api/meetings/${id}/upload/process`, { consent: true });
      await settledRun(id);
      liveAnswer = (opts) => `words for ${opts.audioSeconds}s`;
      check('process with no local audio but a copy in the bucket: 200, replaying', p.status === 200 && p.body.status === 'replaying', short(p));
      check('the audio was restored byte for byte before the live steps read it', seenAtFirstLiveCall !== null && seenAtFirstLiveCall.equals(file), seenAtFirstLiveCall ? `${seenAtFirstLiveCall.length} bytes` : 'no audio.pcm');
      check(
        'by a streamed range read past the header, never a whole download',
        rangeReads.slice(reads).some((r) => r.name === audioName(id) && r.start === 44) && !downloads.slice(dls).includes(audioName(id)),
        JSON.stringify(rangeReads.slice(reads)),
      );
      check('and the run completes', metaOf(id).status === 'complete' && callsOf(id, 'live-chunk').length === 2, `${metaOf(id).status} ${metaOf(id).error ?? ''}`);

      // The bucket cannot be asked: 503, and nothing is deleted.
      const { id: b2 } = await uploaded(file);
      fs.rmSync(pcmOf(b2));
      failExists = true;
      const unavailable = await api('POST', `/api/meetings/${b2}/upload/process`, { consent: true });
      failExists = false;
      const m2 = metaOf(b2);
      check('a bucket check that fails is a 503, not a reset', unavailable.status === 503 && /could not be checked/.test(unavailable.body?.error), short(unavailable));
      check(
        'and nothing is deleted: still uploaded, the copy still in the bucket',
        m2.status === 'uploaded' && m2.upload.receivedBytes === file.length && bucket.get(audioName(b2))?.subarray(44).equals(file),
        JSON.stringify({ status: m2.status, upload: m2.upload, inBucket: bucket.has(audioName(b2)) }),
      );
      const recovered = await api('POST', `/api/meetings/${b2}/upload/process`, { consent: true });
      await settledRun(b2);
      check('once the bucket answers, the same meeting processes', recovered.status === 200 && metaOf(b2).status === 'complete', `${short(recovered)} ${metaOf(b2).status}`);

      // RETAIN_AUDIO_DAYS=0: nothing goes to the bucket before consent.
      config.retainAudioDays = 0;
      const { id: b3 } = await uploaded(file);
      check('with RETAIN_AUDIO_DAYS=0 the converted audio is not archived before consent', !bucket.has(audioName(b3)) && metaOf(b3).status === 'uploaded', [...bucket.keys()].filter((k) => k.includes(b3)).join(','));
      fs.rmSync(pcmOf(b3));
      const lost = await api('POST', `/api/meetings/${b3}/upload/process`, { consent: true });
      check('so an instance lost before consent means choosing the file again (409, setup)', lost.status === 409 && lost.body?.receivedBytes === 0 && metaOf(b3).status === 'setup', short(lost));
      check('and the bucket is told: its meta.json says setup', JSON.parse(bucket.get(metaName(b3)).toString()).status === 'setup');
      config.retainAudioDays = 30;

      // A reset to setup deletes the old audio here and in the bucket.
      const seedOld = (sid, meta) => {
        fs.mkdirSync(meetingDir(sid), { recursive: true });
        fs.writeFileSync(
          path.join(meetingDir(sid), 'meta.json'),
          JSON.stringify({
            id: sid, title: 'Old', body: '', location: '', date: '2026-12-02', expectedAttendees: [], apologies: [], agenda: [], pauses: [],
            createdAt: '2026-12-02T09:00:00.000Z', source: 'upload',
            upload: { fileName: 'old.m4a', totalBytes: file.length, receivedBytes: file.length, durationSeconds: 30 },
            ...meta,
          }),
        );
        fs.writeFileSync(pcmOf(sid), audioBytes(3));
        stored(audioName(sid), Buffer.concat([wavHeader(96_000), audioBytes(3)]));
        stored(`meetings/${sid}/pieces/01.audio.wav`, Buffer.concat([wavHeader(96_000), audioBytes(3)]));
      };
      const leftIn = (sid) => [...bucket.keys()].filter((k) => k.startsWith(`meetings/${sid}/`) && k.endsWith('audio.wav'));

      const R = '2026-12-02-bucketr1';
      seedOld(R, { status: 'failed', failedStage: 'converting', error: 'The recording could not be converted.' });
      const retry = await api('POST', `/api/meetings/${R}/retry`);
      check('Try again with the file gone: 409, back to setup', retry.status === 409 && retry.body?.receivedBytes === 0 && metaOf(R).status === 'setup', short(retry));
      check('the old audio is deleted here and in the bucket, pieces too', !fs.existsSync(pcmOf(R)) && leftIn(R).length === 0, leftIn(R).join(',') || 'none left');

      const V = '2026-12-02-bucketv1';
      seedOld(V, { status: 'converting' });
      await api('GET', `/api/meetings/${V}`);
      await converted(V);
      check('a conversion resumed with its file gone: back to setup', metaOf(V).status === 'setup' && metaOf(V).upload.receivedBytes === 0, `${metaOf(V).status} ${metaOf(V).error ?? ''}`);
      check('the old audio is deleted here and in the bucket', !fs.existsSync(pcmOf(V)) && leftIn(V).length === 0, leftIn(V).join(',') || 'none left');

      const L = (await uploaded(file)).id;
      fs.rmSync(pcmOf(L));
      bucket.delete(audioName(L));
      fs.writeFileSync(srcOf(L), Buffer.alloc(10)); // a leftover the reset must clear too
      const lostBoth = await api('POST', `/api/meetings/${L}/upload/process`, { consent: true });
      check('no audio here or in the bucket at process: 409, setup, leftovers deleted', lostBoth.status === 409 && metaOf(L).status === 'setup' && !fs.existsSync(srcOf(L)), short(lostBoth));
    } finally {
      Object.assign(proto, {
        save: realProto.save,
        exists: realProto.exists,
        download: realProto.download,
        getMetadata: realProto.getMetadata,
        delete: realProto.delete,
        createWriteStream: realProto.createWriteStream,
        createReadStream: realProto.createReadStream,
      });
      GcsBucket.prototype.getFiles = realProto.getFiles;
      config.gcsBucket = undefined;
      config.retainAudioDays = realRetention;
      spend.__setLedgerForTests(undefined);
      liveAnswer = (opts) => `words for ${opts.audioSeconds}s`;
    }
  }
} catch (err) {
  console.log = real.log;
  real.error('\nFATAL', err);
  real.error(`server log, last lines:\n  ${serverLog.slice(-15).join('\n  ')}`);
  failures++;
} finally {
  console.log = real.log;
  console.warn = real.warn;
  console.error = real.error;
}

out(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`} (${passes} passed)\n`);
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(failures === 0 ? 0 : 1);
