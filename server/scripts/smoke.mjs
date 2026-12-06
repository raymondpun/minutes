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
  check(
    'with no audio since the last pause, the pause reuses its entry: first pausedAt kept, resumedAt cleared (R4)',
    muted.meta.pauses.length === 1 &&
      muted.meta.pauses[0].at === first.at &&
      muted.meta.pauses[0].pausedAt === first.pausedAt &&
      !('resumedAt' in muted.meta.pauses[0]) &&
      muted.meta.pauses[0].resumeTo === 'recording',
    JSON.stringify(muted.meta.pauses),
  );
  const twice = await post('pause', { reason: 'stalled' });
  check('pause when already paused: 200, no new entry, the first reason kept', twice.status === 200 && twice.meta.status === 'paused' && JSON.stringify(twice.meta.pauses) === JSON.stringify(muted.meta.pauses) && twice.meta.pauses.at(-1).reason === 'muted', `${twice.status} ${JSON.stringify(twice.meta.pauses)}`);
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

  // R3: a pause the phone made but the server never heard of, sent with the
  // resume. Audio is added between them so each is its own entry.
  {
    // A meeting of its own, so the audio added here changes nothing later.
    const r3 = await (await fetch(`${BASE}/api/meetings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Reported pauses' }),
    })).json();
    const post = async (route, body) => {
      const r = await fetch(`${BASE}/api/meetings/${r3.id}/${route}`, {
        method: 'POST',
        ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      });
      return { status: r.status, meta: await r.json() };
    };
    await post('start');
    await post('roll-call-done');
    const pcm = path.join(DATA, 'meetings', r3.id, 'audio.pcm');
    fs.writeFileSync(pcm, Buffer.alloc(3 * 32_000));
    const addAudio = (seconds) => fs.appendFileSync(pcm, Buffer.alloc(seconds * 32_000));
    const createdMs = Date.parse(r3.createdAt);
    const iso = (ms) => new Date(ms).toISOString();
    const keys = (p) => Object.keys(p ?? {}).sort().join();

    const start = (await post('resume')).meta;
    addAudio(1);
    // The phone's own clock, written with an offset: stored as the server's
    // ISO string. A moment after the meeting was created, and before now.
    await sleep(30);
    const sentAt = createdMs + 10;
    const plus8 = new Date(sentAt + 8 * 3_600_000).toISOString().replace('Z', '+08:00');
    const t0 = Date.now();
    const one = await post('resume', { pause: { reason: 'muted', pausedAt: plus8 } });
    const t1 = Date.now();
    const added = one.meta.pauses?.at(-1);
    check(
      'resume while recording, with a pause: 200, appended as paused and already resumed (R3)',
      one.status === 200 &&
        one.meta.status === 'recording' &&
        one.meta.pauses.length === start.pauses.length + 1 &&
        added.at === 4 &&
        added.reason === 'muted' &&
        added.pausedAt === iso(sentAt) &&
        Date.parse(added.resumedAt) >= t0 - 5 && Date.parse(added.resumedAt) <= t1 + 5 &&
        added.resumeTo === 'recording' &&
        keys(added) === 'at,pausedAt,reason,resumeTo,resumedAt',
      `${one.status} ${JSON.stringify(added)}`,
    );
    check(
      'and its row says how long, with no clock times',
      /^Not recorded for about \d+ min — the microphone was taken, probably by a call$/.test(
        (await import('../dist/pauses.js')).gapRow(added),
      ),
    );

    const same = await post('resume', { pause: { reason: 'stalled', pausedAt: iso(createdMs + 200) } });
    const merged = same.meta.pauses?.at(-1);
    check(
      'with no audio since, the reported pause gives the last entry the new resumedAt: first pausedAt kept (R4)',
      same.status === 200 &&
        same.meta.pauses.length === one.meta.pauses.length &&
        merged.at === 4 &&
        merged.reason === 'stalled' &&
        merged.pausedAt === iso(sentAt) &&
        Date.parse(merged.resumedAt) >= Date.parse(added.resumedAt),
      JSON.stringify(merged),
    );

    addAudio(1);
    const bad = await post('resume', { pause: { reason: '<script>', pausedAt: iso(createdMs + 300) } });
    check(
      'an invalid reason in it is stored as manual',
      bad.status === 200 && bad.meta.pauses.at(-1).at === 5 && bad.meta.pauses.at(-1).reason === 'manual',
      JSON.stringify(bad.meta.pauses.at(-1)),
    );

    addAudio(1);
    const f0 = Date.now();
    const future = await post('resume', { pause: { reason: 'muted', pausedAt: '2099-01-01T00:00:00Z' } });
    const f1 = Date.now();
    const fp = future.meta.pauses.at(-1);
    check(
      'a pausedAt after now is clamped to now',
      future.status === 200 && fp.at === 6 && Date.parse(fp.pausedAt) >= f0 - 5 && Date.parse(fp.pausedAt) <= f1 + 5,
      JSON.stringify(fp),
    );

    // R7: this pause began after the last one ended, so a time before that
    // resume (or before the meeting was created) is that resume.
    addAudio(1);
    const early = await post('resume', { pause: { reason: 'muted', pausedAt: '2020-01-01T00:00:00Z' } });
    check(
      'a pausedAt before the last pause\'s resume is clamped to that resume, not to the meeting\'s creation (R7)',
      early.status === 200 &&
        early.meta.pauses.at(-1).at === 7 &&
        early.meta.pauses.at(-1).pausedAt === fp.resumedAt &&
        Date.parse(fp.resumedAt) > createdMs,
      `${JSON.stringify(early.meta.pauses.at(-1))} last resumed ${fp.resumedAt}`,
    );
    addAudio(1);
    const between = new Date(Date.parse(early.meta.pauses.at(-1).resumedAt) + 1);
    await sleep(5);
    const kept = await post('resume', { pause: { reason: 'muted', pausedAt: between.toISOString() } });
    check(
      'a pausedAt after the last resume and before now is kept (R7)',
      kept.status === 200 && kept.meta.pauses.at(-1).at === 8 && kept.meta.pauses.at(-1).pausedAt === between.toISOString(),
      JSON.stringify(kept.meta.pauses.at(-1)),
    );
    {
      // A meeting with no pauses yet: the creation is the only bound.
      const fresh = await (await fetch(`${BASE}/api/meetings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'First reported pause' }),
      })).json();
      const freshPost = (route, body) =>
        fetch(`${BASE}/api/meetings/${fresh.id}/${route}`, {
          method: 'POST',
          ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
        }).then((r) => r.json());
      await freshPost('start');
      const firstReported = await freshPost('resume', { pause: { reason: 'muted', pausedAt: '2020-01-01T00:00:00Z' } });
      check(
        'with no earlier pause, a pausedAt before the meeting was created is clamped to its creation (R7)',
        firstReported.pauses?.length === 1 && firstReported.pauses[0].pausedAt === fresh.createdAt,
        JSON.stringify(firstReported.pauses),
      );
      await fetch(`${BASE}/api/meetings/${fresh.id}`, { method: 'DELETE' });
    }

    addAudio(1);
    const u0 = Date.now();
    const garbled = await post('resume', { pause: { reason: 'ended', pausedAt: 'yesterday<script>' } });
    const u1 = Date.now();
    const gp = garbled.meta.pauses.at(-1);
    check(
      'an unreadable pausedAt is now, and never stored as sent',
      garbled.status === 200 && gp.at === 9 && gp.reason === 'ended' && Date.parse(gp.pausedAt) >= u0 - 5 && Date.parse(gp.pausedAt) <= u1 + 5,
      JSON.stringify(gp),
    );

    addAudio(1);
    const before = garbled.meta.pauses;
    let unchanged = true;
    for (const body of [{}, { pause: null }, { pause: 'muted' }, { pause: ['muted'] }, { pause: 3 }]) {
      const r = await post('resume', body);
      unchanged &&= r.status === 200 && r.meta.status === 'recording' && JSON.stringify(r.meta.pauses) === JSON.stringify(before);
    }
    check('with no pause object in the body, resume while recording changes nothing', unchanged);

    // A meeting the server knows is paused: the pause in the body is ignored.
    const paused2 = await post('pause', { reason: 'muted' });
    const resumed2 = await post('resume', { pause: { reason: 'stalled', pausedAt: iso(createdMs + 400) } });
    const last2 = resumed2.meta.pauses.at(-1);
    check(
      'resume while paused ignores a pause in the body: only resumedAt is added',
      resumed2.status === 200 &&
        resumed2.meta.status === 'recording' &&
        resumed2.meta.pauses.length === paused2.meta.pauses.length &&
        last2.reason === 'muted' &&
        last2.pausedAt === paused2.meta.pauses.at(-1).pausedAt &&
        !Number.isNaN(Date.parse(last2.resumedAt)),
      JSON.stringify(last2),
    );

    // R6: the phone's id for each pause, so a late or repeated report of the
    // same pause is recognised.
    {
      const missedId = 'Mi55ed_Pause-001';
      addAudio(1);
      const body = { pause: { reason: 'muted', pausedAt: new Date().toISOString(), pauseId: missedId } };
      const before = (await post('resume')).meta.pauses;
      const firstReport = await post('resume', body);
      check(
        'a missed pause reported with its id is recorded with it as `id` (R6)',
        firstReport.status === 200 &&
          firstReport.meta.status === 'recording' &&
          firstReport.meta.pauses.length === before.length + 1 &&
          firstReport.meta.pauses.at(-1).id === missedId &&
          firstReport.meta.pauses.at(-1).reason === 'muted',
        `${firstReport.status} ${JSON.stringify(firstReport.meta.pauses.at(-1))}`,
      );
      // The reviewer's first scenario: the same resume sent again after more
      // audio arrived. Without the id it would be a second gap at a new place.
      addAudio(1);
      const secondReport = await post('resume', body);
      check(
        'a second resume carrying the same missed pause, after audio grew, adds nothing (R6)',
        secondReport.status === 200 &&
          secondReport.meta.status === 'recording' &&
          JSON.stringify(secondReport.meta.pauses) === JSON.stringify(firstReport.meta.pauses),
        `${secondReport.status} ${JSON.stringify(secondReport.meta.pauses.slice(-2))}`,
      );
      // The reviewer's second scenario: the pause request itself, landing
      // after the resume that reported it. Pausing now would stop a recording
      // that has carried on.
      addAudio(1);
      const latePause = await post('pause', { reason: 'muted', pauseId: missedId });
      check(
        'a late /pause with an id the resume already recorded leaves the meeting recording and adds no entry (R6)',
        latePause.status === 200 &&
          latePause.meta.status === 'recording' &&
          JSON.stringify(latePause.meta.pauses) === JSON.stringify(firstReport.meta.pauses),
        `${latePause.status} ${latePause.meta.status} ${JSON.stringify(latePause.meta.pauses.slice(-2))}`,
      );

      // A pause that did get through: stored with its id, and a retry of it
      // landing after the resume changes nothing.
      addAudio(1);
      const ownId = 'OwnPause_0000002';
      const paused3 = await post('pause', { reason: 'stalled', pauseId: ownId });
      check(
        '/pause stores a valid pauseId as `id` (R6)',
        paused3.status === 200 && paused3.meta.status === 'paused' && paused3.meta.pauses.at(-1).id === ownId && paused3.meta.pauses.at(-1).reason === 'stalled',
        JSON.stringify(paused3.meta.pauses.at(-1)),
      );
      const resumed3 = await post('resume');
      addAudio(1);
      const retry = await post('pause', { reason: 'stalled', pauseId: ownId });
      check(
        'a retry of a pause already recorded, landing after the resume: 200, still recording, nothing added (R6)',
        retry.status === 200 && retry.meta.status === 'recording' && JSON.stringify(retry.meta.pauses) === JSON.stringify(resumed3.meta.pauses),
        `${retry.status} ${retry.meta.status}`,
      );

      // A bad id is ignored as though absent: the pause still happens.
      addAudio(1);
      const longId = await post('pause', { reason: 'muted', pauseId: 'a'.repeat(41) });
      check(
        'a /pause with a 41-character id is still a pause, stored with no id (R6)',
        longId.status === 200 && longId.meta.status === 'paused' && longId.meta.pauses.length === retry.meta.pauses.length + 1 && !('id' in longId.meta.pauses.at(-1)),
        `${longId.status} ${JSON.stringify(longId.meta.pauses.at(-1))}`,
      );
      const afterLong = await post('resume');
      addAudio(1);
      const unicode = await post('resume', { pause: { reason: 'muted', pausedAt: new Date().toISOString(), pauseId: 'pauséidé12' } });
      check(
        'a reported pause with a unicode id is still recorded, with no id (R6)',
        unicode.status === 200 && unicode.meta.pauses.length === afterLong.meta.pauses.length + 1 && !('id' in unicode.meta.pauses.at(-1)),
        JSON.stringify(unicode.meta.pauses.at(-1)),
      );

      // An old client sends no id: everything works as before, and a repeat
      // after more audio is a new entry, since nothing says it is the same.
      addAudio(1);
      const oldBody = { pause: { reason: 'ended', pausedAt: new Date().toISOString() } };
      const old1 = await post('resume', oldBody);
      addAudio(1);
      const old2 = await post('resume', oldBody);
      check(
        'an old client with no ids: a reported pause is recorded with no id, and a repeat after more audio is another (R6)',
        old1.status === 200 &&
          old1.meta.pauses.length === unicode.meta.pauses.length + 1 &&
          !('id' in old1.meta.pauses.at(-1)) &&
          old2.status === 200 &&
          old2.meta.pauses.length === old1.meta.pauses.length + 1,
        `${old1.meta.pauses.length} ${old2.meta.pauses.length}`,
      );
      addAudio(1);
      const oldPause = await post('pause', { reason: 'muted' });
      const oldResume = await post('resume');
      check(
        'an old client\'s /pause and /resume with no id: paused, then recording, one entry with no id (R6)',
        oldPause.status === 200 && oldPause.meta.status === 'paused' && !('id' in oldPause.meta.pauses.at(-1)) &&
          oldPause.meta.pauses.length === old2.meta.pauses.length + 1 &&
          oldResume.status === 200 && oldResume.meta.status === 'recording',
      );

      // A pause that merges into the one before it (no audio between) keeps
      // its id too, so a repeat of the resume that reported it, or its own
      // late /pause, is still recognised.
      addAudio(1);
      const fId = 'FirstPause_00001';
      const gId = 'MergedPause_0002';
      await post('pause', { reason: 'manual', pauseId: fId });
      await post('resume');
      const gBody = { pause: { reason: 'muted', pausedAt: new Date().toISOString(), pauseId: gId } };
      const gReported = await post('resume', gBody);
      const fg = gReported.meta.pauses.at(-1);
      check(
        'a missed pause at the same place as the last merges into it, keeping both ids (R6)',
        gReported.status === 200 &&
          gReported.meta.pauses.length === oldResume.meta.pauses.length + 1 &&
          fg.id === fId &&
          JSON.stringify(fg.ids) === JSON.stringify([gId]),
        JSON.stringify(fg),
      );
      addAudio(2);
      const gAgain = await post('resume', gBody);
      check(
        'the same resume again, after 2 s of audio, adds nothing: the merged-away id is known (R6)',
        gAgain.status === 200 &&
          gAgain.meta.status === 'recording' &&
          JSON.stringify(gAgain.meta.pauses) === JSON.stringify(gReported.meta.pauses),
        `${gAgain.status} ${JSON.stringify(gAgain.meta.pauses.slice(-2))}`,
      );
      addAudio(1);
      const gLate = await post('pause', { reason: 'muted', pauseId: gId });
      check(
        'a late /pause with the merged-away id leaves the meeting recording and adds nothing (R6)',
        gLate.status === 200 &&
          gLate.meta.status === 'recording' &&
          JSON.stringify(gLate.meta.pauses) === JSON.stringify(gReported.meta.pauses),
        `${gLate.status} ${gLate.meta.status} ${JSON.stringify(gLate.meta.pauses.slice(-2))}`,
      );
      const transcriptTxt = await (await fetch(`${BASE}/api/meetings/${r3.id}/transcript.txt`)).text();
      check(
        'no pause id, own or merged, appears in transcript.txt (R6)',
        ![fId, gId, missedId, ownId].some((s) => transcriptTxt.includes(s)) && transcriptTxt.includes('Not recorded for about'),
      );
    }
    await fetch(`${BASE}/api/meetings/${r3.id}`, { method: 'DELETE' });
  }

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
  const earlyResume = await rcPost('resume', { pause: { reason: 'muted', pausedAt: new Date().toISOString() } });
  const rcSetup = await (await fetch(`${BASE}/api/meetings/${rc.id}`)).json();
  check(
    'resume with a pause before recording starts is refused, and records nothing',
    earlyResume.status === 409 && rcSetup.meta.pauses.length === 0,
    `${earlyResume.status} ${JSON.stringify(rcSetup.meta.pauses)}`,
  );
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
      txtLines[0] === '[00:00] Not recorded for about 1 min — the microphone was taken, probably by a call' &&
      txtLines[1] === '[00:00] Speaker 1: hello' &&
      txtLines[2] === '[00:02] Speaker 2: world' &&
      txtLines.length === 3,
    JSON.stringify(txtLines),
  );
  // A pause reported with the resume during the roll call returns to it.
  {
    const rc2 = await (await fetch(`${BASE}/api/meetings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Roll call reported pause' }),
    })).json();
    await fetch(`${BASE}/api/meetings/${rc2.id}/start`, { method: 'POST' });
    const r = await fetch(`${BASE}/api/meetings/${rc2.id}/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pause: { reason: 'interrupted', pausedAt: rc2.createdAt } }),
    });
    const m = await r.json();
    check(
      'resume in the roll call, with a pause: recorded with resumeTo roll_call, and still in the roll call (R3)',
      r.status === 200 && m.status === 'roll_call' && m.pauses.length === 1 && m.pauses[0].resumeTo === 'roll_call' && m.pauses[0].reason === 'interrupted' && m.pauses[0].pausedAt === rc2.createdAt,
      `${r.status} ${m.status} ${JSON.stringify(m.pauses)}`,
    );
    await fetch(`${BASE}/api/meetings/${rc2.id}`, { method: 'DELETE' });
  }

  // R4: a record at the cap stays at it, through both routes, and pausing
  // still works.
  {
    const CAP = '2026-08-03-pausecap';
    fs.mkdirSync(path.join(DATA, 'meetings', CAP), { recursive: true });
    const full = Array.from({ length: 200 }, (_, i) => ({
      at: i * 0.5, reason: 'manual', pausedAt: '2026-08-03T09:00:00.000Z', resumedAt: '2026-08-03T09:01:00.000Z', resumeTo: 'recording',
    }));
    fs.writeFileSync(
      path.join(DATA, 'meetings', CAP, 'meta.json'),
      JSON.stringify({
        id: CAP, title: 'Cap', body: '', location: '', date: '2026-08-03', status: 'recording',
        createdAt: '2026-08-03T08:00:00.000Z', startedAt: '08:00', expectedAttendees: [], apologies: [], agenda: [],
        pauses: full,
      }),
    );
    fs.writeFileSync(path.join(DATA, 'meetings', CAP, 'audio.pcm'), Buffer.alloc(110 * 32_000));
    const capPost = async (route, body) => {
      const r = await fetch(`${BASE}/api/meetings/${CAP}/${route}`, {
        method: 'POST',
        ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      });
      return { status: r.status, meta: await r.json() };
    };
    const capPaused = await capPost('pause', { reason: 'muted' });
    const capLast = capPaused.meta.pauses?.at(-1);
    check(
      'at 200 pauses a new pause is not refused: it folds into the last entry (R4)',
      capPaused.status === 200 &&
        capPaused.meta.status === 'paused' &&
        capPaused.meta.pauses.length === 200 &&
        capLast.at === 99.5 &&
        capLast.reason === 'muted' &&
        // R8: folded at a different position, so no wall times: they would
        // span the 10 s recorded between the two pauses.
        !('pausedAt' in capLast) &&
        !('resumedAt' in capLast),
      `${capPaused.status} ${capPaused.meta.pauses?.length} ${JSON.stringify(capLast)}`,
    );
    const capResumed = await capPost('resume');
    fs.appendFileSync(path.join(DATA, 'meetings', CAP, 'audio.pcm'), Buffer.alloc(32_000));
    const capReported = await capPost('resume', { pause: { reason: 'stalled', pausedAt: new Date().toISOString() } });
    const capReportedLast = capReported.meta.pauses?.at(-1);
    check(
      'and a pause reported with a resume folds too, with no wall times (R8)',
      capResumed.status === 200 && capResumed.meta.status === 'recording' &&
        capReported.status === 200 && capReported.meta.pauses.length === 200 && capReportedLast.reason === 'stalled' &&
        capReportedLast.at === 99.5 && !('pausedAt' in capReportedLast) && !('resumedAt' in capReportedLast),
      `${capReported.status} ${capReported.meta.pauses?.length} ${JSON.stringify(capReportedLast)}`,
    );
    const capTxt = await fetch(`${BASE}/api/meetings/${CAP}/transcript.txt`);
    const capLines = (await capTxt.text()).replace(/^﻿/, '').split('\n');
    check(
      'the folded entry\'s row in transcript.txt is "Recording paused here", the others keep their minutes (R8)',
      capTxt.status === 200 &&
        capLines.length === 200 &&
        capLines.at(-1) === '[01:39] Recording paused here' &&
        capLines.at(-2) === '[01:39] Not recorded for about 1 min — paused',
      JSON.stringify(capLines.slice(-2)),
    );
    await fetch(`${BASE}/api/meetings/${CAP}`, { method: 'DELETE' });
  }

  // R7 when the last entry has no usable resume: the time it paused at is the
  // bound; with no bound at all, the reported pause has no pausedAt. Written
  // to disk, since the server always stamps both times itself.
  {
    const seed = (id, createdAt, pauses) => {
      fs.mkdirSync(path.join(DATA, 'meetings', id), { recursive: true });
      fs.writeFileSync(
        path.join(DATA, 'meetings', id, 'meta.json'),
        JSON.stringify({
          id, title: 'Bounds', body: '', location: '', date: '2026-08-04', status: 'recording',
          createdAt, startedAt: '08:00', expectedAttendees: [], apologies: [], agenda: [], pauses,
        }),
      );
      fs.writeFileSync(path.join(DATA, 'meetings', id, 'audio.pcm'), Buffer.alloc(5 * 32_000));
    };
    const report = async (id, pausedAt) => {
      const r = await fetch(`${BASE}/api/meetings/${id}/resume`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pause: { reason: 'muted', pausedAt } }),
      });
      return { status: r.status, meta: await r.json() };
    };

    const LASTPAUSED = '2026-08-04-lastpaus';
    seed(LASTPAUSED, '2026-08-04T08:00:00.000Z', [{ at: 1, reason: 'manual', pausedAt: '2026-08-04T09:00:00.000Z', resumeTo: 'recording' }]);
    const clamped = await report(LASTPAUSED, '2026-08-04T08:30:00Z');
    check(
      'a last entry with no resume: a reported time before it paused is clamped to that, not to creation (R7)',
      clamped.status === 200 && clamped.meta.pauses.length === 2 && clamped.meta.pauses[1].at === 5 &&
        clamped.meta.pauses[1].pausedAt === '2026-08-04T09:00:00.000Z',
      `${clamped.status} ${JSON.stringify(clamped.meta.pauses?.at(-1))}`,
    );
    await fetch(`${BASE}/api/meetings/${LASTPAUSED}`, { method: 'DELETE' });

    const NOBOUND = '2026-08-04-nobound1';
    // Created "after now" (a bad clock), and a last entry with no times, as a
    // fold past the cap leaves it.
    seed(NOBOUND, '2099-01-01T00:00:00.000Z', [{ at: 1, reason: 'manual', resumeTo: 'recording' }]);
    const r0 = Date.now();
    const unbounded = await report(NOBOUND, '2026-08-04T08:30:00Z');
    const r1 = Date.now();
    const added = unbounded.meta.pauses?.at(-1);
    const noBoundTxt = (await (await fetch(`${BASE}/api/meetings/${NOBOUND}/transcript.txt`)).text()).replace(/^﻿/, '').split('\n');
    check(
      'with no bound usable, the reported pause is stored with no pausedAt, not now, and reads "Recording paused here" (R7)',
      unbounded.status === 200 &&
        unbounded.meta.status === 'recording' &&
        unbounded.meta.pauses.length === 2 &&
        added.at === 5 &&
        added.reason === 'muted' &&
        !('pausedAt' in added) &&
        Date.parse(added.resumedAt) >= r0 - 5 && Date.parse(added.resumedAt) <= r1 + 5 &&
        noBoundTxt.at(-1) === '[00:05] Recording paused here',
      `${unbounded.status} ${JSON.stringify(added)} ${JSON.stringify(noBoundTxt)}`,
    );
    await fetch(`${BASE}/api/meetings/${NOBOUND}`, { method: 'DELETE' });
  }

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
