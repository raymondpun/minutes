/**
 * Pipeline logic tests with the model stubbed out.
 *
 * These do not test the prompts -- nothing here can tell you whether Gemini
 * honours "write 口語, never 書面語", and only a real recording can. What they
 * do test is everything that happens to the model's output afterwards, which
 * until now could only run during an actual meeting: shifting segment
 * timestamps across an 8-minute boundary, de-duplicating the overlap, carrying
 * speaker labels forward, refusing a hallucinated speaker, and deciding whether
 * the result is confident enough to draft without stopping to ask.
 */
// Assigned, not defaulted: nothing here may run against a real project.
process.env.GOOGLE_CLOUD_PROJECT = 'pipeline-test';

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'minutes-pipeline-'));
process.env.DATA_DIR = DATA;

// A different model for every stage, so a stage reading another stage's setting
// is visible. By default most of them share a model and it would not be.
for (const stage of ['LIVE', 'DIGEST', 'TRANSCRIBE', 'IDENTIFY', 'MINUTES']) {
  process.env[`MODEL_${stage}`] = `model-for-${stage.toLowerCase()}`;
}

const { __setGeneratorForTests, ai, generate } = await import('../dist/gemini.js');
const { ApiError, ThinkingLevel } = await import('@google/genai');
const { Bucket: GcsBucket, File: GcsFile } = await import('@google-cloud/storage');
const { buildTranscript } = await import('../dist/pipeline/transcribe.js');
const { config } = await import('../dist/config.js');
const { identifySpeakers, applySpeakerNames } = await import('../dist/pipeline/identify.js');
const { draftMinutes } = await import('../dist/pipeline/minutes.js');
const { transcribeChunk } = await import('../dist/pipeline/live.js');
const { buildDigest } = await import('../dist/pipeline/digest.js');
const { checkRollCall } = await import('../dist/pipeline/rollcall.js');
const store = await import('../dist/store.js');

// Cloud Storage is off unless a test turns it on, whatever the machine exports.
config.gcsBucket = undefined;
// Every call here is charged to the real ledger, and the retry tests charge
// whole reservations for errors without a status: about $5 in all, one day.
// These tests are not about the daily limit (spend.mjs is), so set it out of reach.
config.spend.dayUsd = 100;
/** Not a legal bucket name, so a call that escapes its stub cannot find one. */
const FAKE_BUCKET = 'NOT A REAL BUCKET';

/**
 * Between tests, reaching the model at either level is an error rather than a
 * real call.
 */
const noModel = async () => {
  throw new Error('no model stub installed');
};
const noSdk = async () => {
  throw new Error('SDK called outside withSdk');
};
function blockModelCalls() {
  __setGeneratorForTests(noModel);
  ai.models.generateContent = noSdk;
}
blockModelCalls();

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

/** Queue canned responses, and record what the pipeline asked for. */
function stub(responses) {
  const calls = [];
  let i = 0;
  __setGeneratorForTests(async (opts) => {
    calls.push(opts);
    const next = responses[Math.min(i++, responses.length - 1)];
    return typeof next === 'function' ? next(opts, calls.length - 1) : JSON.stringify(next);
  });
  return calls;
}

/**
 * Replace the SDK call itself, so what callVertex builds and how it retries can
 * be seen without a network. `respond` gets the request and the call index and
 * either returns a response or throws.
 *
 * Retries back off for 14 seconds in all; timers fire at once here and the
 * delays are recorded instead. callVertex logs every attempt, which would bury
 * the results, so logging is off for the duration.
 */
async function withSdk(respond, run) {
  const requests = [];
  const delays = [];
  const real = {
    setTimeout: globalThis.setTimeout,
    log: console.log,
    warn: console.warn,
  };
  __setGeneratorForTests(undefined);
  ai.models.generateContent = async (request) => {
    requests.push(request);
    return respond(request, requests.length - 1);
  };
  globalThis.setTimeout = (fn, ms) => {
    delays.push(ms);
    queueMicrotask(fn);
  };
  console.log = console.warn = () => {};
  let result;
  let error;
  try {
    result = await run();
  } catch (err) {
    error = err;
  } finally {
    blockModelCalls();
    globalThis.setTimeout = real.setTimeout;
    console.log = real.log;
    console.warn = real.warn;
  }
  return { requests, delays, result, error };
}

const sdkOk = (text = 'ok') => ({ text, candidates: [{ finishReason: 'STOP' }] });

async function seedAudio(id, seconds) {
  await store.createMeeting({
    title: 'T',
    body: '',
    location: '',
    date: '2026-08-02',
    expectedAttendees: [],
    apologies: [],
    agenda: [],
    pauses: [],
  });
  // createMeeting generates its own id, so write straight into the given one.
  fs.mkdirSync(path.join(DATA, 'meetings', id), { recursive: true });
  fs.writeFileSync(
    path.join(DATA, 'meetings', id, 'meta.json'),
    JSON.stringify({ id, status: 'setup', createdAt: new Date().toISOString(), pauses: [] }),
  );
  fs.writeFileSync(
    path.join(DATA, 'meetings', id, 'audio.pcm'),
    Buffer.alloc(seconds * 32_000),
  );
}

