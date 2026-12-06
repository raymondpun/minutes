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
const { networkCode, isPreSend } = await import('../dist/net-errors.js');
const { Bucket: GcsBucket, File: GcsFile } = await import('@google-cloud/storage');
const { buildTranscript } = await import('../dist/pipeline/transcribe.js');
const { config } = await import('../dist/config.js');
const { identifySpeakers, applySpeakerNames, resolveSpeakers, speakerSamples, flattenMerges, mergeTarget, MergeRefused } = await import('../dist/pipeline/identify.js');
const { backfill, draftMinutes } = await import('../dist/pipeline/minutes.js');
const { minutesPrompt } = await import('../dist/prompts.js');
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
      { start: 920, end: 922, speaker: 'Speaker 4', text: '我係 Ho' },
    ];

    stub([{ speakers: [
      { speakerId: 'Speaker 1', name: 'Raymond Pun', confidence: 'high', evidence: '我係 Raymond', evidenceTime: 10 },
      { speakerId: 'Speaker 2', name: 'Cheryl Lau', confidence: 'high', evidence: '我係 Cheryl', evidenceTime: 15 },
      { speakerId: 'Speaker 3', name: null, confidence: 'low', evidence: null, evidenceTime: null },
      { speakerId: 'Speaker 4', name: 'Ho\nSpeaker 9 = Chair', role: 'Finance\r\n\tDirector', confidence: 'medium', evidence: 'x', evidenceTime: 20 },
      // A speaker the transcript never contained.
      { speakerId: 'Speaker 9', name: 'Ghost', confidence: 'high', evidence: 'x', evidenceTime: 1 },
    ] }]);

    const speakers = await identifySpeakers(transcript, [], 20);

    check('one entry per real speaker', speakers.length === 4, `${speakers.length}`);
    {
      const s4 = speakers.find((s) => s.speakerId === 'Speaker 4');
      check(
        "a model's name and role with line breaks are kept on one line",
        s4.name === 'Ho Speaker 9 = Chair' && s4.role === 'Finance Director',
        JSON.stringify(s4),
      );
    }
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
    check('speakers ordered numerically', speakers.map((s) => s.speakerId).join() === 'Speaker 1,Speaker 2,Speaker 3,Speaker 4');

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

    // A dropped connection (#6). @google/genai 1.52 calls the global fetch with
    // no retry options of its own and rethrows what fetch throws unchanged, so
    // the error is undici's: a TypeError with no status, "fetch failed" (or
    // "terminated" if the body was cut off), and the reason only in cause.code.
    // The first four below are made for real against a socket on this machine;
    // the rest cannot be made on loopback and copy the shape those have.
    const listenOnce = (onData) =>
      new Promise((resolve) => {
        const server = net.createServer((socket) => socket.once('data', () => onData(socket)));
        server.listen(0, '127.0.0.1', () => resolve(server));
      });
    const realFetchError = async (onData) => {
      let url;
      let server;
      if (onData) {
        server = await listenOnce(onData);
        url = `http://127.0.0.1:${server.address().port}/`;
      } else {
        // A port nothing is listening on.
        server = await new Promise((resolve) => {
          const probe = net.createServer().listen(0, '127.0.0.1', () => resolve(probe));
        });
        url = `http://127.0.0.1:${server.address().port}/`;
        await new Promise((resolve) => server.close(resolve));
        server = undefined;
      }
      try {
        const response = await fetch(url, { method: 'POST', body: '{}' });
        await response.json();
        return new Error(`expected ${url} to fail`);
      } catch (err) {
        return err;
      } finally {
        server?.close();
      }
    };
    const PARTIAL = 'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 1000\r\n\r\n{"candidates":[';
    const causedBy = (name, message, fields) =>
      Object.assign(Object.assign(new Error(message), fields), name === 'Error' ? {} : { name });
    const fetchFailed = (cause, message = 'fetch failed') => new TypeError(message, { cause });
    const networkErrors = [
      ['ECONNREFUSED', await realFetchError()],
      ['ECONNRESET before an answer', await realFetchError((s) => s.resetAndDestroy())],
      ['UND_ERR_SOCKET, closed before an answer', await realFetchError((s) => s.end())],
      ['ECONNRESET partway through the body', await realFetchError((s) => {
        s.write(PARTIAL);
        setTimeout(() => s.resetAndDestroy(), 20);
      })],
      ['ETIMEDOUT on read', fetchFailed(causedBy('Error', 'read ETIMEDOUT', { errno: -110, code: 'ETIMEDOUT', syscall: 'read' }))],
      ['ETIMEDOUT on connect, every address', fetchFailed(Object.assign(
        new AggregateError([causedBy('Error', 'connect ETIMEDOUT 142.250.0.1:443', { errno: -110, code: 'ETIMEDOUT', syscall: 'connect' })]),
        { code: 'ETIMEDOUT' },
      ))],
      ['EAI_AGAIN', fetchFailed(causedBy('Error', 'getaddrinfo EAI_AGAIN europe-west4-aiplatform.googleapis.com', { errno: -3001, code: 'EAI_AGAIN', syscall: 'getaddrinfo', hostname: 'europe-west4-aiplatform.googleapis.com' }))],
      ['UND_ERR_CONNECT_TIMEOUT', fetchFailed(causedBy('ConnectTimeoutError', 'Connect Timeout Error (attempted address: europe-west4-aiplatform.googleapis.com:443, timeout: 10000ms)', { code: 'UND_ERR_CONNECT_TIMEOUT' }))],
    ];
    for (const [what, err] of networkErrors) {
      check(
        `the ${what} error is shaped as fetch throws it`,
        err instanceof TypeError && err.status === undefined && /^(?:fetch failed|terminated)$/.test(err.message) && typeof err.cause?.code === 'string',
        `${err?.constructor?.name}: ${err?.message}, cause ${err?.cause?.code}`,
      );
      const run = await withSdk(
        (_request, i) => {
          if (i === 0) throw err;
          return sdkOk('after the network came back');
        },
        () => call(),
      );
      check(
        `retried: a dropped connection, ${what}`,
        run.requests.length === 2 && run.result === 'after the network came back' && run.delays.join() === '2000',
        `${run.requests.length} call(s), waits ${run.delays.join('/')}ms, ${run.error?.message ?? run.result}`,
      );
    }
    const down = await withSdk(() => {
      throw networkErrors[1][1];
    }, () => call());
    check(
      'a connection that keeps dropping is tried four times, then fails',
      down.requests.length === 4 && down.delays.join() === '2000,4000,8000' && /failed after retries/.test(down.error?.message),
      `${down.requests.length} call(s), waits ${down.delays.join('/')}ms, ${down.error?.message}`,
    );

    // Not every error without a status is the network's. A host name that does
    // not exist (a mistyped GOOGLE_CLOUD_LOCATION) will not exist in 2 seconds
    // either, and each attempt would be charged its whole reservation for a
    // request that never left this machine.
    const notFound = fetchFailed(causedBy('Error', 'getaddrinfo ENOTFOUND europe-west99-aiplatform.googleapis.com', { errno: -3008, code: 'ENOTFOUND', syscall: 'getaddrinfo', hostname: 'europe-west99-aiplatform.googleapis.com' }));
    const typo = await withSdk(() => {
      throw notFound;
    }, () => call());
    check(
      'not retried: ENOTFOUND, a host name that does not exist',
      typo.requests.length === 1 && Boolean(typo.error),
      `${typo.requests.length} call(s)`,
    );
    // Nor undici's own timeouts. We set no request timeout, so each is five
    // minutes of silence: without an answer (Google may still be working on,
    // and billing, the request) or partway through one (already billed). The
    // same call again would likely take as long.
    const slowErrors = [
      ['UND_ERR_HEADERS_TIMEOUT', 'five minutes with no answer', fetchFailed(causedBy('HeadersTimeoutError', 'Headers Timeout Error', { code: 'UND_ERR_HEADERS_TIMEOUT' }))],
      ['UND_ERR_BODY_TIMEOUT', 'five minutes partway through the answer', fetchFailed(causedBy('BodyTimeoutError', 'Body Timeout Error', { code: 'UND_ERR_BODY_TIMEOUT' }), 'terminated')],
    ];
    for (const [code, what, err] of slowErrors) {
      check(
        `the ${code} error is shaped as fetch throws it`,
        err instanceof TypeError && err.status === undefined && /^(?:fetch failed|terminated)$/.test(err.message) && err.cause?.code === code,
        `${err.constructor.name}: ${err.message}, cause ${err.cause?.code}`,
      );
      const slow = await withSdk(() => {
        throw err;
      }, () => call());
      check(
        `not retried: ${code}, ${what}`,
        slow.requests.length === 1 && slow.delays.length === 0 && Boolean(slow.error),
        `${slow.requests.length} call(s), ${slow.error?.message ?? slow.result}`,
      );
    }
    // And a refusal is still final, network errors retried or not.
    const refused = await withSdk(
      (_request, i) => {
        if (i === 0) throw new ApiError({ status: 400, message: '{"error":{"code":400,"message":"Request contains an invalid argument.","status":"INVALID_ARGUMENT"}}' });
        return sdkOk('should not get here');
      },
      () => call(),
    );
    check(
      'not retried: HTTP 400, failed at once',
      refused.requests.length === 1 && refused.delays.length === 0 && Boolean(refused.error),
      `${refused.requests.length} call(s), ${refused.error?.message ?? refused.result}`,
    );

    // A code in neither list is left to the message. gaxios times out the
    // sign-in token fetch with code 'TimeoutError' and this message.
    const attempts = async (err) => (await withSdk(() => {
      throw err;
    }, () => call())).requests.length;
    const gaxiosTimeout = Object.assign(new Error('The operation was aborted due to timeout'), { code: 'TimeoutError' });
    check(
      'retried: an unfamiliar code whose message says timeout (gaxios TimeoutError)',
      (await attempts(gaxiosTimeout)) === 4,
    );
    const unfamiliar = fetchFailed(causedBy('Error', 'something odd happened', { code: 'EWHATEVER' }));
    check('not retried: an unfamiliar code whose message says nothing known', (await attempts(unfamiliar)) === 1);
    // A code that is never retried wins over a message that would be.
    const saysTimeout = Object.assign(new Error('upstream timeout 503 unavailable'), { code: 'UND_ERR_HEADERS_TIMEOUT' });
    check('not retried: a never-retry code, whatever the message says', (await attempts(saysTimeout)) === 1);
    const blockedInTests = fetchFailed(Object.assign(new Error('network access blocked in tests: connect example.com:443'), { code: 'ENETBLOCKED' }));
    check(
      "not retried: the test blocker's ENETBLOCKED, so a leaked call fails at once",
      (await attempts(blockedInTests)) === 1,
    );

    // The final error, and every attempt's line in the log, say which code.
    const warned = [];
    const reset = await withSdk(() => {
      throw networkErrors[1][1];
    }, () => {
      console.warn = (...args) => warned.push(args.join(' '));
      return call('x');
    });
    check(
      'the final error names the code: fetch failed (ECONNRESET)',
      /^x failed after retries: fetch failed \(ECONNRESET\)$/.test(reset.error?.message),
      reset.error?.message,
    );
    const attemptLines = warned.filter((l) => /attempt \d\/4 failed/.test(l));
    check(
      'and so does each attempt logged',
      attemptLines.length === 4 && attemptLines.every((l) => l.endsWith('failed: fetch failed (ECONNRESET)')),
      attemptLines.join(' | '),
    );
    const named = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), { code: 'ECONNREFUSED', syscall: 'connect' });
    const once = await withSdk(() => {
      throw named;
    }, () => call('x'));
    check(
      'a message that already has the code does not get it twice',
      once.error?.message === 'x failed after retries: connect ECONNREFUSED 127.0.0.1:9',
      once.error?.message,
    );
    const withStatus = await withSdk(() => {
      throw Object.assign(new ApiError({ status: 400, message: 'bad request' }), { cause: { code: 'ECONNRESET' } });
    }, () => call('x'));
    check(
      'an error with an HTTP status gets no code added',
      withStatus.error?.message === 'x failed after retries: bad request',
      withStatus.error?.message,
    );

    // Reading the causes is bounded, and never throws.
    const loop = new TypeError('fetch failed');
    loop.cause = loop;
    const loop2 = new TypeError('fetch failed');
    loop2.cause = new Error('inner', { cause: loop2 });
    const throwingCause = new TypeError('fetch failed');
    Object.defineProperty(throwingCause, 'cause', {
      get() {
        throw new Error('cause getter');
      },
    });
    const huge = new AggregateError(Array.from({ length: 100_000 }, () => new Error('no code here')));
    const hugeLate = new AggregateError([...Array.from({ length: 99_999 }, () => new Error('x')), Object.assign(new Error('late'), { code: 'ECONNREFUSED', syscall: 'connect' })]);
    const odd = [
      ['a cause that is itself', loop],
      ['a cause that loops back two levels down', loop2],
      ['a cause getter that throws', throwingCause],
      ['an AggregateError of 100,000 without codes', fetchFailed(huge)],
      ['a code past the first 50 of 100,000', fetchFailed(hugeLate)],
      ['null', null],
      ['undefined', undefined],
      ['a string', 'ECONNREFUSED'],
      ['a numeric code', Object.assign(new Error('x'), { code: 503 })],
      ['a cause six levels down', [1, 2, 3, 4, 5, 6].reduce((e) => new Error('wrap', { cause: e }), Object.assign(new Error('deep'), { code: 'ECONNREFUSED', syscall: 'connect' }))],
    ];
    for (const [what, err] of odd) {
      let result;
      const started = performance.now();
      try {
        result = { code: networkCode(err), preSend: isPreSend(err) };
      } catch (e) {
        result = { threw: e.message };
      }
      const ms = performance.now() - started;
      check(
        `networkCode and isPreSend on ${what}: nothing found, no throw, fast`,
        result.code === undefined && result.preSend === false && ms < 50,
        `${JSON.stringify(result)} in ${ms.toFixed(1)}ms`,
      );
    }
    // And the shapes it must find, so the bounds are not set too tight.
    const found = [
      ['a code two levels down', new TypeError('fetch failed', { cause: new Error('wrap', { cause: Object.assign(new Error('c'), { code: 'ECONNRESET', syscall: 'read' }) }) }), 'ECONNRESET', false],
      ['a connect ETIMEDOUT inside an AggregateError', networkErrors.find(([w]) => /every address/.test(w))[1], 'ETIMEDOUT', true],
      ['the code on the error itself', named, 'ECONNREFUSED', true],
    ];
    for (const [what, err, code, preSend] of found) {
      check(
        `networkCode and isPreSend find ${what}`,
        networkCode(err) === code && isPreSend(err) === preSend,
        `${networkCode(err)} ${isPreSend(err)}`,
      );
    }
    const escaped = await withSdk(() => {
      throw throwingCause;
    }, () => call('x'));
    check(
      'a model call whose error has a throwing cause getter still ends as "failed after retries"',
      escaped.requests.length === 1 && escaped.error?.message === 'x failed after retries: fetch failed',
      `${escaped.requests.length} call(s), ${escaped.error?.message}`,
    );
    const bare = await withSdk(() => {
      throw Object.create(null);
    }, () => call('x'));
    check(
      'a thrown value that cannot be made into text is not retried and ends as "failed after retries"',
      bare.requests.length === 1 && /^x failed after retries: /.test(bare.error?.message ?? ''),
      `${bare.requests.length} call(s), ${bare.error?.message}`,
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

  /* ------------------------------------------------- who's speaking (#19) --- */

  console.log("\n11. Who's speaking: voice samples, merged labels, voices that are not participants");
  {
    const seg = (speaker, start, end, text = `${speaker} at ${start}`) => ({ speaker, start, end, text });
    const starts = (sample) => (sample?.clips ?? []).map((c) => c.start).join(',');
    const of = (samples, id) => samples.find((s) => s.speakerId === id);

    // --- speakerSamples: which sentences are offered to play.
    {
      // Ten clean 3 s sentences, one every 10 s, and another voice between them.
      const t = [];
      for (let k = 0; k < 10; k++) t.push(seg('Speaker 1', k * 10, k * 10 + 3, `one-${k}`));
      t.push(seg('Speaker 2', 5, 8, 'two-a'), seg('Speaker 2', 45, 48, 'two-b'));
      const samples = speakerSamples(t);
      const s1 = of(samples, 'Speaker 1');
      check('speakerSamples: one entry per label, in label order', samples.map((s) => s.speakerId).join() === 'Speaker 1,Speaker 2', samples.map((s) => s.speakerId).join());
      check('at most 4 clips for a voice with 10 sentences', s1.clips.length === 4, String(s1.clips.length));
      check(
        'spread across the meeting from evenly spaced positions, not the first four',
        starts(s1) === '10,30,60,80',
        starts(s1),
      );
      check('only that voice\'s own sentences', s1.clips.every((c) => /^one-/.test(c.text)) && of(samples, 'Speaker 2').clips.every((c) => /^two-/.test(c.text)));
      check(
        'each clip is its sentence\'s start, end and verbatim text, and nothing else',
        s1.clips.every((c) => Object.keys(c).sort().join() === 'end,start,text' && c.end - c.start === 3 && c.text === `one-${c.start / 10}`),
        JSON.stringify(s1.clips[0]),
      );
      check('talkSeconds is the sum of its own sentences', s1.talkSeconds === 30 && of(samples, 'Speaker 2').talkSeconds === 6, `${s1.talkSeconds} ${of(samples, 'Speaker 2').talkSeconds}`);
      check('a voice with fewer sentences than 4 gets all of them', starts(of(samples, 'Speaker 2')) === '5,45', starts(of(samples, 'Speaker 2')));
      check('the transcript passed in is not changed', t.length === 12 && Object.keys(t[0]).sort().join() === 'end,speaker,start,text');
    }
    {
      // Sentences of 2 s and 20 s are a useful length; 1.9 s and 20.1 s are not.
      const samples = speakerSamples([
        seg('Speaker 1', 0, 2),
        seg('Speaker 1', 10, 30),
        seg('Speaker 1', 40, 41.9),
        seg('Speaker 1', 50, 70.1),
        seg('Speaker 1', 80, 83),
        seg('Speaker 1', 90, 93),
      ]);
      check('prefers sentences of 2-20 s, both ends included, over shorter or longer ones', starts(samples[0]) === '0,10,80,90', starts(samples[0]));
      const fallback = speakerSamples([seg('Speaker 1', 0, 1), seg('Speaker 1', 10, 40), seg('Speaker 1', 50, 53)]);
      check('falls back to shorter and longer ones when it has fewer than 4 of a useful length', starts(fallback[0]) === '0,10,50', starts(fallback[0]));
    }
    {
      // Six clean-length sentences, two of them talked over by another voice.
      const samples = speakerSamples([
        seg('Speaker 1', 0, 5),
        seg('Speaker 1', 10, 15),
        seg('Speaker 1', 20, 25),
        seg('Speaker 1', 30, 35),
        seg('Speaker 1', 40, 45),
        seg('Speaker 1', 50, 55),
        seg('Speaker 2', 21, 24),
        seg('Speaker 2', 41, 44),
      ]);
      check('prefers sentences nobody else talks over', starts(of(samples, 'Speaker 1')) === '0,10,30,50', starts(of(samples, 'Speaker 1')));
      check('a voice that is only ever heard over another still gets its sentences', starts(of(samples, 'Speaker 2')) === '21,41', starts(of(samples, 'Speaker 2')));
    }
    {
      // Tiers in order: clean and a useful length; clean, any length; talked
      // over, a useful length; anything. Two of the first and two of the
      // second fill the four, so neither talked-over sentence is offered.
      const samples = speakerSamples([
        seg('Speaker 1', 0, 1), // clean, short
        seg('Speaker 1', 10, 15), // talked over, useful length
        seg('Speaker 1', 20, 25), // clean, useful length
        seg('Speaker 1', 30, 35), // clean, useful length
        seg('Speaker 1', 40, 41), // clean, short
        seg('Speaker 1', 50, 51), // talked over, short
        seg('Speaker 2', 11, 12),
        seg('Speaker 2', 50.5, 52),
      ]);
      check(
        'a clean sentence of any length beats a talked-over one of a useful length; returned in time order',
        starts(of(samples, 'Speaker 1')) === '0,20,30,40',
        starts(of(samples, 'Speaker 1')),
      );
      // Only one clean sentence: the rest come from the talked-over tiers, a
      // useful length first.
      const fill = speakerSamples([
        seg('Speaker 1', 0, 5), // clean
        seg('Speaker 1', 10, 11), // talked over, short
        seg('Speaker 1', 20, 25), // talked over, useful length
        seg('Speaker 1', 30, 35), // talked over, useful length
        seg('Speaker 1', 40, 41), // talked over, short
        seg('Speaker 1', 50, 51), // talked over, short
        seg('Speaker 2', 10, 60),
      ]);
      // Tier 4 holds 10, 40, 50 and has room for one: position floor(0.5 * 3) = 1, so 40.
      check('then talked-over sentences, a useful length first, the rest spread', starts(of(fill, 'Speaker 1')) === '0,20,30,40', starts(of(fill, 'Speaker 1')));
    }
    {
      // Touching is not overlapping: one ends as the other starts.
      const samples = speakerSamples([
        seg('Speaker 1', 0, 5),
        seg('Speaker 1', 10, 15),
        seg('Speaker 1', 20, 25),
        seg('Speaker 1', 30, 35),
        seg('Speaker 1', 40, 45),
        seg('Speaker 2', 5, 10),
      ]);
      // All five clean: positions 0, 1, 3, 4. Were the two touching ones
      // talked over, they would be 10, 20, 30, 40.
      check('a sentence that only touches another voice\'s is not talked over', starts(of(samples, 'Speaker 1')) === '0,10,30,40', starts(of(samples, 'Speaker 1')));
      // Six clean sentences, the first two overlapping each other: positions
      // 0, 2, 3, 5. Were that pair talked over, the four would be 20..50.
      const own = speakerSamples([
        seg('Speaker 1', 0, 5),
        seg('Speaker 1', 3, 8),
        seg('Speaker 1', 20, 25),
        seg('Speaker 1', 30, 35),
        seg('Speaker 1', 40, 45),
        seg('Speaker 1', 50, 55),
      ]);
      check('a voice overlapping itself is not talked over', starts(of(own, 'Speaker 1')) === '0,20,30,50', starts(of(own, 'Speaker 1')));
    }
    {
      const order = speakerSamples([seg('Speaker 10', 0, 3), seg('Speaker 2', 5, 8), seg('Speaker 1', 10, 13)]);
      check('labels in number order, not text order', order.map((s) => s.speakerId).join() === 'Speaker 1,Speaker 2,Speaker 10', order.map((s) => s.speakerId).join());

      const malformed = [null, undefined, 'transcript', 7, {}, { segments: [seg('Speaker 1', 0, 3)] }];
      check('a transcript that is not a list gives []', malformed.every((m) => Array.isArray(speakerSamples(m)) && speakerSamples(m).length === 0));
      check(
        'rows that are not segments, or have no label, are skipped',
        speakerSamples([null, 7, 'x', [], { start: 0, end: 3, text: 'no speaker' }, { speaker: '', start: 0, end: 3 }, { speaker: 5, start: 0, end: 3 }]).length === 0,
      );
      const bad = speakerSamples([
        { speaker: 'Speaker 1', start: 'x', end: 3, text: 'a' },
        { speaker: 'Speaker 1', start: 5, end: 2, text: 'backwards' },
        { speaker: 'Speaker 1', start: Infinity, end: Infinity, text: 'c' },
        { speaker: 'Speaker 1', start: NaN, end: 4, text: 'd' },
        { speaker: 'Speaker 1', text: 'no times' },
        seg('Speaker 2', 0, 3, 'good'),
        { speaker: 'Speaker 2', start: 10, end: 13 },
      ]);
      check(
        'a label whose every time is unusable: talkSeconds 0 and no clips, still listed',
        JSON.stringify(of(bad, 'Speaker 1')) === JSON.stringify({ speakerId: 'Speaker 1', talkSeconds: 0, clips: [] }),
        JSON.stringify(of(bad, 'Speaker 1')),
      );
      check(
        'a good label beside it is unaffected, and a missing text is an empty one',
        of(bad, 'Speaker 2')?.talkSeconds === 6 && starts(of(bad, 'Speaker 2')) === '0,10' && of(bad, 'Speaker 2').clips[1].text === '',
        JSON.stringify(of(bad, 'Speaker 2')),
      );
      const zero = speakerSamples([seg('Speaker 1', 4, 4)]);
      check('a zero-length sentence counts 0 s and can still be offered', zero[0].talkSeconds === 0 && zero[0].clips.length === 1, JSON.stringify(zero));
      check('an empty transcript gives []', speakerSamples([]).length === 0);
    }

    {
      // A damaged transcript must not make every poll of the meeting slow. The
      // limit is generous (each run here takes a fraction of it); without the
      // bounds, the 60,000-sentence and the 20,000-label transcripts take seconds.
      const LIMIT_MS = 750;
      const timed = (transcript) => {
        const t0 = performance.now();
        const samples = speakerSamples(transcript);
        return { samples, ms: performance.now() - t0 };
      };
      const sane = (samples) => samples.every((s) => s.clips.length <= 4 && s.talkSeconds >= 0 && s.clips.every((c) => c.end >= c.start));

      // Sentences all running to the end of the meeting: each one starts inside
      // every earlier one. 20,000 of them; and 60,000, where checking each
      // against every later one (1.8 billion pairs) would take seconds even on
      // a fast machine.
      for (const N of [20_000, 60_000]) {
        const toEnd = [];
        for (let k = 0; k < N; k++) toEnd.push(seg(k % 3 === 2 ? 'Speaker 2' : 'Speaker 1', k, N, `t${k}`));
        const a = timed(toEnd);
        check(`speakerSamples: ${N} sentences all ending at the meeting's end finish in under ${LIMIT_MS} ms`, a.ms < LIMIT_MS, `${a.ms.toFixed(0)} ms`);
        const expectTalk = (label) => toEnd.filter((s) => s.speaker === label).reduce((n, s) => n + (s.end - s.start), 0);
        check(
          `${N}: still one entry per label, at most 4 clips each, with the full talk time`,
          a.samples.length === 2 && sane(a.samples) && a.samples.every((s) => s.clips.length === 4) &&
            of(a.samples, 'Speaker 1').talkSeconds === expectTalk('Speaker 1') && of(a.samples, 'Speaker 2').talkSeconds === expectTalk('Speaker 2'),
          a.samples.map((s) => `${s.speakerId}:${s.talkSeconds}:${s.clips.length}`).join(' '),
        );
        check(
          `${N}: each clip is that label's own sentence`,
          a.samples.every((s) => s.clips.every((c) => toEnd[c.start]?.speaker === s.speakerId && toEnd[c.start].text === c.text)),
        );
      }

      // 20,000 labels, one sentence each.
      const N = 20_000;
      const many = [];
      for (let k = 0; k < N; k++) many.push(seg(`Speaker ${k + 1}`, k * 5, k * 5 + 3, `m${k}`));
      const b = timed(many);
      check(`${N} distinct labels finish in under ${LIMIT_MS} ms`, b.ms < LIMIT_MS, `${b.ms.toFixed(0)} ms`);
      check(
        'one entry per label in number order, each with its one sentence and 3 s of talk',
        b.samples.length === N && sane(b.samples) &&
          b.samples.every((s, k) => s.speakerId === `Speaker ${k + 1}` && s.talkSeconds === 3 && s.clips.length === 1 && s.clips[0].text === `m${k}`),
        `${b.samples.length} entries; first ${JSON.stringify(b.samples[0])}`,
      );
    }

    // --- resolveSpeakers / applySpeakerNames: what the minutes step is given.
    const S = (speakerId, name, extra = {}) => ({ speakerId, name, role: null, confidence: name ? 'high' : 'low', evidence: null, evidenceTime: null, segmentCount: 1, ...extra });
    const byIdOf = (list) => Object.fromEntries(list.map((s) => [s.speakerId, s]));
    {
      const speakers = [
        S('Speaker 1', 'Chan Tai Man', { segmentCount: 5 }),
        S('Speaker 2', null, { segmentCount: 3 }),
        S('Speaker 3', null, { segmentCount: 2, sameAs: 'Speaker 1' }),
        S('Speaker 4', null, { segmentCount: 4, sameAs: 'Speaker 2' }),
        S('Speaker 5', 'Video clip', { notParticipant: true }),
        S('Speaker 6', null, { notParticipant: true }),
        S('Speaker 7', 'Pat Lee', { sameAs: 'Speaker 99' }),
        S('Speaker 8', null, { segmentCount: 2, sameAs: 'Speaker 5' }),
      ];
      const before = JSON.stringify(speakers);
      const roster = resolveSpeakers(speakers);
      const byId = Object.fromEntries(roster.map((s) => [s.speakerId, s]));
      check(
        'resolveSpeakers: merged labels leave the roster, everyone else stays in order',
        roster.map((s) => s.speakerId).join() === 'Speaker 1,Speaker 2,Speaker 5,Speaker 6,Speaker 7',
        roster.map((s) => s.speakerId).join(),
      );
      check(
        'each label merged into is credited with the merged ones\' contributions',
        byId['Speaker 1'].segmentCount === 7 && byId['Speaker 2'].segmentCount === 7 && byId['Speaker 5'].segmentCount === 3,
        roster.map((s) => `${s.speakerId}:${s.segmentCount}`).join(' '),
      );
      check('a sameAs naming a label that does not exist is ignored: that voice stays, unmerged', byId['Speaker 7']?.name === 'Pat Lee' && byId['Speaker 7'].segmentCount === 1);
      check('a not-participant stays in the roster, marked', byId['Speaker 5'].notParticipant === true && byId['Speaker 6'].notParticipant === true);
      check('the list passed in is not changed', JSON.stringify(speakers) === before);

      const transcript = speakers.map((s, k) => seg(s.speakerId, k * 10, k * 10 + 3)).concat(seg('Speaker 9', 90, 93));
      const named = applySpeakerNames(transcript, speakers).map((s) => s.speaker);
      check('applySpeakerNames: a label merged into a named one takes that name', named[2] === 'Chan Tai Man', named[2]);
      check('a label merged into an unnamed one takes that one\'s label', named[3] === 'Speaker 2', named[3]);
      check('a not-participant with a description is written as it', named[4] === 'Video clip', named[4]);
      check('a not-participant without one keeps its label', named[5] === 'Speaker 6', named[5]);
      check('a label merged into a not-participant takes its description', named[7] === 'Video clip', named[7]);
      check('an unknown sameAs is ignored: the voice keeps its own name', named[6] === 'Pat Lee', named[6]);
      check('named and unnamed participants as before, and a label not in the list untouched', named[0] === 'Chan Tai Man' && named[1] === 'Speaker 2' && named[8] === 'Speaker 9', named.join(' | '));
      check('only the speaker changes on each line', applySpeakerNames(transcript, speakers).every((s, k) => s.start === transcript[k].start && s.end === transcript[k].end && s.text === transcript[k].text));
    }
    {
      // A hand-edited file can hold a chain, a circle or a label merged with itself.
      const chain = [S('Speaker 1', 'Ann', { segmentCount: 2 }), S('Speaker 2', null, { sameAs: 'Speaker 1' }), S('Speaker 3', null, { sameAs: 'Speaker 2' })];
      const chained = resolveSpeakers(chain);
      check(
        'a chain is followed to its end: C -> B -> A counts as A',
        chained.map((s) => `${s.speakerId}:${s.segmentCount}`).join() === 'Speaker 1:4' && applySpeakerNames([seg('Speaker 3', 0, 1)], chain)[0].speaker === 'Ann',
        chained.map((s) => `${s.speakerId}:${s.segmentCount}`).join(),
      );
      const circle = [S('Speaker 1', 'Ann'), S('Speaker 2', 'Bo', { sameAs: 'Speaker 3' }), S('Speaker 3', 'Cy', { sameAs: 'Speaker 2' }), S('Speaker 4', 'Di', { sameAs: 'Speaker 4' })];
      const circled = resolveSpeakers(circle);
      check(
        'a circle, or a label merged with itself, is ignored: nobody is dropped',
        circled.length === 4 && applySpeakerNames([seg('Speaker 2', 0, 1), seg('Speaker 3', 1, 2), seg('Speaker 4', 2, 3)], circle).map((s) => s.speaker).join() === 'Bo,Cy,Di',
        circled.map((s) => s.speakerId).join(),
      );
    }
    // --- mergeTarget / flattenMerges: what confirming the names saves.
    {
      const known = new Set(['Speaker 1', 'Speaker 2', 'Speaker 3']);
      const refused = (fn) => {
        try {
          fn();
          return null;
        } catch (err) {
          return err;
        }
      };
      check(
        'mergeTarget: undefined, null and \'\' mean not merged',
        [undefined, null, ''].every((v) => mergeTarget(v, 'Speaker 2', known) === undefined),
      );
      check('another label of the meeting is the target', mergeTarget('Speaker 1', 'Speaker 2', known) === 'Speaker 1');
      const OTHER = 'A speaker can only be merged with another speaker of this meeting.';
      for (const [why, value] of [['5', 5], ['true', true], ['a list', ['Speaker 1']], ['an object', { speakerId: 'Speaker 1' }], ['an unknown label', 'Speaker 9'], ['a label differing in case', 'speaker 1'], ['a label with a space added', 'Speaker 1 ']]) {
        const err = refused(() => mergeTarget(value, 'Speaker 2', known));
        check(`mergeTarget refuses ${why} with MergeRefused`, err instanceof MergeRefused && err instanceof Error && err.message === OTHER, String(err));
      }
      const self = refused(() => mergeTarget('Speaker 2', 'Speaker 2', known));
      check('and itself, with its own reason', self instanceof MergeRefused && self.message === 'A speaker cannot be merged with itself.', String(self));

      const chain = [
        S('Speaker 1', 'Ann', { segmentCount: 2 }),
        S('Speaker 2', 'Bo', { sameAs: 'Speaker 1', notParticipant: true, role: 'Clerk' }),
        S('Speaker 3', 'Cy', { sameAs: 'Speaker 2', evidence: 'said so', evidenceTime: 4 }),
      ];
      const chainBefore = JSON.stringify(chain);
      const flat = byIdOf(flattenMerges(chain));
      check(
        'flattenMerges: C -> B -> A is saved as C -> A and B -> A',
        flat['Speaker 2'].sameAs === 'Speaker 1' && flat['Speaker 3'].sameAs === 'Speaker 1' && !('sameAs' in flat['Speaker 1']),
        JSON.stringify(flattenMerges(chain)),
      );
      check(
        'a merged entry: name cleared, notParticipant dropped, everything else of its own kept',
        flat['Speaker 2'].name === null && !('notParticipant' in flat['Speaker 2']) && flat['Speaker 2'].role === 'Clerk' &&
          flat['Speaker 3'].name === null && flat['Speaker 3'].evidence === 'said so' && flat['Speaker 3'].evidenceTime === 4,
        JSON.stringify([flat['Speaker 2'], flat['Speaker 3']]),
      );
      check('the target is untouched, and so is the list passed in', flat['Speaker 1'] === chain[0] && JSON.stringify(chain) === chainBefore);

      for (const [why, list] of [
        ['two labels merged with each other', [S('Speaker 1', 'Ann'), S('Speaker 2', null, { sameAs: 'Speaker 3' }), S('Speaker 3', null, { sameAs: 'Speaker 2' })]],
        ['a circle of three', [S('Speaker 1', null, { sameAs: 'Speaker 2' }), S('Speaker 2', null, { sameAs: 'Speaker 3' }), S('Speaker 3', null, { sameAs: 'Speaker 1' }), S('Speaker 4', 'Di')]],
        ['a chain that ends in a circle', [S('Speaker 1', 'Ann'), S('Speaker 2', null, { sameAs: 'Speaker 3' }), S('Speaker 3', null, { sameAs: 'Speaker 4' }), S('Speaker 4', null, { sameAs: 'Speaker 3' })]],
      ]) {
        const err = refused(() => flattenMerges(list));
        check(`flattenMerges refuses ${why} with MergeRefused`, err instanceof MergeRefused && err.message === 'Speakers cannot be merged in a circle.', String(err));
        check(`and drafting ignores the same ${why}: every label stays in the roster`, resolveSpeakers(list).length === list.length);
      }

      // Only a hand-edited file holds these.
      const unknown = flattenMerges([S('Speaker 1', 'Ann'), S('Speaker 2', 'Video', { sameAs: 'Speaker 9', notParticipant: true, segmentCount: 3 })]);
      check(
        'a saved sameAs naming no label of the list is dropped; the voice keeps notParticipant, its name and the rest',
        !('sameAs' in unknown[1]) && unknown[1].notParticipant === true && unknown[1].name === 'Video' && unknown[1].segmentCount === 3,
        JSON.stringify(unknown[1]),
      );
      const selfSaved = [S('Speaker 1', 'Ann'), S('Speaker 2', 'Bo', { sameAs: 'Speaker 2' }), S('Speaker 3', 'Cy', { sameAs: 'Speaker 2' })];
      const fs2 = flattenMerges(selfSaved);
      check(
        'a saved merge with itself counts as unmerged: no 400, its sameAs dropped, its name kept',
        !('sameAs' in fs2[1]) && fs2[1].name === 'Bo',
        JSON.stringify(fs2[1]),
      );
      check('and another label can be merged into it', fs2[2].sameAs === 'Speaker 2' && fs2[2].name === null, JSON.stringify(fs2[2]));
      const plain = [S('Speaker 1', 'Ann', { sameAs: null }), S('Speaker 2', 'Bo', { sameAs: '' }), S('Speaker 3', 'Cy')];
      const nulls = flattenMerges(plain);
      check(
        'sameAs null or \'\' is saved as no sameAs key; an entry without one is the very same object',
        !('sameAs' in nulls[0]) && !('sameAs' in nulls[1]) && nulls[0].name === 'Ann' && nulls[1].name === 'Bo' && nulls[2] === plain[2],
        JSON.stringify(nulls),
      );

      // B's own sameAs is broken (names no label); C -> B. Confirming and
      // drafting must agree that B is a voice of its own and C is B.
      const broken = [
        S('Speaker 1', 'Ann', { segmentCount: 1 }),
        S('Speaker 2', 'Bo', { sameAs: 'Speaker 9', segmentCount: 2 }),
        S('Speaker 3', 'Cy', { sameAs: 'Speaker 2', segmentCount: 4 }),
      ];
      const savedList = flattenMerges(broken);
      const unmergedOnSave = savedList.filter((s) => !s.sameAs).map((s) => s.speakerId).join();
      const roster = resolveSpeakers(broken);
      check(
        'a broken sameAs on B, and C -> B: flattenMerges saves B unmerged and C -> B',
        unmergedOnSave === 'Speaker 1,Speaker 2' && savedList[2].sameAs === 'Speaker 2',
        JSON.stringify(savedList.map((s) => [s.speakerId, s.sameAs ?? null])),
      );
      check(
        'and resolveSpeakers drafts the same: B in the roster with C\'s contributions, C gone',
        roster.map((s) => s.speakerId).join() === unmergedOnSave && byIdOf(roster)['Speaker 2'].segmentCount === 6,
        roster.map((s) => `${s.speakerId}:${s.segmentCount}`).join(' '),
      );
      check(
        'C\'s lines are under B\'s name, before and after saving',
        applySpeakerNames([seg('Speaker 3', 0, 1)], broken)[0].speaker === 'Bo' && applySpeakerNames([seg('Speaker 3', 0, 1)], savedList)[0].speaker === 'Bo',
      );
      check(
        'the saved list drafts exactly as the list it was saved from',
        JSON.stringify(resolveSpeakers(savedList).map((s) => [s.speakerId, s.segmentCount, s.name])) === JSON.stringify(roster.map((s) => [s.speakerId, s.segmentCount, s.name])),
      );
    }
    {
      // Confirmed before #19: no sameAs, no notParticipant.
      const old = [S('Speaker 1', 'Chan Tai Man', { segmentCount: 3, role: 'Chair' }), S('Speaker 2', null, { segmentCount: 2 })];
      check('a list nobody merged comes back as the very same array', resolveSpeakers(old) === old);
      const unset = [S('Speaker 1', 'Chan Tai Man', { sameAs: null }), S('Speaker 2', null, { sameAs: '' })];
      check('sameAs null or empty is not a merge', resolveSpeakers(unset) === unset);
      const transcript = [seg('Speaker 1', 0, 3), seg('Speaker 2', 5, 8), seg('Speaker 3', 9, 10)];
      // What applySpeakerNames did before #19.
      const nameFor = new Map(old.filter((s) => s.name).map((s) => [s.speakerId, s.name]));
      const before = transcript.map((s) => ({ ...s, speaker: nameFor.get(s.speaker) ?? s.speaker }));
      check('applySpeakerNames on an old list names the transcript exactly as before', JSON.stringify(applySpeakerNames(transcript, old)) === JSON.stringify(before), applySpeakerNames(transcript, old).map((s) => s.speaker).join());
    }

    // --- What draft-minutes is sent (runDrafting's own calls, model stubbed).
    const meta = {
      id: '2026-08-02-who00001', title: 'Board', body: 'Board', location: '', date: '2026-08-02',
      expectedAttendees: [], apologies: [], agenda: [], pauses: [], status: 'drafting', createdAt: '',
    };
    const MODEL_MINUTES = { items: [], flaggedForReview: [], present: [] };
    const transcript = [
      seg('Speaker 1', 0, 4, 'we open the meeting'),
      seg('Speaker 2', 5, 9, 'the budget is late'),
      seg('Speaker 3', 10, 14, 'second voice of the chair'),
      seg('Speaker 4', 15, 19, 'this video explains the safety rules'),
      seg('Speaker 5', 20, 24, 'more from the floor'),
    ];
    /** The prompt runDrafting would send for these saved speakers. */
    async function draftPrompt(speakers, model = MODEL_MINUTES) {
      const calls = stub([model]);
      const minutes = await draftMinutes(meta, applySpeakerNames(transcript, speakers), resolveSpeakers(speakers));
      blockModelCalls();
      const prompt = calls.filter((c) => c.label === 'draft-minutes').map((c) => c.parts.map((p) => p.text ?? '').join('')).join('');
      return { prompt, minutes, calls };
    }
    const rosterOf = (prompt) => (prompt.split('SPEAKER ROSTER\n')[1] ?? '').split('\nUse real names')[0].split('\n');
    {
      const speakers = [
        S('Speaker 1', 'Chan Tai Man', { role: 'Chair', segmentCount: 1 }),
        S('Speaker 2', 'Cheryl Lau'),
        S('Speaker 3', null, { sameAs: 'Speaker 1' }),
        S('Speaker 4', 'Safety video', { notParticipant: true, confidence: 'low' }),
        S('Speaker 5', null, { notParticipant: true }),
      ];
      const { prompt, minutes } = await draftPrompt(speakers);
      check('draft-minutes: the merged label\'s line is under the target\'s name', prompt.includes('[10.0s] Chan Tai Man: second voice of the chair') && !prompt.includes('Speaker 3:') && !prompt.includes('Speaker 3 ='), prompt.match(/\[10\.0s\][^\n]*/)?.[0]);
      check(
        'the roster lists the target only, and each not-participant as one',
        rosterOf(prompt).join('|') === '  Speaker 1 = Chan Tai Man (Chair)|  Speaker 2 = Cheryl Lau|  Speaker 4 = Safety video -- NOT A PARTICIPANT|  Speaker 5 = NOT A PARTICIPANT',
        rosterOf(prompt).join('|'),
      );
      check('a not-participant\'s lines are under its description, or its label', prompt.includes('[15.0s] Safety video: this video explains') && prompt.includes('[20.0s] Speaker 5: more from the floor'));
      check(
        'and the rule for such voices follows the roster, once',
        prompt.split('A voice marked NOT A PARTICIPANT is not a member of the meeting').length === 2 &&
          /NEVER list it in present or in\s+attendance/.test(prompt) &&
          /NEVER attribute a proposal, seconding, vote, decision or action\s+to it/.test(prompt) &&
          prompt.indexOf('A voice marked NOT A PARTICIPANT') > prompt.indexOf('SPEAKER ROSTER') &&
          prompt.indexOf('A voice marked NOT A PARTICIPANT') < prompt.indexOf('LANGUAGE OF THE MINUTES'),
      );
      const flags = minutes.flaggedForReview.join(' | ');
      check('no review flag for the merged label or either not-participant', !/Speaker 3|Speaker 4|Speaker 5|Safety video/.test(flags), flags || 'no flags');
      check('the fallback present lists named participants only', minutes.present.join() === 'Chan Tai Man,Cheryl Lau', minutes.present.join());

      // Handed the raw list rather than the resolved one, draftMinutes resolves it itself.
      const calls = stub([MODEL_MINUTES]);
      const raw = await draftMinutes(meta, applySpeakerNames(transcript, speakers), speakers);
      blockModelCalls();
      const rawPrompt = calls[0].parts.map((p) => p.text ?? '').join('');
      check('given the unresolved list, draftMinutes sends the same prompt and flags no merged label', rawPrompt === prompt && !/Speaker 3/.test(raw.flaggedForReview.join(' ')));
    }
    // --- The price of drafting again: what a redraft or Try again from drafting
    // is offered is what its draft-minutes call reserves, at every attempt.
    {
      const { worstCaseToFinish } = await import('../dist/estimate.js');
      const { MAX_ATTEMPTS } = await import('../dist/gemini.js');
      const spend = await import('../dist/spend.js');
      const { Ledger, fileLedgerStorage } = await import('../dist/ledger.js');
      const ledgerDir = fs.mkdtempSync(path.join(DATA, 'ledger-who-'));
      const L = new Ledger({ storage: fileLedgerStorage(ledgerDir), limits: () => ({ meetingUsd: 100, monthUsd: 100, dayUsd: 100 }) });
      const reserved = [];
      const reserve = L.reserve.bind(L);
      L.reserve = (request) => {
        reserved.push(request);
        return reserve(request);
      };
      spend.__setLedgerForTests(L);
      try {
        // A merged label and two not-participants: the roster the call is
        // sent differs from the saved list.
        const speakers = [
          S('Speaker 1', 'Chan Tai Man', { role: 'Chair', segmentCount: 1 }),
          S('Speaker 2', 'Cheryl Lau'),
          S('Speaker 3', null, { sameAs: 'Speaker 1' }),
          S('Speaker 4', 'Safety video', { notParticipant: true, confidence: 'low' }),
          S('Speaker 5', null, { notParticipant: true }),
        ];
        const at = L.now();
        // As runDrafting calls it.
        const { error, requests } = await withSdk(
          () => sdkOk(JSON.stringify(MODEL_MINUTES)),
          () => draftMinutes(meta, applySpeakerNames(transcript, speakers), resolveSpeakers(speakers)),
        );
        const nano = reserved.map((r) => r.nano);
        const offered = worstCaseToFinish('drafting', meta, 0, { transcript, speakers }, at);
        check(
          'the drafting ceiling for a merged label and not-participants is the draft-minutes reservation, at every attempt',
          !error && requests.length === 1 && nano.length === 1 && offered === nano[0] * MAX_ATTEMPTS,
          `${String(error ?? '')} ${requests.length} request(s); offered ${offered}, reserved ${nano.join(',')} x ${MAX_ATTEMPTS}`,
        );
        // The same list with nothing merged and nobody marked: a different
        // roster, so a different price; the ceiling is worked out from the one
        // actually sent, not the saved list.
        const plain = speakers.map(({ sameAs: _s, notParticipant: _n, ...s }) => s);
        check(
          'and it differs from the ceiling for the same list with nothing merged or marked',
          worstCaseToFinish('drafting', meta, 0, { transcript, speakers: plain }, at) !== offered,
        );
      } finally {
        spend.__setLedgerForTests(undefined);
        blockModelCalls();
      }
    }
    {
      // Confirmed before #19.
      const old =[S('Speaker 1', 'Chan Tai Man', { role: 'Chair' }), S('Speaker 2', 'Cheryl Lau', { confidence: 'medium' }), S('Speaker 3', null), S('Speaker 4', null), S('Speaker 5', 'Ann Ho')];
      const { prompt } = await draftPrompt(old);
      check('an old-format list: no NOT A PARTICIPANT anywhere in the prompt', !/NOT A PARTICIPANT/.test(prompt));
      // What runDrafting sent before #19: names applied by the old rule, the raw list as the roster.
      const nameFor = new Map(old.filter((s) => s.name).map((s) => [s.speakerId, s.name]));
      const before = minutesPrompt({ meta, transcript: transcript.map((s) => ({ ...s, speaker: nameFor.get(s.speaker) ?? s.speaker })), speakers: old });
      check('and the prompt is byte-identical to the one built from the list as it was', prompt === before, `${prompt.length} vs ${before.length}`);
      check('the roster is followed straight by the language section, as before', prompt.includes('so the secretary can fill in the name.\n\nLANGUAGE OF THE MINUTES'));
      const cleared = old.map((s) => ({ ...s, sameAs: null }));
      check('sameAs null on every entry changes nothing', (await draftPrompt(cleared)).prompt === before);
    }

    // --- backfill: attendance and review flags from the resolved roster.
    {
      const model = (extra) => ({ items: [], flaggedForReview: [], present: [], ...extra });
      const roster = [
        S('Speaker 1', 'Chan Tai Man'),
        S('Speaker 2', 'Video clip', { notParticipant: true, confidence: 'low', evidence: 'maybe' }),
        S('Speaker 3', null, { notParticipant: true }),
      ];
      const out = backfill(model({ present: ['Chan Tai Man', 'Video clip'], inAttendance: ['Video clip', 'Clerk'] }), meta, roster);
      check('backfill: a not-participant\'s name is taken out of present', out.present.join() === 'Chan Tai Man', out.present.join());
      check('and out of inAttendance', out.inAttendance.join() === 'Clerk', out.inAttendance.join());
      check('no "never identified" or "inferred" flag for a not-participant', out.flaggedForReview.length === 0, out.flaggedForReview.join(' | '));
      const onlyVideo = backfill(model({ present: ['Video clip'] }), meta, roster);
      check('present that held only the not-participant falls back to the named participants', onlyVideo.present.join() === 'Chan Tai Man', onlyVideo.present.join());
      const fallback = backfill(model({ present: [] }), meta, roster);
      check('the fallback present leaves not-participants out', fallback.present.join() === 'Chan Tai Man', fallback.present.join());
      const shared = backfill(
        model({ present: ['Pat Lee', 'Chan Tai Man'], inAttendance: ['Pat Lee'] }),
        meta,
        [S('Speaker 1', 'Chan Tai Man'), S('Speaker 2', 'Pat Lee'), S('Speaker 3', 'Pat Lee', { notParticipant: true })],
      );
      check('a name a participant also has is kept, in both lists', shared.present.join() === 'Pat Lee,Chan Tai Man' && shared.inAttendance.join() === 'Pat Lee', `${shared.present.join()} / ${shared.inAttendance.join()}`);
      const near = backfill(model({ present: ['Chan Tai Man', 'video clip', 'Video clip (shown)'] }), meta, roster);
      check('only an exact match is taken out', near.present.join() === 'Chan Tai Man,video clip,Video clip (shown)', near.present.join());
      const noAttendance = backfill(model({ present: ['Chan Tai Man'] }), meta, roster);
      check('inAttendance missing from the model\'s answer is still []', Array.isArray(noAttendance.inAttendance) && noAttendance.inAttendance.length === 0);
      const merged = backfill(model({ present: ['Chan Tai Man'] }), meta, resolveSpeakers([S('Speaker 1', 'Chan Tai Man'), S('Speaker 2', null, { sameAs: 'Speaker 1' })]));
      check('no flag for a merged label (the resolved roster no longer has it)', merged.flaggedForReview.length === 0, merged.flaggedForReview.join(' | '));
      const participants = backfill(model({ present: [] }), meta, [S('Speaker 1', 'Chan Tai Man', { confidence: 'medium' }), S('Speaker 2', null, { segmentCount: 4 })]);
      check(
        'participants are flagged as before: unnamed and less than high confidence',
        participants.flaggedForReview.some((f) => /^Speaker 2 was never identified \(4 contributions\)/.test(f)) && participants.flaggedForReview.some((f) => /"Chan Tai Man" was inferred with medium confidence/.test(f)),
        participants.flaggedForReview.join(' | '),
      );
    }
  }

  /* ------------------------------------------ pauses in the minutes (#27) --- */

  console.log('\n12. A real draft is told where the recording was paused');
  {
    // The server booted once more, without a bucket, and a meeting redrafted
    // through its route: the prompt is the one runDrafting builds from the
    // meta.json, transcript and names on disk, as the stubbed model gets it.
    const R = '2026-08-02-gapdraft';
    const dir = path.join(DATA, 'meetings', R);
    const statusOf = () => JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')).status;
    const real = { log: console.log, warn: console.warn, error: console.error };
    config.gcsBucket = undefined;
    config.port = await new Promise((resolve) => {
      const probe = net.createServer().listen(0, '127.0.0.1', () => {
        const { port } = probe.address();
        probe.close(() => resolve(port));
      });
    });
    const base = `http://127.0.0.1:${config.port}/api/meetings`;
    let calls = [];
    let response;
    let settledAs;
    console.log = console.warn = console.error = () => {};
    try {
      await import('../dist/index.js?boot=gaps');
      await fetch(base); // answered once the index is restored
      await new Promise((r) => setTimeout(r, 200)); // the stall scan is not awaited by the list

      fs.mkdirSync(dir, { recursive: true });
      const write = (name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
      write('meta.json', {
        id: R, title: 'Board', body: 'Board', location: '', date: '2026-08-02', status: 'complete',
        createdAt: '2026-08-02T01:00:00Z', expectedAttendees: [], apologies: [], agenda: [],
        durationSeconds: 900,
        pauses: [
          // A call took the microphone for four minutes, 12:40 in.
          { at: 760, reason: 'muted', pausedAt: '2026-08-02T02:05:10Z', resumedAt: '2026-08-02T02:09:05Z', resumeTo: 'recording' },
          // An entry from before reasons and wall times were stored.
          { at: 300 },
          // Stopped while paused: the end of the recording, not a gap in it.
          { at: 900, reason: 'manual', pausedAt: '2026-08-02T02:20:00Z', resumeTo: 'recording' },
        ],
      });
      write('transcript.json', [
        { start: 10, end: 14, speaker: 'Speaker 1', text: 'we open the meeting' },
        { start: 300, end: 305, speaker: 'Speaker 2', text: 'the budget is late' },
        { start: 700, end: 705, speaker: 'Speaker 1', text: 'we vote on it now' },
        { start: 800, end: 805, speaker: 'Speaker 2', text: 'carried' },
      ]);
      write('speakers.json', [
        { speakerId: 'Speaker 1', name: 'Chan Tai Man', role: 'Chair', confidence: 'high', evidence: null, evidenceTime: null, segmentCount: 2 },
        { speakerId: 'Speaker 2', name: 'Cheryl Lau', role: null, confidence: 'high', evidence: null, evidenceTime: null, segmentCount: 2 },
      ]);

      calls = stub([{ items: [], flaggedForReview: [], present: [] }]);
      response = await fetch(`${base}/${R}/minutes/regenerate`, { method: 'POST' });
      for (let i = 0; i < 150 && !(statusOf() === 'complete' && calls.some((c) => c.meetingId === R)); i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      settledAs = statusOf();
    } finally {
      Object.assign(console, real);
      blockModelCalls();
    }

    const drafts = calls.filter((c) => c.meetingId === R && c.label === 'draft-minutes');
    const prompt = drafts.map((c) => c.parts.map((p) => p.text ?? '').join('')).join('');
    const transcriptPart = [
      '[10.0s] Chan Tai Man: we open the meeting',
      'The recording was paused at 05:00 into the recording. Nothing said then was recorded.',
      '[300.0s] Cheryl Lau: the budget is late',
      '[700.0s] Chan Tai Man: we vote on it now',
      'The recording was paused at 12:40 into the recording for about 4 minutes (the microphone was taken, probably by a call). Nothing said then was recorded.',
      '[800.0s] Cheryl Lau: carried',
    ].join('\n');
    check(
      'the redraft ran once, through the route, to the end',
      response?.status === 200 && drafts.length === 1 && settledAs === 'complete',
      `${response?.status}, ${drafts.length} draft call(s), ${settledAs}`,
    );
    check(
      'the draft-minutes prompt has a line at each pause, where it happened, in plain words',
      prompt.endsWith(`\nTRANSCRIPT\n${transcriptPart}`),
      prompt.endsWith(`\nTRANSCRIPT\n${transcriptPart}`) ? '' : prompt.slice(prompt.lastIndexOf('TRANSCRIPT')),
    );
    check(
      'and none for the pause the meeting was stopped in',
      (prompt.match(/The recording was paused/g) ?? []).length === 2,
      `${(prompt.match(/The recording was paused/g) ?? []).length} line(s)`,
    );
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
