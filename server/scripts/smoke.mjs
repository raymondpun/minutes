/**
 * End-to-end smoke test of everything that does not require a real GCP project:
 * server boot, meeting creation, websocket audio ingestion, PCM persistence,
 * WAV framing, and markdown rendering of the minutes.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { WebSocket } from 'ws';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'minutes-smoke-'));
const PORT = 8199;
const BASE = `http://127.0.0.1:${PORT}`;

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

const server = spawn('node', ['dist/index.js'], {
  cwd: path.join(ROOT, 'server'),
  env: {
    ...process.env,
    GOOGLE_CLOUD_PROJECT: 'smoke-test-project',
    GOOGLE_CLOUD_LOCATION: 'us-central1',
    // An exported bucket must not reach the server under test. Empty rather than
    // absent, so a .env cannot put it back.
    GCS_BUCKET: '',
    PORT: String(PORT),
    DATA_DIR: DATA,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let serverLog = '';
server.stdout.on('data', (d) => (serverLog += d));
server.stderr.on('data', (d) => (serverLog += d));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForBoot() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return await r.json();
    } catch {}
    await sleep(250);
  }
  throw new Error(`server never booted:\n${serverLog}`);
}

try {
  console.log('\n1. Server boot');
  const health = await waitForBoot();
  check('health endpoint responds', health.ok === true);
  check('reports project', health.project === 'smoke-test-project');
  check('reports model', health.models.transcribe.startsWith('gemini-'), health.models.transcribe);
  check('reports a digest model', Boolean(health.models.digest), health.models.digest);
  check('reports audio retention', typeof health.retainAudioDays === 'number', `${health.retainAudioDays} days`);
  check(
    'flags segmented mode without GCS_BUCKET',
    health.singlePassTranscription === false,
  );

  console.log('\n2. Meeting creation');
  const created = await (
    await fetch(`${BASE}/api/meetings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Q3 Board Meeting',
        body: 'Board of Directors',
        location: 'Boardroom 28/F',
        date: '2026-08-02',
        expectedAttendees: ['Raymond Pun', 'Cheryl Lau'],
        agenda: 'Apologies\nQ3 financials\nAOB',
      }),
    })
  ).json();
  check('meeting created with id', typeof created.id === 'string', created.id);
  check('status is setup', created.status === 'setup');
  check('agenda split into 3 items', created.agenda?.length === 3, JSON.stringify(created.agenda));
  check(
    'attendees parsed',
    created.expectedAttendees?.length === 2,
    JSON.stringify(created.expectedAttendees),
  );

  console.log('\n3. Path traversal is rejected');
  const evil = await fetch(`${BASE}/api/meetings/..%2f..%2fetc`);
  check('traversal id refused with 400', evil.status === 400, `status ${evil.status}`);
  const missing = await fetch(`${BASE}/api/meetings/2020-01-01-deadbeef`);
  check('unknown meeting is 404', missing.status === 404, `status ${missing.status}`);

  console.log('\n4. Websocket audio ingestion');
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?meeting=${created.id}`);
  const events = [];
  await new Promise((resolve, reject) => {
    ws.on('open', resolve);
    ws.on('error', reject);
    setTimeout(() => reject(new Error('ws open timeout')), 5000);
  });
  ws.on('message', (d) => events.push(JSON.parse(d.toString())));

  // 3 seconds of 440 Hz tone at 16 kHz mono, sent as 1-second frames.
  const RATE = 16000;
  for (let sec = 0; sec < 3; sec++) {
    const frame = new Int16Array(RATE);
    for (let i = 0; i < RATE; i++) {
      frame[i] = Math.round(Math.sin((2 * Math.PI * 440 * (sec * RATE + i)) / RATE) * 8000);
    }
    ws.send(Buffer.from(frame.buffer));
    await sleep(120);
  }
  await sleep(600);

  const pcmFile = path.join(DATA, 'meetings', created.id, 'audio.pcm');
  const size = fs.existsSync(pcmFile) ? fs.statSync(pcmFile).size : 0;
  check('audio persisted to disk', size === 3 * RATE * 2, `${size} bytes, expected ${3 * RATE * 2}`);
  check('ready event received', events.some((e) => e.type === 'ready'));
  const acks = events.filter((e) => e.type === 'chunk_ack');
  check('chunk acks received', acks.length === 3, `${acks.length} acks`);
  check(
    'elapsed seconds reported correctly',
    Math.abs((acks.at(-1)?.seconds ?? 0) - 3) < 0.01,
    `${acks.at(-1)?.seconds}s`,
  );
  check(
    'no live transcription fired under 20s',
    !events.some((e) => e.type === 'live'),
  );
  ws.close();
  await sleep(200);

  console.log('\n4b. Roll call, pause and resume');
  const started = await (await fetch(`${BASE}/api/meetings/${created.id}/start`, { method: 'POST' })).json();
  check('start enters roll call', started.status === 'roll_call', started.status);
  const rolled = await (await fetch(`${BASE}/api/meetings/${created.id}/roll-call-done`, { method: 'POST' })).json();
  check('roll call marks its end position', Math.abs(rolled.rollCallEndedAt - 3) < 0.01, `${rolled.rollCallEndedAt}s`);
  check('moves into recording', rolled.status === 'recording');
  const paused = await (await fetch(`${BASE}/api/meetings/${created.id}/pause`, { method: 'POST' })).json();
  check('pause records the position', paused.pauses?.length === 1 && Math.abs(paused.pauses[0].at - 3) < 0.01, JSON.stringify(paused.pauses));
  check('status is paused', paused.status === 'paused');
  const resumed = await (await fetch(`${BASE}/api/meetings/${created.id}/resume`, { method: 'POST' })).json();
  check('resume returns to recording', resumed.status === 'recording');
  check('pause marks are kept', resumed.pauses?.length === 1);

  // Reasons, and pause and resume safe to repeat (#27).
  const post = async (route, body) => {
    const r = await fetch(`${BASE}/api/meetings/${created.id}/${route}`, {
      method: 'POST',
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
    return { status: r.status, meta: await r.json() };
  };
  const first = paused.pauses?.[0] ?? {};
  check(
    'a pause with no body is stored as manual, with its wall time and the phase to return to',
    first.reason === 'manual' && !Number.isNaN(Date.parse(first.pausedAt)) && first.resumeTo === 'recording',
    JSON.stringify(first),
  );
  check('resume sets resumedAt on that pause', !Number.isNaN(Date.parse(resumed.pauses?.[0]?.resumedAt)), JSON.stringify(resumed.pauses?.[0]));
  const again = await post('resume');
  check('resume when already recording: 200, nothing changed', again.status === 200 && again.meta.status === 'recording' && JSON.stringify(again.meta.pauses) === JSON.stringify(resumed.pauses), `${again.status} ${JSON.stringify(again.meta.pauses)}`);
  const muted = await post('pause', { reason: 'muted' });
  check('a pause with a reason stores it', muted.status === 200 && muted.meta.pauses.at(-1)?.reason === 'muted', JSON.stringify(muted.meta.pauses.at(-1)));
  const twice = await post('pause', { reason: 'stalled' });
  check('pause when already paused: 200, no new entry, the first reason kept', twice.status === 200 && twice.meta.status === 'paused' && twice.meta.pauses.length === 2 && twice.meta.pauses.at(-1).reason === 'muted', `${twice.status} ${JSON.stringify(twice.meta.pauses)}`);
  await post('resume');
  for (const bad of ['<script>', 123, null, 'hidden']) {
    const r = await post('pause', { reason: bad });
    check(`an invalid reason (${JSON.stringify(bad)}) is stored as manual`, r.status === 200 && r.meta.pauses.at(-1)?.reason === 'manual', `${r.status} ${JSON.stringify(r.meta.pauses.at(-1))}`);
    await post('resume');
  }
  const notJson = await fetch(`${BASE}/api/meetings/${created.id}/pause`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'muted' });
  const notJsonMeta = await notJson.json();
  check('a body that is not JSON is manual', notJson.status === 200 && notJsonMeta.pauses.at(-1)?.reason === 'manual', `${notJson.status} ${JSON.stringify(notJsonMeta.pauses?.at(-1))}`);
  await post('resume');

  // A pause in the roll call returns to it, and the roll call still ends.
  const rc = await (await fetch(`${BASE}/api/meetings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Roll call pause' }),
  })).json();
  const rcPost = async (route, body) => {
    const r = await fetch(`${BASE}/api/meetings/${rc.id}/${route}`, {
      method: 'POST',
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
    return { status: r.status, meta: await r.json() };
  };
  const early = await rcPost('pause');
  check('pause before recording starts is refused', early.status === 409, `${early.status}`);
  await rcPost('start');
  const rcPaused = await rcPost('pause', { reason: 'interrupted' });
  check('a pause in the roll call remembers it', rcPaused.meta.status === 'paused' && rcPaused.meta.pauses.at(-1)?.resumeTo === 'roll_call', JSON.stringify(rcPaused.meta.pauses));
  const rcResumed = await rcPost('resume');
  check('and resume returns to the roll call', rcResumed.status === 200 && rcResumed.meta.status === 'roll_call', `${rcResumed.status} ${rcResumed.meta.status}`);
  const rcAgain = await rcPost('resume');
  check('resume when already in the roll call: 200, nothing changed', rcAgain.status === 200 && rcAgain.meta.status === 'roll_call' && rcAgain.meta.pauses.length === 1, `${rcAgain.status} ${rcAgain.meta.status}`);
  const rcDone = await rcPost('roll-call-done');
  check('the roll call then ends as usual, marking where', rcDone.meta.status === 'recording' && typeof rcDone.meta.rollCallEndedAt === 'number', JSON.stringify(rcDone.meta));
  // The transcript download shows the gap where it was (#27).
  fs.writeFileSync(
    path.join(DATA, 'meetings', rc.id, 'transcript.json'),
    JSON.stringify([
      { start: 0, end: 2, speaker: 'Speaker 1', text: 'hello' },
      { start: 2, end: 4, speaker: 'Speaker 2', text: 'world' },
    ]),
  );
  const txt = await fetch(`${BASE}/api/meetings/${rc.id}/transcript.txt`);
  const txtLines = (await txt.text()).replace(/^\ufeff/, '').split('\n');
  check(
    'transcript.txt has a gap row at the pause, then the transcript',
    txt.status === 200 &&
      /^\[00:00\] Not recorded: \d\d:\d\d–\d\d:\d\d \(1 min\) — the microphone was taken, probably by a call$/.test(txtLines[0]) &&
      txtLines[1] === '[00:00] Speaker 1: hello' &&
      txtLines[2] === '[00:02] Speaker 2: world' &&
      txtLines.length === 3,
    JSON.stringify(txtLines),
  );
  const rcGone = await fetch(`${BASE}/api/meetings/${rc.id}`, { method: 'DELETE' });
  check('(the roll-call meeting is deleted)', rcGone.ok, `${rcGone.status}`);

  // A meta.json written before pauses had reasons, wall times or resumeTo: a
  // meeting left paused with `{ at }` alone (#27).
  const OLD = '2026-08-02-oldpause';
  fs.mkdirSync(path.join(DATA, 'meetings', OLD), { recursive: true });
  fs.writeFileSync(
    path.join(DATA, 'meetings', OLD, 'meta.json'),
    JSON.stringify({
      id: OLD, title: 'Old pause', body: '', location: '', date: '2026-08-02', status: 'paused',
      createdAt: '2026-08-02T09:00:00Z', startedAt: '09:00', expectedAttendees: [], apologies: [], agenda: [],
      pauses: [{ at: 2 }],
    }),
  );
  fs.writeFileSync(
    path.join(DATA, 'meetings', OLD, 'transcript.json'),
    JSON.stringify([
      { start: 0, end: 2, speaker: 'Speaker 1', text: 'before' },
      { start: 2, end: 4, speaker: 'Speaker 2', text: 'after' },
    ]),
  );
  const oldGet = await fetch(`${BASE}/api/meetings/${OLD}`);
  const oldSnap = await oldGet.json();
  check(
    'an old meta.json with { at } pauses loads as it is',
    oldGet.status === 200 && oldSnap.meta?.status === 'paused' && JSON.stringify(oldSnap.meta?.pauses) === '[{"at":2}]',
    `${oldGet.status} ${JSON.stringify(oldSnap.meta?.pauses)}`,
  );
  const oldTxt = await fetch(`${BASE}/api/meetings/${OLD}/transcript.txt`);
  const oldLines = (await oldTxt.text()).replace(/^﻿/, '').split('\n');
  check(
    'its transcript.txt says "Recording paused here" at the pause',
    oldTxt.status === 200 &&
      JSON.stringify(oldLines) ===
        JSON.stringify(['[00:00] Speaker 1: before', '[00:02] Recording paused here', '[00:02] Speaker 2: after']),
    JSON.stringify(oldLines),
  );
  const oldResume = await fetch(`${BASE}/api/meetings/${OLD}/resume`, { method: 'POST' });
  const oldResumed = await oldResume.json();
  check(
    'and resume, with no resumeTo saved, returns to recording and stamps only resumedAt',
    oldResume.status === 200 &&
      oldResumed.status === 'recording' &&
      oldResumed.pauses?.length === 1 &&
      oldResumed.pauses[0].at === 2 &&
      !Number.isNaN(Date.parse(oldResumed.pauses[0].resumedAt)) &&
      Object.keys(oldResumed.pauses[0]).sort().join() === 'at,resumedAt',
    `${oldResume.status} ${oldResumed.status} ${JSON.stringify(oldResumed.pauses)}`,
  );
  const oldGone = await fetch(`${BASE}/api/meetings/${OLD}`, { method: 'DELETE' });
  check('(the old meeting is deleted)', oldGone.ok, `${oldGone.status}`);

  console.log('\n4c. Audio clips for evidence playback');
  const clip = await fetch(`${BASE}/api/meetings/${created.id}/clip?at=2&pad=2`);
  check('clip returns audio', clip.status === 200 && clip.headers.get('content-type') === 'audio/wav', `${clip.status}`);
  const clipBytes = Buffer.from(await clip.arrayBuffer());
  check('clip is a valid WAV', clipBytes.toString('ascii', 0, 4) === 'RIFF');
  // Requested 0s..4s but only 3s exists, so the clip is clamped to what there is.
  check('clip clamped to available audio', clipBytes.length === 44 + 3 * 32000, `${clipBytes.length} bytes`);
  const badClip = await fetch(`${BASE}/api/meetings/${created.id}/clip`);
  check('clip without a position is rejected', badClip.status === 400, `${badClip.status}`);

  console.log('\n5. Meeting snapshot');
  const snap = await (await fetch(`${BASE}/api/meetings/${created.id}`)).json();
  check('audio duration reported', Math.abs(snap.audioSeconds - 3) < 0.01, `${snap.audioSeconds}s`);
  check('audio marked available', snap.audioAvailable === true);
  check('transcript empty before processing', snap.transcript.length === 0);

  console.log('\n6. Audio deletion');
  const goneClip0 = null; void goneClip0;
  await fetch(`${BASE}/api/meetings/${created.id}/audio`, { method: 'DELETE' });
  check('pcm removed', !fs.existsSync(pcmFile));
  const afterDelete = await (await fetch(`${BASE}/api/meetings/${created.id}`)).json();
  check('meta survives audio deletion', afterDelete.meta.id === created.id);
  const goneClip = await fetch(`${BASE}/api/meetings/${created.id}/clip?at=2`);
  check('clip 404s once the audio is gone', goneClip.status === 404, `${goneClip.status}`);

  console.log('\n7. Meeting list');
  const list = await (await fetch(`${BASE}/api/meetings`)).json();
  check('meeting appears in list', list.some((m) => m.id === created.id));
} catch (err) {
  console.error('\nFATAL', err);
  console.error(serverLog);
  failures++;
} finally {
  server.kill('SIGTERM');
  await sleep(300);
  server.kill('SIGKILL');
  fs.rmSync(DATA, { recursive: true, force: true });
}

console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`}\n`);
process.exit(failures === 0 ? 0 : 1);