try {
  check(
    'no real project or bucket in reach',
    config.projectId === 'pipeline-test' && config.gcsBucket === undefined,
    `${config.projectId}, ${config.gcsBucket}`,
  );

  /* ------------------------------------- segmented transcription stitching - */

  console.log('\n1. Segmented transcription (no GCS bucket)');
  {
    const id = '2026-08-02-seg00001';
    const stride = config.segmentSeconds - config.segmentOverlapSeconds;
    // Long enough to force several segments, whatever the derived length is.
    const totalSeconds = stride * 3 + 60;
    const expectedSegments = Math.ceil(totalSeconds / stride);
    await seedAudio(id, totalSeconds);

    // Each segment reports times relative to ITSELF, starting at 0. The
    // pipeline has to shift them into meeting time -- getting this wrong is
    // how every quote ends up pointing at the first eight minutes.
    const calls = stub([
      { segments: [
        { start: 5, end: 9, speaker: 'Speaker 1', text: '我係 Raymond' },
        // Inside the overlap window, so the next segment will hear it too.
        { start: config.segmentSeconds - 7, end: config.segmentSeconds - 3, speaker: 'Speaker 2', text: '個 budget approve 咗' },
        // Deliberately past the end of the clip the model was handed. Models do
        // this, and an unclamped value would cite a quote minutes away from
        // where it was said.
        { start: config.segmentSeconds + 400, end: config.segmentSeconds + 404, speaker: 'Speaker 2', text: '超出範圍' },
      ] },
      { segments: [
        // The same sentence again, from the overlap.
        { start: 3, end: 7, speaker: 'Speaker 2', text: '個 budget approve 咗' },
        { start: 100, end: 104, speaker: 'Speaker 3', text: 'Peter here' },
      ] },
      { segments: [{ start: 30, end: 34, speaker: 'Speaker 1', text: '散會' }] },
    ]);

    const segments = await buildTranscript(id, [], () => {});

    check(
      'one model call per segment',
      calls.length === expectedSegments,
      `${calls.length} calls for ${(totalSeconds / 60).toFixed(1)} min`,
    );
    check(
      'timestamp beyond the clip clamped to it',
      segments.every((s) => s.start <= totalSeconds),
      `max ${Math.round(Math.max(...segments.map((s) => s.start)))}s of ${totalSeconds}s`,
    );
    check(
      'timestamps shifted into meeting time',
      segments.some((s) => Math.abs(s.start - 5) < 1) &&
        segments.some((s) => s.start > stride),
      segments.map((s) => Math.round(s.start)).join(', '),
    );
    check(
      'sentence spanning the seam minuted once, not twice',
      segments.filter((s) => s.text === '個 budget approve 咗').length === 1,
      `${segments.filter((s) => s.text === '個 budget approve 咗').length} occurrence(s)`,
    );
    check(
      'output sorted by time ACROSS segments, not just within them',
      segments.every((s, i, a) => i === 0 || a[i - 1].start <= s.start),
      segments.map((s) => Math.round(s.start)).join(', '),
    );
    check(
      'known speakers carried into later segments',
      String(calls[1].parts.at(-1).text).includes('Speaker 1') &&
        String(calls[1].parts.at(-1).text).includes('Speaker 2'),
    );
    check(
      'only the first segment is told it is the start',
      String(calls[0].parts.at(-1).text).includes('START of the meeting') &&
        !String(calls[1].parts.at(-1).text).includes('START of the meeting'),
    );
  }

  console.log('\n2. Empty and malformed model output');
  {
    const id = '2026-08-02-seg00002';
    await seedAudio(id, 60);
    stub([{ segments: [
      { start: 1, end: 2, speaker: 'Speaker 1', text: '  ' },
      { start: 3, end: 4, speaker: '', text: 'no speaker given' },
      { start: -5, end: 2, speaker: 'Speaker 1', text: 'negative start' },
    ] }]);
    const segments = await buildTranscript(id, [], () => {});
    check('blank text dropped', !segments.some((s) => s.text.trim() === ''));
    check('missing speaker defaulted', segments.some((s) => s.speaker === 'Speaker 1'));
    check('negative timestamps clamped', segments.every((s) => s.start >= 0));
  }

  /* ------------------------------------------------ speaker identification - */

  console.log('\n3. Speaker identification');
  {
    const transcript = [
      { start: 10, end: 14, speaker: 'Speaker 1', text: '我係 Raymond' },
      { start: 15, end: 19, speaker: 'Speaker 2', text: '我係 Cheryl' },
      { start: 600, end: 604, speaker: 'Speaker 2', text: '個 forecast 遲咗' },
      { start: 900, end: 904, speaker: 'Speaker 3', text: '同意' },
    ];

    stub([{ speakers: [
      { speakerId: 'Speaker 1', name: 'Raymond Pun', confidence: 'high', evidence: '我係 Raymond', evidenceTime: 10 },
      { speakerId: 'Speaker 2', name: 'Cheryl Lau', confidence: 'high', evidence: '我係 Cheryl', evidenceTime: 15 },
      { speakerId: 'Speaker 3', name: null, confidence: 'low', evidence: null, evidenceTime: null },
      // A speaker the transcript never contained.
      { speakerId: 'Speaker 9', name: 'Ghost', confidence: 'high', evidence: 'x', evidenceTime: 1 },
    ] }]);

    const speakers = await identifySpeakers(transcript, [], 20);

    check('one entry per real speaker', speakers.length === 3, `${speakers.length}`);
    check(
      'hallucinated speaker rejected',
      !speakers.some((s) => s.speakerId === 'Speaker 9'),
    );
    check(
      'turn counts computed from the transcript',
      speakers.find((s) => s.speakerId === 'Speaker 2').segmentCount === 2,
    );
    check(
      'unidentified speaker kept as null, not guessed',
      speakers.find((s) => s.speakerId === 'Speaker 3').name === null,
    );
    check('speakers ordered numerically', speakers.map((s) => s.speakerId).join() === 'Speaker 1,Speaker 2,Speaker 3');

    const named = applySpeakerNames(transcript, speakers);
    check('names applied across the whole transcript', named[2].speaker === 'Cheryl Lau');
    check('unnamed speaker keeps its label', named[3].speaker === 'Speaker 3');
  }

  /* -------------------------------------------------------- minutes backfill */

  console.log('\n4. Minutes backfill and review flags');
  {
    const speakers = [
      { speakerId: 'Speaker 1', name: 'Raymond Pun', confidence: 'high', segmentCount: 40 },
      { speakerId: 'Speaker 2', name: 'Guessed Name', confidence: 'low', evidence: 'maybe', segmentCount: 12 },
      { speakerId: 'Speaker 3', name: null, confidence: 'low', segmentCount: 7 },
    ];

    // A model response that omits half the header and leaves gaps a human
    // must close before signing.
    stub([{
      bodyName: '',
      title: '',
      date: '',
      location: '',
      present: [],
      items: [{
        number: '1',
        heading: 'Budget',
        discussion: 'Discussed.',
        resolutions: [],
        motions: [{ text: 'That it be approved', outcome: 'unclear', confidence: 'low' }],
        actions: [{ owner: 'Unassigned', action: 'Chase the vendor', dueDate: null, confidence: 'low' }],
        evidence: [],
      }],
      flaggedForReview: [],
    }]);

    const meta = {
      id: 'x', title: 'Q3 Board Meeting', body: 'Board of Directors',
      location: 'Boardroom', date: '2026-08-02', startedAt: '14:00', endedAt: '15:00',
      chair: 'Raymond Pun', expectedAttendees: [], apologies: ['Anna Chan'],
      agenda: [], pauses: [], status: 'drafting', createdAt: '',
    };

    const minutes = await draftMinutes(meta, [{ start: 0, end: 1, speaker: 'Raymond Pun', text: 'x' }], speakers);

    check('missing body name backfilled from meta', minutes.bodyName === 'Board of Directors');
    check('missing title backfilled', minutes.title === 'Q3 Board Meeting');
    check('missing times backfilled', minutes.startTime === '14:00' && minutes.endTime === '15:00');
    check('apologies backfilled', minutes.apologies.join() === 'Anna Chan');
    check(
      'present derived from identified speakers',
      minutes.present.join() === 'Raymond Pun,Guessed Name',
      minutes.present.join(),
    );

    const flags = minutes.flaggedForReview.join(' | ');
    check('unidentified speaker flagged', /Speaker 3 was never identified/.test(flags));
    check('low-confidence name flagged', /low confidence/.test(flags));
    check('unowned action flagged', /no named owner/.test(flags));
    check('undated action flagged', /no due date/.test(flags));
    check('unclear motion flagged', /outcome of motion/.test(flags));
    check('high-confidence speaker NOT flagged', !/Raymond Pun.*low confidence/.test(flags));
  }

  console.log('\n5. Refusing to draft from nothing');
  {
    stub([{}]);
    let threw = false;
    try {
      await draftMinutes({ id: 'x', pauses: [] }, [], []);
    } catch {
      threw = true;
    }
    check('empty transcript rejected rather than invented', threw);
  }

  /* ------------------------------------------- what each stage asks for --- */

  console.log('\n6. Model, thinking and output cap per stage');
  {
    check(
      'every stage is configured with a different model',
      new Set(Object.values(config.models)).size === 5,
      Object.values(config.models).join(', '),
    );

    const { MINIMAL, LOW, MEDIUM } = ThinkingLevel;
    const segment = { start: 0, end: 1, speaker: 'Speaker 1', text: 'x' };
    const transcript = { segments: [segment] };

    /** Every call the stage made, as "label model level cap". */
    async function asksFor(name, response, run, expected) {
      const calls = stub([response]);
      await run();
      const got = calls.map(
        (c) => `${c.label} ${c.model} ${c.thinkingLevel} ${c.maxOutputTokens}`,
      );
      const want = expected.map((e) => e.join(' '));
      check(name, got.join() === want.join(), got.join(', ') || 'no calls');
    }

    await asksFor('live chunk', 'text', () => transcribeChunk(Buffer.alloc(32_000), ''), [
      ['live-chunk', 'model-for-live', MINIMAL, 4_096],
    ]);
    await asksFor(
      'digest',
      { heading: 'H', bullets: [] },
      () => buildDigest({ text: 'x', recentHeadings: [], fromSeconds: 300, toSeconds: 600 }),
      [['digest-300s', 'model-for-digest', MINIMAL, 4_096]],
    );
    await asksFor('roll call', { finished: true }, () => checkRollCall('x', []), [
      ['roll-call-check', 'model-for-digest', MINIMAL, 2_048],
    ]);
    await asksFor('speaker names', { speakers: [] }, () => identifySpeakers([segment], []), [
      ['identify-speakers', 'model-for-identify', LOW, 16_384],
    ]);
    await asksFor(
      'minutes',
      { items: [], flaggedForReview: [] },
      () => draftMinutes({ id: 'x', pauses: [], expectedAttendees: [], apologies: [], agenda: [] }, [segment], []),
      [['draft-minutes', 'model-for-minutes', MEDIUM, 65_536]],
    );

    // The two routes without a bucket come first, then the two with one.
    const { createWriteStream, exists, getMetadata } = GcsFile.prototype;
    try {
      await seedAudio('2026-08-02-mod00001', 2);
      await asksFor(
        'final transcript, sent inline',
        transcript,
        () => buildTranscript('2026-08-02-mod00001', [], () => {}),
        [['transcribe-inline', 'model-for-transcribe', MINIMAL, 65_536]],
      );

      await seedAudio('2026-08-02-mod00002', config.segmentSeconds + 60);
      await asksFor(
        'final transcript, in segments',
        transcript,
        () => buildTranscript('2026-08-02-mod00002', [], () => {}),
        [
          ['transcribe-part-1', 'model-for-transcribe', MINIMAL, 65_536],
          ['transcribe-part-2', 'model-for-transcribe', MINIMAL, 65_536],
        ],
      );

      // Cloud Storage, with the two calls that would reach it replaced.
      config.gcsBucket = FAKE_BUCKET;
      GcsFile.prototype.createWriteStream = () =>
        new Writable({ write: (_chunk, _encoding, done) => done() });
      GcsFile.prototype.exists = async () => [true];
      // Audio sent by reference is reserved for by its stored length.
      GcsFile.prototype.getMetadata = async () => [{ size: 44 + 2 * 32_000, generation: '1' }];

      await asksFor(
        'final transcript, in one pass from the bucket',
        transcript,
        () => buildTranscript('2026-08-02-mod00001', [], () => {}),
        [['transcribe-full', 'model-for-transcribe', MINIMAL, 65_536]],
      );

      await seedAudio('2026-08-02-mod00003', 0);
      await asksFor(
        'final transcript, from the archived recording',
        transcript,
        () => buildTranscript('2026-08-02-mod00003', [], () => {}),
        [['transcribe-archived', 'model-for-transcribe', MINIMAL, 65_536]],
      );
    } finally {
      config.gcsBucket = undefined;
      Object.assign(GcsFile.prototype, { createWriteStream, exists, getMetadata });
    }
  }

  /* --------------------------------------------- what reaches the SDK --- */

  console.log('\n7. Request sent to the SDK');
  {
    const { MINIMAL, LOW, MEDIUM, HIGH } = ThinkingLevel;
    const send = (opts) =>
      withSdk(() => sdkOk(), () => generate({ label: 'x', parts: [{ text: 'x' }], ...opts }));
    const all = [];

    for (const [model, asked, sent] of [
      ['gemini-3.5-flash-lite', MINIMAL, MINIMAL],
      ['gemini-3.8-flash', MINIMAL, LOW],
      ['gemini-3.8-flash', LOW, LOW],
      ['gemini-3.8-flash', MEDIUM, MEDIUM],
      ['gemini-3.8-flash', HIGH, HIGH],
    ]) {
      const { requests } = await send({ model, thinkingLevel: asked, maxOutputTokens: 1_234 });
      all.push(...requests);
      const [request] = requests;
      check(
        `${asked} on ${model} is sent as ${sent}`,
        requests.length === 1 &&
          request.model === model &&
          JSON.stringify(request.config.thinkingConfig) === JSON.stringify({ thinkingLevel: sent }) &&
          request.config.maxOutputTokens === 1_234,
        JSON.stringify(request?.config),
      );
    }

    const omitted = await send({ model: 'gemini-3.8-flash' });
    all.push(...omitted.requests);
    check(
      'no thinkingConfig when the level is omitted',
      omitted.requests.length === 1 && !('thinkingConfig' in omitted.requests[0].config),
      JSON.stringify(omitted.requests[0]?.config),
    );

    check(
      'temperature 0 and the default cap when nothing else is asked for',
      JSON.stringify(omitted.requests[0]?.config) ===
        JSON.stringify({ temperature: 0, maxOutputTokens: 32_768 }),
      JSON.stringify(omitted.requests[0]?.config),
    );

    const schema = { type: 'object', properties: { ok: { type: 'boolean' } } };
    const structured = await send({ model: 'gemini-3.8-flash', responseSchema: schema });
    all.push(...structured.requests);
    check(
      'a schema is sent, with JSON as the response type',
      structured.requests[0]?.config.responseMimeType === 'application/json' &&
        JSON.stringify(structured.requests[0].config.responseSchema) === JSON.stringify(schema),
      JSON.stringify(structured.requests[0]?.config),
    );

    // The old option. A caller still passing it must not get a budget through.
    const legacy = await send({ model: 'gemini-3.8-flash', thinkingBudget: 0 });
    all.push(...legacy.requests);

    // The stages as well as generate() itself.
    const staged = await withSdk(
      () => sdkOk(JSON.stringify({ speakers: [], finished: true })),
      async () => {
        await transcribeChunk(Buffer.alloc(32_000), '');
        await checkRollCall('x', []);
        await identifySpeakers([{ start: 0, end: 1, speaker: 'Speaker 1', text: 'x' }], []);
      },
    );
    all.push(...staged.requests);
    check(
      'MINIMAL stages are sent as LOW, like LOW ones, on a model that rejects MINIMAL',
      !staged.error &&
        staged.requests.map((r) => r.config.thinkingConfig?.thinkingLevel).join() ===
          [LOW, LOW, LOW].join(),
      staged.requests.map((r) => r.config.thinkingConfig?.thinkingLevel).join(),
    );

    check(
      'thinkingBudget never sent',
      all.length === 11 && all.every((r) => !JSON.stringify(r).includes('thinkingBudget')),
      `${all.length} requests`,
    );
  }

  /* ------------------------------------------------------------- retries --- */

  console.log('\n8. Which failures are retried');
  {
    const fails = (message) => () => {
      throw new Error(message);
    };
    const call = (label = 'x') =>
      generate({ model: 'gemini-3.5-flash-lite', label, parts: [{ text: 'x' }] });

    // The truncation error quotes the label, and the label carries the time into
    // the meeting. "digest-1500s" contains "500", which used to read as a server
    // error: the same request, certain to be cut off again, paid for four times.
    for (const at of [500, 1500]) {
      const { requests, delays, error } = await withSdk(
        () => ({ text: '{"heading":"H', candidates: [{ finishReason: 'MAX_TOKENS' }] }),
        () => buildDigest({ text: 'x', recentHeadings: [], fromSeconds: at, toSeconds: at + 300 }),
      );
      check(
        `a truncated digest at ${at}s is not retried`,
        requests.length === 1 && delays.length === 0,
        `${requests.length} call(s)`,
      );
      check(
        'and the error says it was truncated',
        new RegExp(`digest-${at}s hit maxOutputTokens \\(4096\\) and was truncated`).test(error?.message),
        error?.message,
      );
    }

    for (const message of [
      '{"error":{"code":400,"message":"Input token count 150321 exceeds the limit"}}',
      '{"code":400,"message":"limit of 1500 tokens"}',
      '{"error":{"code":403,"message":"Permission denied"}}',
    ]) {
      const { requests, error } = await withSdk(fails(message), () => call());
      check(
        `not retried: ${message}`,
        requests.length === 1 && Boolean(error),
        `${requests.length} call(s)`,
      );
    }

    for (const message of [
      ...[429, 500, 502, 503, 504].flatMap((code) => [`{"code":${code}}`, `got status: ${code}`]),
      // The shape the SDK throws for an overloaded model.
      '{"error":{"code":503,"message":"The model is overloaded.","status":"UNAVAILABLE"}}',
      '503 Service Unavailable',
      'Deadline exceeded',
      'upstream timeout',
      'The service is currently unavailable',
      'The model is overloaded',
    ]) {
      const { requests, delays, error } = await withSdk(fails(message), () => call());
      check(
        `retried: ${message}`,
        requests.length === 4 && delays.join() === '2000,4000,8000' && Boolean(error),
        `${requests.length} call(s), waits ${delays.join('/')}ms`,
      );
    }

    // The SDK's own errors carry the HTTP status, which outranks the text.
    const failsWith = (status, message) => () => {
      throw new ApiError({ status, message });
    };
    for (const [status, message] of [
      [400, '{"code":400,"message":"limit of 2,500 tokens"}'],
      [400, 'deadline must be in the future'],
      [403, 'Service unavailable in your country'],
      [404, 'timeout 503 overloaded'],
    ]) {
      const { requests, error } = await withSdk(failsWith(status, message), () => call());
      check(
        `not retried: status ${status}, ${message}`,
        requests.length === 1 && Boolean(error),
        `${requests.length} call(s)`,
      );
    }
    for (const status of [429, 500, 502, 503, 504]) {
      const { requests, delays } = await withSdk(failsWith(status, 'Something went wrong'), () => call());
      check(
        `retried: status ${status}, whatever the text`,
        requests.length === 4 && delays.join() === '2000,4000,8000',
        `${requests.length} call(s), waits ${delays.join('/')}ms`,
      );
    }

    const recovered = await withSdk(
      (_request, i) => (i === 0 ? fails('got status: 503')() : sdkOk('second time')),
      () => call(),
    );
    check(
      'a retry that succeeds returns its text',
      recovered.requests.length === 2 && recovered.result === 'second time',
      `${recovered.requests.length} call(s), ${recovered.result}`,
    );
  }

  /* ----------------------------------------------- failure and restart --- */

  console.log('\n9. A failed meeting across a cold start');
  {
    check(
      'the SDK stays blocked after withSdk',
      ai.models.generateContent === noSdk,
    );
    const escaped = await generate({ model: 'm', label: 'x', parts: [] }).catch((e) => e.message);
    check('and so does the generator', escaped === 'no model stub installed', String(escaped));

    // The real server, booted twice against a bucket held in memory. Only the
    // local disk is lost between the two, as on Cloud Run.
    const bucket = new Map();
    const proto = GcsFile.prototype;
    const real = {
      save: proto.save,
      exists: proto.exists,
      download: proto.download,
      getMetadata: proto.getMetadata,
      getFiles: GcsBucket.prototype.getFiles,
      error: console.error,
      warn: console.warn,
      log: console.log,
    };
    const idT = '2026-08-02-fail0001';
    const metaName = (id) => `meetings/${id}/meta.json`;
    const stored = (id) => JSON.parse(bucket.get(metaName(id)));
    const until = async (done) => {
      for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 20));
      return done();
    };
    const freePort = () =>
      new Promise((resolve) => {
        const probe = net.createServer().listen(0, '127.0.0.1', () => {
          const { port } = probe.address();
          probe.close(() => resolve(port));
        });
      });
    /** A cold start: its own copy of the server module, on its own port. */
    let boots = 0;
    const coldStart = async () => {
      config.port = await freePort();
      const base = `http://127.0.0.1:${config.port}/api/meetings`;
      await import(`../dist/index.js?boot=${++boots}`);
      // Answered only once the index is restored.
      const list = await (await fetch(base)).json();
      return { base, list };
    };

    try {
      config.gcsBucket = FAKE_BUCKET;
      // Generations as Cloud Storage keeps them, so a guarded write can fail.
      // Objects put straight into the map below are at generation 1.
      const generations = new Map();
      const generation = (name) => generations.get(name) ?? (bucket.has(name) ? 1 : 0);
      proto.save = async function (contents, options) {
        const expected = options?.preconditionOpts?.ifGenerationMatch;
        if (expected !== undefined && String(generation(this.name)) !== String(expected)) {
          throw Object.assign(new Error('precondition failed'), { code: 412 });
        }
        generations.set(this.name, generation(this.name) + 1);
        bucket.set(this.name, Buffer.from(contents));
      };
      proto.getMetadata = async function () {
        if (!bucket.has(this.name)) throw Object.assign(new Error('not found'), { code: 404 });
        return [{ size: bucket.get(this.name).length, generation: String(generation(this.name)) }];
      };
      proto.exists = async function () {
        return [bucket.has(this.name)];
      };
      proto.download = async function () {
        return [bucket.get(this.name)];
      };
      GcsBucket.prototype.getFiles = async function () {
        return [[...bucket.keys()].filter((n) => n.endsWith('/meta.json')).map((n) => this.file(n))];
      };
      console.log = console.warn = console.error = () => {};

      // A meeting cut off while transcribing.
      {
        const meta = {
          id: idT, status: 'transcribing', title: 'T', createdAt: '2026-08-02T00:00:00Z',
          expectedAttendees: [], apologies: [], agenda: [], pauses: [],
        };
        bucket.set(metaName(idT), Buffer.from(JSON.stringify(meta)));
        bucket.set(`meetings/${idT}/audio.wav`, Buffer.alloc(44));
      }

      const failing = stub([
        () => {
          throw new Error('model says no');
        },
      ]);
      await coldStart();
      await until(() => stored(idT).status === 'failed');
      const resumed = failing.map((c) => c.label).sort().join();
      const first = stored(idT);

      fs.rmSync(path.join(DATA, 'meetings', idT), { recursive: true });
      failing.length = 0;
      const second = await coldStart();
      await new Promise((r) => setTimeout(r, 200)); // The stall scan is not awaited by the list.
      const listed = second.list.find((m) => m.id === idT)?.status;
      const paidAgain = failing.length;

      // And the button on the failed meeting, which is all that is left to do.
      const retry = stub([{ segments: [{ start: 0, end: 1, speaker: 'Speaker 1', text: 'x' }] }, { speakers: [] }]);
      const response = await fetch(`${second.base}/${idT}/retranscribe`, { method: 'POST' });
      await until(() => stored(idT).status === 'awaiting_speakers');
      const retried = retry.map((c) => c.label).join();

      console.log = real.log;
      check('the stalled transcription was resumed', resumed === 'transcribe-archived', resumed);
      check(
        'failed transcription recorded in the bucket',
        first.status === 'failed' && first.error === 'model says no',
        `${first.status}: ${first.error}`,
      );
      check('still failed after a cold start', listed === 'failed', String(listed));
      check('and not run again', paidAgain === 0, `${paidAgain} model call(s)`);
      check('retry is accepted on the restored meeting', response.status === 200, `${response.status}`);
      check(
        'and runs it from the archived recording',
        retried === 'transcribe-archived,identify-speakers' && stored(idT).status === 'awaiting_speakers',
        `${retried} -> ${stored(idT).status}`,
      );
    } finally {
      Object.assign(console, { log: real.log, warn: real.warn, error: real.error });
      config.gcsBucket = undefined;
      Object.assign(proto, {
        save: real.save,
        exists: real.exists,
        download: real.download,
        getMetadata: real.getMetadata,
      });
      GcsBucket.prototype.getFiles = real.getFiles;
    }
  }

  /* ------------------------------------------- long recordings in pieces --- */

  console.log('\n10. Long recordings with a bucket, in pieces');
  {
    const { transcriptionCalls, transcriptionPlan } = await import('../dist/pipeline/transcribe.js');
    const { worstCaseToFinish, firstCallCeiling } = await import('../dist/estimate.js');
    const { MAX_ATTEMPTS } = await import('../dist/gemini.js');
    const spend = await import('../dist/spend.js');
    const { Ledger, fileLedgerStorage } = await import('../dist/ledger.js');
    const { wavHeader } = await import('../dist/wav.js');

    check(
      'TRANSCRIBE_PIECE_SECONDS defaults to an hour',
      config.transcribePieceSeconds === 3_600,
      String(config.transcribePieceSeconds),
    );

    // The same shape at a small scale: 200 s in pieces of at most 60 s is four
    // pieces of 57.5 s, each overlapping the next by 10 s.
    const PIECE = 60;
    const TOTAL = 200;
    const SPAN = (TOTAL + 3 * config.segmentOverlapSeconds) / 4;
    const STARTS = [0, 1, 2, 3].map((i) => i * (SPAN - config.segmentOverlapSeconds));
    const BYTES = TOTAL * 32_000;

    /** Audio that is not silent, so each piece's bytes can be told apart, but too quiet to be speech. */
    const patternPcm = () => {
      const buf = Buffer.alloc(BYTES);
      for (let s = 0; s < TOTAL; s++) {
        for (let o = s * 32_000; o < (s + 1) * 32_000; o += 2) buf.writeInt16LE((s % 90) + 1, o);
      }
      return buf;
    };
    const PCM = patternPcm();

    /**
     * Piece n's reply, in its own time: a line of its own five seconds in, and
     * a sentence in each overlap that the pieces either side both hear, at
     * slightly different times (as they do), each inside its own half.
     */
    const seam = (n) => `接縫${n}：個 budget approve 咗，大家同意`;
    const pieceReply = (n, len) => ({
      segments: [
        { start: 5, end: 9, speaker: `Speaker ${n}`, text: `第${n}段開始` },
        ...(n < 4 ? [{ start: len - 6, end: len - 2, speaker: `Speaker ${n}`, text: seam(n) }] : []),
        ...(n > 1 ? [{ start: 6.5, end: 9.5, speaker: `Speaker ${n - 1}`, text: seam(n - 1) }] : []),
      ],
    });
    const pieceOf = (label) => Number(/-(\d+)$/.exec(label)?.[1]);
    /** The transcript all four pieces make, in meeting time. */
    const EXPECTED = [
      ...[1, 2, 3, 4].map((n) => [STARTS[n - 1] + 5, `第${n}段開始`]),
      ...[1, 2, 3].map((n) => [STARTS[n] + 4, seam(n)]),
    ]
      .sort((a, b) => a[0] - b[0])
      .map(([t, text]) => `${t} ${text}`)
      .join(' | ');
    const shape = (segments) => segments.map((s) => `${s.start} ${s.text}`).join(' | ');

    /** A model that transcribes pieces, and fails on the pieces in `failOn`. */
    const pieceModel = (failOn = []) =>
      stub([
        (opts) => {
          if (opts.label === 'identify-speakers') return JSON.stringify({ speakers: [] });
          const n = pieceOf(opts.label);
          if (failOn.includes(n)) throw new Error(`model gave up on part ${n}`);
          return JSON.stringify(pieceReply(n, opts.audioSeconds));
        },
      ]);

    // Cloud Storage held in memory: every object, every range read and every
    // whole download.
    const bucket = new Map();
    const generations = new Map();
    const generation = (name) => generations.get(name) ?? (bucket.has(name) ? 1 : 0);
    const rangeReads = [];
    const downloads = [];
    const proto = GcsFile.prototype;
    const real = {
      save: proto.save,
      exists: proto.exists,
      download: proto.download,
      getMetadata: proto.getMetadata,
      delete: proto.delete,
      createWriteStream: proto.createWriteStream,
      createReadStream: proto.createReadStream,
      getFiles: GcsBucket.prototype.getFiles,
      transcribePieceSeconds: config.transcribePieceSeconds,
      log: console.log,
      warn: console.warn,
      error: console.error,
    };
    const ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minutes-pieces-ledger-'));
    const meetingFolder = (id) => path.join(DATA, 'meetings', id);
    const piecesHere = (id) => {
      try {
        return fs.readdirSync(path.join(meetingFolder(id), 'transcript-pieces')).sort().join();
      } catch {
        return '';
      }
    };
    const objects = (id, folder) =>
      [...bucket.keys()]
        .filter((n) => n.startsWith(`meetings/${id}/${folder}/`))
        .map((n) => n.slice(`meetings/${id}/${folder}/`.length))
        .sort()
        .join();
    /** A piece object is the 44 byte header for its length, then exactly its bytes. */
    const pieceMatches = (id, n, source) => {
      const object = bucket.get(`meetings/${id}/pieces/0${n}.audio.wav`);
      const startByte = Math.floor(STARTS[n - 1] * 16_000) * 2;
      const endByte = n === 4 ? BYTES : Math.floor((STARTS[n - 1] + SPAN) * 16_000) * 2;
      return (
        object !== undefined &&
        object.readUInt32LE(40) === endByte - startByte &&
        object.subarray(44).equals(source.subarray(startByte, endByte))
      );
    };
    const meetingMeta = (id, extra = {}) => ({
      id, title: 'T', body: '', location: '', date: '2026-08-02', status: 'setup',
      createdAt: '2026-08-02T00:00:00Z', expectedAttendees: [], apologies: [], agenda: [], pauses: [],
      ...extra,
    });
    /** A meeting on this instance's disk, with its recording here (or not). */
    const seedLong = (id, { pcm = PCM, meta = {} } = {}) => {
      fs.mkdirSync(meetingFolder(id), { recursive: true });
      fs.writeFileSync(path.join(meetingFolder(id), 'meta.json'), JSON.stringify(meetingMeta(id, meta)));
      if (pcm) fs.writeFileSync(path.join(meetingFolder(id), 'audio.pcm'), pcm);
    };
    const silenced = async (run) => {
      const logs = [];
      console.log = console.warn = console.error = (...args) => logs.push(args.map(String).join(' '));
      try {
        return { result: await run(), logs };
      } catch (error) {
        return { error, logs };
      } finally {
        Object.assign(console, { log: real.log, warn: real.warn, error: real.error });
      }
    };

    try {
      config.gcsBucket = FAKE_BUCKET;
      proto.save = async function (contents, options) {
        const expected = options?.preconditionOpts?.ifGenerationMatch;
        if (expected !== undefined && String(generation(this.name)) !== String(expected)) {
          throw Object.assign(new Error('precondition failed'), { code: 412 });
        }
        generations.set(this.name, generation(this.name) + 1);
        bucket.set(this.name, Buffer.from(contents));
      };
      proto.getMetadata = async function () {
        if (!bucket.has(this.name)) throw Object.assign(new Error('not found'), { code: 404 });
        return [{ size: bucket.get(this.name).length, generation: String(generation(this.name)) }];
      };
      proto.exists = async function () {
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
            bucket.set(name, Buffer.concat(chunks));
            done();
          },
        });
      };
      proto.createReadStream = function (opts = {}) {
        const all = bucket.get(this.name) ?? Buffer.alloc(0);
        rangeReads.push({ name: this.name, start: opts.start, end: opts.end });
        return Readable.from([all.subarray(opts.start ?? 0, (opts.end ?? all.length - 1) + 1)]);
      };
      // Everything under the prefix, matchGlob or not: what is picked out of a
      // listing is the code's job.
      GcsBucket.prototype.getFiles = async function (query = {}) {
        return [[...bucket.keys()].filter((n) => n.startsWith(query.prefix ?? '')).map((n) => this.file(n))];
      };

      // The real plan for a four hour meeting, at the default piece length.
      const fourHours = transcriptionPlan(4 * 3_600);
      check(
        'a four hour meeting goes in five requests of at most an hour, not one',
        fourHours.calls === 5 && fourHours.longestSeconds <= 3_600,
        `${fourHours.calls} calls, longest ${fourHours.longestSeconds}s`,
      );
      config.transcribePieceSeconds = PIECE;

      // --- With the recording here: uploaded whole, then piece by piece.
      {
        const id = '2026-08-02-piece001';
        seedLong(id);
        const calls = pieceModel();
        const progress = [];
        const { result: segments, error, logs } = await silenced(() =>
          buildTranscript(id, [], (m) => progress.push(m)),
        );
        check('a long recording is transcribed', !error && Array.isArray(segments), String(error));
        check(
          'in four pieces, one request each, in order',
          calls.map((c) => c.label).join() === 'transcribe-piece-1,transcribe-piece-2,transcribe-piece-3,transcribe-piece-4',
          calls.map((c) => c.label).join(),
        );
        check(
          'each piece sent by reference to its own object',
          calls.every(
            (c, i) => c.parts[0].fileData?.fileUri === `gs://${FAKE_BUCKET}/meetings/${id}/pieces/0${i + 1}.audio.wav`,
          ),
          calls.map((c) => c.parts[0].fileData?.fileUri).join(', '),
        );
        check(
          'and reserved for its own length',
          calls.every((c) => c.audioSeconds === SPAN),
          calls.map((c) => c.audioSeconds).join(', '),
        );
        check(
          'every piece object is exactly its range of the recording, with a header for it',
          [1, 2, 3, 4].every((n) => pieceMatches(id, n, PCM)),
        );
        check(
          'the whole recording is uploaded too, for a run interrupted after this',
          bucket.get(`meetings/${id}/audio.wav`)?.length === 44 + BYTES,
        );
        check(
          'timestamps shifted into meeting time, one sentence per seam',
          shape(segments ?? []) === EXPECTED,
          shape(segments ?? []),
        );
        check(
          'known speakers carried into later pieces',
          ['Speaker 1', 'Speaker 2', 'Speaker 3'].every((s) => String(calls[3].parts.at(-1).text).includes(s)),
        );
        check(
          'only the first piece is told it is the start',
          String(calls[0].parts.at(-1).text).includes('START of the meeting') &&
            calls.slice(1).every((c) => !String(c.parts.at(-1).text).includes('START of the meeting')),
        );
        check(
          'progress names the part and its times',
          progress.includes('Transcribing part 2 of 4 (0:47–1:45)'),
          progress.join(' / '),
        );
        check(
          'the times are fitted to the recording afterwards',
          logs.some((l) => l.startsWith(`[align] ${id}:`)),
          logs.filter((l) => l.startsWith('[align]')).join(' / ') || 'no [align] line',
        );
        check(
          'each finished piece is saved here and in the bucket',
          piecesHere(id) === '01.json,02.json,03.json,04.json' &&
            objects(id, 'transcript-pieces') === '01.json,02.json,03.json,04.json',
          `${piecesHere(id)} / ${objects(id, 'transcript-pieces')}`,
        );
      }

      // --- Up to one piece: one pass, as before.
      {
        const id = '2026-08-02-piece002';
        seedLong(id, { pcm: PCM.subarray(0, PIECE * 32_000) });
        const calls = pieceModel();
        const { error } = await silenced(() => buildTranscript(id, [], () => {}));
        check(
          'a recording of one piece is still one pass of the whole recording',
          !error &&
            calls.map((c) => c.label).join() === 'transcribe-full' &&
            calls[0].parts[0].fileData?.fileUri === `gs://${FAKE_BUCKET}/meetings/${id}/audio.wav` &&
            objects(id, 'pieces') === '' &&
            piecesHere(id) === '',
          `${calls.map((c) => c.label).join()}, ${String(error ?? '')}`,
        );
      }

      // --- Interrupted after piece 2 of 4, then tried again on the same instance.
      {
        const id = '2026-08-02-piece003';
        seedLong(id);
        pieceModel([3]);
        const first = await silenced(() => buildTranscript(id, [], () => {}));
        check(
          'a failed piece fails the transcription, keeping the pieces before it',
          /part 3/.test(first.error?.message) && piecesHere(id) === '01.json,02.json',
          `${first.error?.message}; saved ${piecesHere(id)}`,
        );
        const calls = pieceModel();
        const second = await silenced(() => buildTranscript(id, [], () => {}));
        check(
          'resumed, it pays only for pieces 3 and 4',
          calls.map((c) => c.label).join() === 'transcribe-piece-3,transcribe-piece-4',
          calls.map((c) => c.label).join(),
        );
        check(
          'piece 3 is told the speakers pieces 1 and 2 heard',
          ['Speaker 1', 'Speaker 2'].every((s) => String(calls[0]?.parts.at(-1).text).includes(s)),
        );
        check(
          'and the transcript is the one an uninterrupted run makes',
          shape(second.result ?? []) === EXPECTED,
          shape(second.result ?? []),
        );

        // Saved pieces of another recording are not this one's.
        const other = '2026-08-02-piece004';
        seedLong(other);
        fs.mkdirSync(path.join(meetingFolder(other), 'transcript-pieces'), { recursive: true });
        for (const name of ['01.json', '02.json']) {
          const saved = JSON.parse(fs.readFileSync(path.join(meetingFolder(id), 'transcript-pieces', name), 'utf8'));
          bucket.set(
            `meetings/${other}/transcript-pieces/${name}`,
            Buffer.from(JSON.stringify({ ...saved, recordingBytes: BYTES - 32_000 })),
          );
        }
        const fresh = pieceModel();
        await silenced(() => buildTranscript(other, [], () => {}));
        check(
          'pieces saved from a recording of another length are made again',
          fresh.length === 4,
          fresh.map((c) => c.label).join(),
        );
      }

      // --- No local recording (a cold start): pieces cut from the archived one.
      {
        const id = '2026-08-02-piece005';
        seedLong(id, { pcm: null });
        bucket.set(`meetings/${id}/audio.wav`, Buffer.concat([wavHeader(BYTES), PCM]));
        pieceModel([3]);
        const progress = [];
        const first = await silenced(() => buildTranscript(id, [], (m) => progress.push(m)));
        check(
          'the archived recording goes in pieces too, failing at piece 3',
          /part 3/.test(first.error?.message) && objects(id, 'transcript-pieces') === '01.json,02.json',
          `${first.error?.message}; ${objects(id, 'transcript-pieces')}`,
        );

        // A second cold start: nothing of the first attempt is on this disk.
        fs.rmSync(path.join(meetingFolder(id), 'transcript-pieces'), { recursive: true, force: true });
        const calls = pieceModel();
        const second = await silenced(() => buildTranscript(id, [], () => {}));
        check(
          'resumed from the pieces in the bucket, it pays only for pieces 3 and 4',
          calls.map((c) => c.label).join() === 'transcribe-archived-piece-3,transcribe-archived-piece-4',
          calls.map((c) => c.label).join() || String(second.error),
        );
        check(
          'piece 3 is told the speakers the saved pieces heard',
          ['Speaker 1', 'Speaker 2'].every((s) => String(calls[0]?.parts.at(-1).text).includes(s)),
        );
        check(
          'the archived transcript is stitched the same way',
          shape(second.result ?? []) === EXPECTED,
          shape(second.result ?? []),
        );
        const archive = bucket.get(`meetings/${id}/audio.wav`);
        check(
          'every piece object is its range of the archived recording',
          [1, 2, 3, 4].every((n) => pieceMatches(id, n, archive.subarray(44))),
        );
        const reads = rangeReads.filter((r) => r.name === `meetings/${id}/audio.wav`);
        check(
          'read from the archive a piece at a time, never downloaded whole',
          // Pieces 1 to 3 the first time, 3 and 4 the second.
          !downloads.includes(`meetings/${id}/audio.wav`) &&
            reads.length === 5 &&
            reads.every((r) => r.start >= 44 && r.end - r.start + 1 <= Math.ceil(SPAN * 32_000)),
          `${reads.length} range reads, ${downloads.filter((d) => d.endsWith('audio.wav')).length} whole downloads`,
        );
        check(
          'progress says the archived recording is in parts',
          progress[0] === 'Transcribing the archived recording in parts' &&
            progress.includes('Transcribing part 1 of 4 (0:00–0:57)'),
          progress.join(' / '),
        );
      }

      // --- What the offer allows for against what the pieces reserve.
      {
        const id = '2026-08-02-piece006';
        seedLong(id);
        const reserved = [];
        const L = new Ledger({
          storage: fileLedgerStorage(ledgerDir),
          limits: () => ({ meetingUsd: 100, monthUsd: 100, dayUsd: 100 }),
        });
        const reserve = L.reserve.bind(L);
        L.reserve = (request) => {
          reserved.push(request.nano);
          return reserve(request);
        };
        spend.__setLedgerForTests(L);
        __setGeneratorForTests(undefined);
        ai.models.generateContent = async (request) => {
          const uri = request.contents[0].parts[0].fileData.fileUri;
          const n = Number(/(\d+)\.audio\.wav$/.exec(uri)[1]);
          return sdkOk(JSON.stringify(pieceReply(n, SPAN)));
        };
        try {
          const { error } = await silenced(() => buildTranscript(id, ['Alice Wong', 'Bob Lee'], () => {}));
          const meta = meetingMeta(id, { expectedAttendees: ['Alice Wong', 'Bob Lee'] });
          const saved = { transcript: null, speakers: [] };
          const at = L.now();
          // What the offer allows for transcribing: the whole ceiling less the
          // stages after it.
          const transcribing =
            worstCaseToFinish('transcribing', meta, TOTAL, saved, at) -
            worstCaseToFinish('identifying', meta, TOTAL, saved, at);
          const made = reserved.reduce((a, b) => a + b, 0);
          check(
            'the estimate counts the pieces',
            transcriptionCalls(TOTAL) === 4 && reserved.length === 4 && !error,
            `${transcriptionCalls(TOTAL)} counted, ${reserved.length} reserved, ${String(error ?? '')}`,
          );
          check(
            'the offer covers every piece reserved, at every attempt',
            transcribing >= made * MAX_ATTEMPTS,
            `${transcribing} >= ${made} x ${MAX_ATTEMPTS}`,
          );
          check(
            'and the first call it checks room for is at least the largest piece',
            firstCallCeiling('transcribing', meta, TOTAL, saved, at) >= Math.max(...reserved),
          );
        } finally {
          blockModelCalls();
          spend.__setLedgerForTests(undefined);
        }
      }

      // --- Through the server: Try again resumes, re-processing starts over,
      // and the pieces go once the transcript is saved.
      {
        const until = async (done, tries = 250) => {
          for (let i = 0; i < tries && !done(); i++) await new Promise((r) => setTimeout(r, 20));
          return done();
        };
        const statusOf = (id) => JSON.parse(fs.readFileSync(path.join(meetingFolder(id), 'meta.json'), 'utf8')).status;
        // Where a run stops. Each POST below answers once the run has started,
        // with the status already "transcribing", so "failed" here is the run's.
        const settled = (id) => ['awaiting_speakers', 'failed', 'complete'].includes(statusOf(id));
        config.port = await new Promise((resolve) => {
          const probe = net.createServer().listen(0, '127.0.0.1', () => {
            const { port } = probe.address();
            probe.close(() => resolve(port));
          });
        });
        const base = `http://127.0.0.1:${config.port}/api/meetings`;
        const L = new Ledger({
          storage: fileLedgerStorage(ledgerDir),
          limits: () => ({ meetingUsd: 100, monthUsd: 100, dayUsd: 100 }),
        });
        spend.__setLedgerForTests(L);
        console.log = console.warn = console.error = () => {};
        try {
          await import('../dist/index.js?boot=pieces');
          await fetch(base);

          const failedAfterTwo = async (id) => {
            seedLong(id, { meta: { status: 'failed', failedStage: 'transcribing', error: 'x' } });
            pieceModel([3]);
            await buildTranscript(id, [], () => {}).catch(() => {});
          };

          const R = '2026-08-02-piece007';
          await failedAfterTwo(R);
          const retry = pieceModel();
          const retried = await fetch(`${base}/${R}/retry`, { method: 'POST' });
          await until(() => settled(R));

          const X = '2026-08-02-piece008';
          await failedAfterTwo(X);
          const savedBefore = objects(X, 'transcript-pieces');
          const redo = pieceModel();
          const redone = await fetch(`${base}/${X}/retranscribe`, { method: 'POST' });
          await until(() => settled(X));

          Object.assign(console, { log: real.log, warn: real.warn, error: real.error });
          check(
            'Try again carries on from piece 3',
            retried.status === 200 &&
              retry.map((c) => c.label).join() === 'transcribe-piece-3,transcribe-piece-4,identify-speakers' &&
              statusOf(R) === 'awaiting_speakers',
            `${retried.status}: ${retry.map((c) => c.label).join()} -> ${statusOf(R)}`,
          );
          const transcript = JSON.parse(fs.readFileSync(path.join(meetingFolder(R), 'transcript.json'), 'utf8'));
          check('and saves the whole transcript', shape(transcript) === EXPECTED, shape(transcript));
          check(
            'once it is saved, the pieces are gone from the bucket and this disk',
            objects(R, 'pieces') === '' && objects(R, 'transcript-pieces') === '' && piecesHere(R) === '',
            `${objects(R, 'pieces')} / ${objects(R, 'transcript-pieces')} / ${piecesHere(R)}`,
          );
          check(
            'but the recording itself is kept',
            bucket.get(`meetings/${R}/audio.wav`)?.length === 44 + BYTES,
          );
          check(
            'pieces never become meeting documents',
            !fs.existsSync(path.join(meetingFolder(R), 'pieces')) &&
              !fs.readdirSync(meetingFolder(R)).some((n) => /audio\.wav$/.test(n)),
            fs.readdirSync(meetingFolder(R)).join(),
          );
          check(
            're-processing from scratch discards the saved pieces and pays for all four',
            savedBefore === '01.json,02.json' &&
              redone.status === 200 &&
              redo.map((c) => c.label).join() ===
                'transcribe-piece-1,transcribe-piece-2,transcribe-piece-3,transcribe-piece-4,identify-speakers' &&
              statusOf(X) === 'awaiting_speakers' &&
              objects(X, 'pieces') === '' &&
              objects(X, 'transcript-pieces') === '',
            `${savedBefore}; ${redone.status}: ${redo.map((c) => c.label).join()} -> ${statusOf(X)}`,
          );

          // Deleting the recording takes its pieces with it.
          const D = '2026-08-02-piece009';
          seedLong(D);
          bucket.set(`meetings/${D}/audio.wav`, Buffer.alloc(44));
          bucket.set(`meetings/${D}/pieces/01.audio.wav`, Buffer.alloc(44));
          bucket.set(`meetings/${D}/meta.json`, Buffer.from(JSON.stringify(meetingMeta(D))));
          const deleted = await fetch(`${base}/${D}/audio`, { method: 'DELETE' });
          check(
            'deleting the recording deletes its pieces, and nothing else',
            deleted.status === 200 &&
              !bucket.has(`meetings/${D}/audio.wav`) &&
              objects(D, 'pieces') === '' &&
              bucket.has(`meetings/${D}/meta.json`),
          );
        } finally {
          Object.assign(console, { log: real.log, warn: real.warn, error: real.error });
          spend.__setLedgerForTests(undefined);
        }
      }
    } finally {
      Object.assign(console, { log: real.log, warn: real.warn, error: real.error });
      config.gcsBucket = undefined;
      config.transcribePieceSeconds = real.transcribePieceSeconds;
      Object.assign(proto, {
        save: real.save,
        exists: real.exists,
        download: real.download,
        getMetadata: real.getMetadata,
        delete: real.delete,
        createWriteStream: real.createWriteStream,
        createReadStream: real.createReadStream,
      });
      GcsBucket.prototype.getFiles = real.getFiles;
      fs.rmSync(ledgerDir, { recursive: true, force: true });
    }
  }
} catch (err) {
  console.error('\nFATAL', err);
  failures++;
} finally {
  blockModelCalls();
  fs.rmSync(DATA, { recursive: true, force: true });
}

console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`}\n`);
process.exit(failures === 0 ? 0 : 1);
