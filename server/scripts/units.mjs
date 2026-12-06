/**
 * Unit checks for the pure logic: WAV framing, the formal-minutes renderer and
 * transcript timing.
 * Runs against dist/, so `npm -w server run build` first.
 */
// config.js validates env at import time, so this must be set before the
// dynamic imports below. No Vertex calls are made by these tests.
process.env.GOOGLE_CLOUD_PROJECT = 'unit-test';

const { spawnSync } = await import('node:child_process');
const fs = await import('node:fs');
const os = await import('node:os');
const path = await import('node:path');
const { inflateRawSync } = await import('node:zlib');

const { pcmToWav, pcmDurationSeconds, secondsToByteOffset } = await import(
  '../dist/wav.js'
);
const { renderMarkdown } = await import('../dist/pipeline/minutes.js');
const { liveChunkBytes, config } = await import('../dist/config.js');
const { renderDocx } = await import('../dist/pipeline/docx.js');
const { resolveThinkingLevel } = await import('../dist/gemini.js');
const { alignSegments, alignTranscript, readSpeechActivity, speechSpans, tokenize } = await import(
  '../dist/align.js'
);
const { ThinkingLevel } = await import('@google/genai');

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

console.log('\n1. WAV framing');
{
  const pcm = Buffer.alloc(32_000); // 1 second at 16 kHz mono 16-bit
  const wav = pcmToWav(pcm);
  check('header is 44 bytes', wav.length - pcm.length === 44);
  check('RIFF magic', wav.toString('ascii', 0, 4) === 'RIFF');
  check('WAVE magic', wav.toString('ascii', 8, 12) === 'WAVE');
  check('riff size field', wav.readUInt32LE(4) === 36 + pcm.length);
  check('pcm format tag', wav.readUInt16LE(20) === 1);
  check('mono', wav.readUInt16LE(22) === 1);
  check('16 kHz', wav.readUInt32LE(24) === 16_000);
  check('byte rate', wav.readUInt32LE(28) === 32_000);
  check('block align', wav.readUInt16LE(32) === 2);
  check('16-bit', wav.readUInt16LE(34) === 16);
  check('data size field', wav.readUInt32LE(40) === pcm.length);
  check('duration maths', pcmDurationSeconds(pcm.length) === 1);
}

console.log('\n2. Segment offsets land on sample boundaries');
{
  for (const seconds of [0, 0.5, 1.333, 7.77, 480, 3600.9]) {
    const offset = secondsToByteOffset(seconds);
    if (offset % 2 !== 0) {
      check(`offset for ${seconds}s is even`, false, `${offset}`);
    }
  }
  check('all offsets even (no sample tearing)', true);
  check('8 minutes is 15,360,000 bytes', secondsToByteOffset(480) === 15_360_000);
}

console.log('\n3. Inline segments fit the request limit');
{
  const BYTES_PER_SEC = 32_000;
  const wav = config.segmentSeconds * BYTES_PER_SEC + 44;
  const base64 = Math.ceil(wav / 3) * 4;

  // The bug this guards: segmentSeconds was hardcoded at 8 minutes, which is a
  // 15.4 MB WAV -- larger than maxInlineAudioBytes in this same config, and
  // 19.5 MB once encoded. Every segmented meeting would have been rejected.
  check(
    'a full segment fits the inline cap',
    wav <= config.maxInlineAudioBytes,
    `${(wav / 1048576).toFixed(1)} MB vs ${(config.maxInlineAudioBytes / 1048576).toFixed(0)} MB cap`,
  );
  check(
    'base64 on the wire stays under 20 MB',
    base64 < 20 * 1024 * 1024,
    `${(base64 / 1048576).toFixed(1)} MB`,
  );
  check(
    'segments are still long enough to be useful',
    config.segmentSeconds >= 240,
    `${config.segmentSeconds}s = ${(config.segmentSeconds / 60).toFixed(1)} min`,
  );
  check(
    'overlap is smaller than the segment',
    config.segmentOverlapSeconds < config.segmentSeconds,
  );
}

console.log('\n3b. Live chunk ramp');
{
  const PER_SECOND = 32_000; // 16 kHz mono 16-bit
  check('20s chunks at the start', liveChunkBytes(0) === 20 * PER_SECOND);
  check('still 20s at 2:59', liveChunkBytes(179) === 20 * PER_SECOND);
  check('60s chunks from 3:00', liveChunkBytes(180) === 60 * PER_SECOND);
  check('still 60s two hours in', liveChunkBytes(7200) === 60 * PER_SECOND);

  // The live pass is most of the bill, so the saving the ramp buys is worth
  // asserting rather than assuming.
  const flat = Math.ceil(7200 / 20);
  const ramped = Math.ceil(180 / 20) + Math.ceil((7200 - 180) / 60);
  check(
    'a 2h meeting drops from 360 to 126 live calls',
    flat === 360 && ramped === 126,
    `${flat} -> ${ramped}`,
  );
  check(
    'scrollback still covers the whole meeting',
    ramped * 60 >= 7200 - 180,
    'no gap in coverage',
  );
}

console.log('\n3c. Downsampler keeps its phase');
{
  // Mirrors web/src/lib/recorder.ts. The bug: resampling each block from phase
  // zero discarded the remainder every time -- 2 samples per 4096 at 48 kHz,
  // a 0.024% timebase error that deletes over a second from a 90 minute
  // meeting and shifts every timestamp with it.
  function downsample(input, ratio) {
    const length = Math.floor(input.length / ratio);
    const out = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      const start = i * ratio;
      let sum = 0, n = 0;
      for (let j = Math.floor(start); j < Math.min(Math.ceil(start + ratio), input.length); j++) {
        sum += input[j] ?? 0; n++;
      }
      out[i] = n > 0 ? sum / n : 0;
    }
    return { out, consumed: Math.floor(length * ratio) };
  }

  const RATIO = 3; // 48 kHz -> 16 kHz, the iOS case
  const BLOCK = 4096;
  const BLOCKS = 200;

  let carry = new Float32Array(0);
  let produced = 0;
  for (let b = 0; b < BLOCKS; b++) {
    const merged = new Float32Array(carry.length + BLOCK);
    merged.set(carry, 0);
    merged.set(new Float32Array(BLOCK), carry.length);
    const { out, consumed } = downsample(merged, RATIO);
    carry = merged.slice(consumed);
    produced += out.length;
  }

  const fed = BLOCKS * BLOCK;
  const ideal = fed / RATIO;
  const driftPpm = Math.abs(produced - ideal) / ideal * 1e6;

  check(
    'no samples lost across block boundaries',
    driftPpm < 100,
    `${produced} of ${ideal} expected (${driftPpm.toFixed(0)} ppm drift)`,
  );
  check('leftover input is carried, never dropped', carry.length < RATIO, `${carry.length} samples held`);

  // What the old per-block implementation did, for contrast.
  const oldProduced = BLOCKS * Math.floor(BLOCK / RATIO);
  const oldDrift = Math.abs(oldProduced - ideal) / ideal;
  check(
    'the previous approach really did drift',
    oldDrift > 1e-4,
    `${(oldDrift * 100).toFixed(3)}% = ${(oldDrift * 5400).toFixed(2)}s lost over 90 min`,
  );
}

console.log('\n4. Formal minutes rendering');
let minutesFixture;
{
  const minutes = {
    bodyName: 'Board of Directors',
    title: 'Q3 Board Meeting',
    date: '2026-08-02',
    startTime: '14:00',
    endTime: '15:30',
    location: 'Boardroom, 28/F',
    chair: 'Raymond Pun',
    secretary: 'Cheryl Lau',
    present: ['Raymond Pun', 'Cheryl Lau'],
    inAttendance: ['Peter Wong'],
    apologies: ['Anna Chan'],
    items: [
      {
        number: '1',
        heading: 'Q3 Financial Review',
        headingZh: '第三季度財務審閱',
        discussion:
          'The Finance Director reported that revenue for the quarter was below forecast.',
        discussionZh: '財務總監報告，本季度收入低於預測。',
        resolutions: ['RESOLVED THAT the Q3 accounts be approved as presented.'],
        resolutionsZh: ['議決：批准第三季度帳目。'],
        motions: [
          {
            text: 'That the Q3 accounts be approved.',
            textZh: '批准第三季度帳目。',
            proposedBy: 'Raymond Pun',
            secondedBy: 'Cheryl Lau',
            outcome: 'carried',
            votesFor: 4,
            votesAgainst: 1,
            abstentions: 0,
            evidence: { time: 912, quote: '我 second 呢個 motion' },
            confidence: 'high',
          },
        ],
        actions: [
          {
            owner: 'Cheryl Lau',
            action: 'Circulate the revised forecast | with margins',
            actionZh: '向各成員傳閱經修訂的預測',
            dueDate: '31 August 2026',
            evidence: { time: 1040, quote: '我下星期 send 個 forecast 俾大家' },
            confidence: 'high',
          },
          {
            owner: 'Unassigned',
            action: 'Review the vendor contract',
            dueDate: null,
            evidence: null,
            confidence: 'low',
          },
        ],
        evidence: [{ time: 300, quote: '個 revenue 唔夠 forecast 咁多' }],
      },
    ],
    flaggedForReview: ['Speaker 3 was never identified.'],
    nextMeeting: '5 November 2026',
  };

  minutesFixture = minutes;
  const md = renderMarkdown(minutes);

  check('body name as h1', md.includes('# Board of Directors'));
  check('minutes heading', md.includes('## Minutes of the Q3 Board Meeting'));
  check('date formatted long-form', md.includes('2 August 2026'), grepLine(md, 'Date:'));
  check('time range', md.includes('14:00 – 15:30'));
  check('present list', md.includes('**Present:** Raymond Pun, Cheryl Lau'));
  check('in attendance', md.includes('**In attendance:** Peter Wong'));
  check('apologies', md.includes('**Apologies for absence:** Anna Chan'));
  check('numbered item', md.includes('### 1. Q3 Financial Review'));
  check('motion block', md.includes('> **Motion:** That the Q3 accounts be approved.'));
  check('proposer and seconder', md.includes('Proposed by Raymond Pun, seconded by Cheryl Lau'));
  check('vote counts', md.includes('(4 for, 1 against, 0 abstaining)'));
  check(
    'RESOLVED THAT not duplicated',
    md.includes('**RESOLVED THAT** the Q3 accounts be approved as presented.') &&
      !md.includes('RESOLVED THAT RESOLVED THAT'),
  );
  check('action table header', md.includes('| Action 行動 | Owner 負責人 | By when 期限 |'));
  check('bilingual heading', md.includes('### 1. Q3 Financial Review / 第三季度財務審閱'));
  check('bilingual discussion', md.includes('財務總監報告，本季度收入低於預測。'));
  check('bilingual motion', md.includes('> **動議：** 批准第三季度帳目。'));
  check('outcome in both languages', md.includes('Carried (4 for, 1 against, 0 abstaining) / 獲得通過（4票贊成、1票反對、0票棄權）'));
  check(
    '議決 label not duplicated',
    md.includes('**議決** 批准第三季度帳目。') && !md.includes('議決 議決'),
  );
  check('bilingual action cell', md.includes('Circulate the revised forecast \\| with margins<br>向各成員傳閱經修訂的預測'));
  check(
    'pipe in action text escaped',
    md.includes('Circulate the revised forecast \\| with margins'),
  );
  check('missing due date renders as dash', md.includes('| Unassigned | — |'));
  check('low confidence flagged inline', md.includes('**[TO VERIFY]**'));
  check('evidence quote kept in Cantonese', md.includes('我 second 呢個 motion'));
  check('evidence timestamp formatted', md.includes('[15:12]'), grepLine(md, '15:12'));
  check('source disclosure block', md.includes('Source — what was actually said'));
  check('next meeting', md.includes('5 November 2026'));
  check('review section present', md.includes('To verify before sign-off'));
  check('review item as checkbox', md.includes('- [ ] Speaker 3 was never identified.'));
  check('draft disclaimer', md.includes('Not a signed record until approved'));
}

console.log('\n5. Word export');
{
  const docx = await renderDocx(minutesFixture);
  // A .docx is a zip; "PK\x03\x04" is the local file header magic.
  check('produces a zip container', docx.subarray(0, 4).toString('latin1') === 'PK\u0003\u0004');
  check('is a plausible size', docx.length > 5_000, `${docx.length} bytes`);

  // Inflate the parts rather than grepping the raw bytes -- the interesting
  // content is compressed, so a substring search on the container proves
  // nothing about what Word will actually open.
  const parts = unzip(docx);
  check('has [Content_Types].xml', parts.has('[Content_Types].xml'));
  check('has word/document.xml', parts.has('word/document.xml'));
  check(
    'declares the wordprocessing content type',
    (parts.get('[Content_Types].xml') ?? '').includes('wordprocessingml.document.main'),
  );

  const doc = parts.get('word/document.xml') ?? '';
  check('body name in the document', doc.includes('BOARD OF DIRECTORS'));
  check('minutes title', doc.includes('Minutes of the Q3 Board Meeting'));
  check('item heading', doc.includes('Q3 Financial Review'));
  check('resolution kept as the operative clause', doc.includes('RESOLVED THAT'));
  check('motion outcome', doc.includes('Outcome: carried'));
  check('vote tally', doc.includes('4 for, 1 against, 0 abstaining'));
  check('action owner', doc.includes('Cheryl Lau'));
  check('unowned action flagged', doc.includes('[TO VERIFY]'));
  check('sign-off checklist', doc.includes('TO VERIFY BEFORE SIGN-OFF'));
  check(
    'Cantonese quote survives untranslated',
    doc.includes('我 second 呢個 motion'),
  );
  check('CJK font hint present for the quotes', doc.includes('PMingLiU'));
  check('timestamp on the quote', doc.includes('15:12'));
}

console.log('\n6. Renderer survives a sparse model response');
{
  const md = renderMarkdown({
    bodyName: 'Team',
    title: 'Weekly Sync',
    date: 'not-a-date',
    startTime: null,
    endTime: null,
    location: '',
    chair: null,
    secretary: null,
    present: [],
    inAttendance: [],
    apologies: [],
    items: [
      {
        number: '1',
        heading: 'Updates',
        discussion: '',
        resolutions: [],
        motions: [],
        actions: [],
        evidence: [],
      },
    ],
    flaggedForReview: [],
    nextMeeting: null,
  });
  check('no crash on empty fields', md.includes('### 1. Updates'));
  check('unparseable date passed through', md.includes('not-a-date'));
  check('missing location handled', md.includes('**Location:** Not recorded'));
  check('missing attendees handled', md.includes('**Present:** Not recorded'));
}

console.log('\n7. Thinking level resolved per model');
{
  const { MINIMAL, LOW, MEDIUM, HIGH } = ThinkingLevel;
  const acceptsMinimal = [
    'gemini-3.6-flash',
    'gemini-3.5-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3-flash-preview',
  ];
  const rejectsMinimal = ['gemini-3.8-flash', 'gemini-4-hydrogen', 'some-future-model'];

  for (const model of acceptsMinimal) {
    const got = resolveThinkingLevel(model, MINIMAL);
    check(`${model} keeps MINIMAL`, got === MINIMAL, got);
  }
  for (const model of rejectsMinimal) {
    const got = resolveThinkingLevel(model, MINIMAL);
    check(`${model} gets LOW instead of MINIMAL`, got === LOW, got);
  }
  for (const level of [LOW, MEDIUM, HIGH]) {
    const got = [...acceptsMinimal, ...rejectsMinimal].map((m) => resolveThinkingLevel(m, level));
    check(`${level} passes through on every model`, got.every((g) => g === level), got.join(','));
  }
}

console.log('\n8. Model per stage');
{
  // config reads env and .env once, at import, so each case needs a process of
  // its own. The env is built from nothing and the working directory is empty,
  // so neither a .env file nor exported MODEL_* variables on this machine can
  // reach it.
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'minutes-config-'));
  const script = `
    const { config } = await import(${JSON.stringify(new URL('../dist/config.js', import.meta.url).href)});
    process.stdout.write(JSON.stringify(config.models));
  `;
  const modelsWith = (env) => {
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd,
      env: { GOOGLE_CLOUD_PROJECT: 'unit-test', ...env },
      encoding: 'utf8',
    });
    if (run.status !== 0) throw new Error(`config child failed: ${run.stderr}`);
    return JSON.parse(run.stdout);
  };
  /** Key order is irrelevant, but a missing or extra stage is not. */
  const same = (a, b) =>
    JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

  const expected = {
    live: 'gemini-3.5-flash-lite',
    digest: 'gemini-3.5-flash-lite',
    transcribe: 'gemini-3.5-flash-lite',
    identify: 'gemini-3.8-flash',
    minutes: 'gemini-3.8-flash',
  };

  try {
    const defaults = modelsWith({});
    for (const [stage, model] of Object.entries(expected)) {
      check(`${stage} defaults to ${model}`, defaults[stage] === model, defaults[stage]);
    }
    check('no other stages', same(defaults, expected), Object.keys(defaults).join(','));

    for (const stage of Object.keys(expected)) {
      const name = `MODEL_${stage.toUpperCase()}`;
      const got = modelsWith({ [name]: 'override-model' });
      check(
        `${name} changes ${stage} and nothing else`,
        same(got, { ...expected, [stage]: 'override-model' }),
        JSON.stringify(got),
      );
    }

    // A blank line in .env, or an unset variable passed through by a deploy.
    const blank = modelsWith(
      Object.fromEntries(Object.keys(expected).map((s) => [`MODEL_${s.toUpperCase()}`, ''])),
    );
    check('empty MODEL_* variables fall back to the defaults', same(blank, expected), JSON.stringify(blank));
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

console.log('\n8b. UPLOAD_ABANDON_HOURS (#13)');
{
  // Read once, at import, as in section 8: a process of its own per case,
  // from an empty environment and folder.
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'minutes-config-'));
  const script = `
    const { config } = await import(${JSON.stringify(new URL('../dist/config.js', import.meta.url).href)});
    process.stdout.write(JSON.stringify(config.uploadAbandonHours));
  `;
  const hoursWith = (env) => {
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd,
      env: { GOOGLE_CLOUD_PROJECT: 'unit-test', ...env },
      encoding: 'utf8',
    });
    if (run.status !== 0) throw new Error(`config child failed: ${run.stderr}`);
    return JSON.parse(run.stdout);
  };
  try {
    check('unset gives 24', hoursWith({}) === 24, String(hoursWith({})));
    check('0 gives 0: the sweep is off', hoursWith({ UPLOAD_ABANDON_HOURS: '0' }) === 0, String(hoursWith({ UPLOAD_ABANDON_HOURS: '0' })));
    check('6 gives 6', hoursWith({ UPLOAD_ABANDON_HOURS: '6' }) === 6, String(hoursWith({ UPLOAD_ABANDON_HOURS: '6' })));
    const fallback = ['-3', 'abc', '', '  '].map((raw) => [raw, hoursWith({ UPLOAD_ABANDON_HOURS: raw })]);
    check(
      'negative, unreadable and blank give 24',
      fallback.every(([, got]) => got === 24),
      fallback.map(([raw, got]) => `${JSON.stringify(raw)} -> ${got}`).join(', '),
    );
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

console.log('\n9. Transcript timing fitted to the audio');
{
  // Speech-like bursts: a tone with a 4 Hz syllable envelope that dips to a
  // tenth of its level, over steady low noise. Deterministic, so a failure
  // reproduces.
  let seed = 7;
  const random = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const noise = () => (random() + random() + random() + random() - 2) * Math.sqrt(3);
  function synth(seconds, bursts, { noiseRms = 60 } = {}) {
    const pcm = Buffer.alloc(seconds * 32_000);
    for (let i = 0; i < pcm.length / 2; i++) {
      const t = i / 16_000;
      let v = noise() * noiseRms;
      const b = bursts.find((x) => t >= x.start && t < x.end);
      if (b) v += (b.level ?? 3000) * (0.55 + 0.45 * Math.sin(2 * Math.PI * 4 * (t - b.start))) * Math.sin(2 * Math.PI * 180 * t) * Math.SQRT2;
      pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v))), i * 2);
    }
    return pcm;
  }
  // Varied lengths, 0.3–1.5 s apart, speech starting 3.4 s in as in the issue,
  // off the 100 ms frame grid so that the frame rounding shows.
  const truth = [];
  for (let t = 3.43, i = 0; t < 110; i++) {
    const length = 0.8 + ((i * 37) % 60) / 10; // 0.8–6.7 s
    truth.push({ start: t, end: t + length, level: 1200 + ((i * 53) % 30) * 100 });
    t += length + 0.3 + ((i * 29) % 13) / 10; // 0.3–1.5 s gap
  }
  const seconds = Math.ceil(truth.at(-1).end + 2);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'minutes-align-'));
  const file = path.join(dir, 'audio.pcm');
  fs.writeFileSync(file, synth(seconds, truth));
  const seg = (start, end, i) => ({ start, end, speaker: 'Speaker 1', text: `sentence ${i}` });
  const worst = (segments, against = truth) =>
    Math.max(...segments.map((s, i) => Math.max(Math.abs(s.start - against[i].start), Math.abs(s.end - against[i].end))));

  try {
    const spans = await readSpeechActivity(file);
    check('one stretch of speech per burst', spans.length === truth.length, `${spans.length} spans for ${truth.length} bursts`);
    check(
      'speech found where it is, to the frame',
      spans.length === truth.length && worst(spans) <= 0.11,
      `worst ${worst(spans).toFixed(3)} s`,
    );

    const window = { start: 0, end: seconds };
    // The drift measured on a real recording: about 7% long, and early at the start.
    const drifted = truth.map((b, i) => seg(Math.max(0, b.start * 1.07 - 3), b.end * 1.07 - 3, i));
    const aligned = alignSegments(drifted, spans, window);
    check(
      'stretched 7% and shifted 3 s: every boundary back within 0.5 s',
      worst(aligned) <= 0.5,
      `${worst(drifted).toFixed(1)} s before, ${worst(aligned).toFixed(3)} s after`,
    );

    const accurate = truth.map((b, i) => seg(b.start, b.end, i));
    const kept = alignSegments(accurate, spans, window);
    check('an accurate transcript stays within 0.2 s', worst(kept) <= 0.2, `${worst(kept).toFixed(3)} s`);

    // 40% long is outside 0.8–1.25: no fit, so a start more than 1 s from
    // any speech onset keeps the model's time.
    const wild = truth.map((b, i) => seg(b.start * 1.4, b.end * 1.4, i));
    const unfitted = alignSegments(wild, spans, window);
    const farFromSpeech = (t) => spans.every((s) => Math.abs(s.start - t) > 1) && t < spans.at(-1).end;
    const untouched = wild.filter((s) => farFromSpeech(s.start));
    check(
      'scale out of range: no fit, far boundaries left alone',
      untouched.length > 0 &&
        untouched.every((s) => Math.abs(unfitted.find((u) => u.text === s.text).start - s.start) < 0.001),
      `${untouched.length} far starts`,
    );

    check('no speech: segments unchanged', JSON.stringify(alignSegments(drifted, [], window)) === JSON.stringify(drifted));
    check('no segments: nothing invented', alignSegments([], spans, window).length === 0);
    check('input not modified', drifted[0].start === Math.max(0, truth[0].start * 1.07 - 3));

    // One unbroken stretch of speech holding two segments (a speaker change
    // with no pause): both would snap to the same onset.
    const oneSpan = [{ start: 10, end: 20 }];
    const twoInOne = alignSegments(
      [seg(10.2, 14, 0), seg(14.5, 19.8, 1)],
      oneSpan,
      { start: 9, end: 21 },
    );
    check(
      'starts stay in order and each end after its start',
      twoInOne[0].start === 10 &&
        twoInOne[1].start > twoInOne[0].start &&
        twoInOne.every((s) => s.end > s.start),
      JSON.stringify(twoInOne.map((s) => [s.start, s.end])),
    );

    const windowSpans = await readSpeechActivity(file, 40, 70);
    check(
      'a window of the file is read in recording time',
      windowSpans.length > 0 && windowSpans[0].start >= 40 && windowSpans.at(-1).end <= 70,
      `${windowSpans[0]?.start}–${windowSpans.at(-1)?.end}`,
    );

    // The model often gives one sentence's end as the next one's start. The
    // pause between belongs to neither, so the clip of the first stops where
    // its speech does.
    const touching = alignSegments([seg(10.1, 13.2, 0), seg(13.2, 15, 1)], [{ start: 10, end: 12 }, { start: 13, end: 15 }], { start: 0, end: 20 });
    check(
      'an end that runs into the next start stops at the speech before it',
      touching[0].end === 12 && touching[1].start === 13,
      JSON.stringify(touching.map((s) => [s.start, s.end])),
    );

    check(
      'words for matching: characters, Latin words, no punctuation or case',
      JSON.stringify(tokenize('我係 Raymond，OK！3月20號')) === JSON.stringify(['我', '係', 'raymond', 'ok', '3', '月', '20', '號']),
      JSON.stringify(tokenize('我係 Raymond，OK！3月20號')),
    );

    // Live text. Each burst is a sentence of Chinese characters said at an even
    // pace; the live text has them in 20 s chunks at exact times, with every
    // 9th character misheard and every 13th dropped, as live text does. The
    // transcript's times drift the way the real one did -- not steadily: a
    // little early, then increasingly late -- and the transcript mishears too.
    const character = () => String.fromCodePoint(0x4e00 + Math.floor(random() * 3000));
    const said = truth.map((b) => Array.from({ length: Math.max(2, Math.round((b.end - b.start) * 5)) }, character));
    const every20 = Array.from({ length: Math.ceil(seconds / 20) + 1 }, (_, c) => Math.min(seconds, c * 20));
    const liveFor = ({ skip = -1, missed = -1, edges = every20 } = {}) => {
      const lines = [];
      for (let c = 0; c + 1 < edges.length; c++) {
        const start = edges[c];
        const end = edges[c + 1];
        if (c === skip) continue;
        let n = 0;
        const words = [];
        said.forEach((words_, i) =>
          words_.forEach((w, k) => {
            const t = truth[i].start + ((truth[i].end - truth[i].start) * (k + 0.5)) / words_.length;
            if (t < start || t >= end || i === missed) return;
            n++;
            if (n % 13 === 0) return;
            words.push(n % 9 === 0 ? character() : w);
          }),
        );
        lines.push({ start, end, text: words.join('') });
      }
      return lines;
    };
    const bend = [[0, -3.4], [3.4, 0], [60, 56], [100, 114], [seconds, seconds + 18]];
    const drift = (t) => {
      let k = 1;
      while (k < bend.length - 1 && bend[k][0] < t) k++;
      const [a, fa] = bend[k - 1];
      const [b, fb] = bend[k];
      return fa + ((t - a) * (fb - fa)) / (b - a);
    };
    const heard = said.map((words) => words.map((w, k) => (k % 17 === 5 ? character() : w)).join(''));
    const bent = truth.map((b, i) => ({ start: Math.max(0, drift(b.start)), end: drift(b.end), speaker: 'Speaker 1', text: heard[i] }));
    const startError = (segments) => Math.max(...segments.map((s, i) => Math.abs(s.start - truth[i].start)));
    const tidy = (segments) =>
      segments.every((s, i) => s.end > s.start && (i === 0 || (s.start > segments[i - 1].start && segments[i - 1].end <= s.start)));

    const byLive = alignTranscript(bent, spans, liveFor(), window);
    check(
      'drift that is not a steady stretch: every start back within 0.5 s by the live text',
      byLive.method === 'live' && startError(byLive.segments) <= 0.5,
      `${byLive.method}, ${startError(bent).toFixed(1)} s before, ${startError(byLive.segments).toFixed(2)} s after`,
    );
    check('in order, no overlaps, each end after its start', tidy(byLive.segments));

    const gap = alignTranscript(bent, spans, liveFor({ skip: 2 }), window);
    check(
      'a live chunk missing: its sentences placed between their neighbours, within 2 s',
      gap.method === 'live' && startError(gap.segments) <= 2 && tidy(gap.segments),
      `${startError(gap.segments).toFixed(2)} s`,
    );

    // Live text missed the first sentence of a chunk entirely, so the chunk's
    // first live word is mid-chunk, not at its start. The chunk starts in the
    // pause before that sentence.
    const missed = truth.findIndex((b) => b.start >= 45);
    const edge = truth[missed].start - 0.15;
    const late = alignTranscript(bent, spans, liveFor({ missed, edges: [0, 20, 40, edge, edge + 20, edge + 40, seconds] }), window);
    const after = late.segments[missed + 1];
    check(
      'a chunk whose first sentence the live text missed: the next sentence is not pulled back to its start',
      // Pinned to the chunk's start it would be 2.5 s early; placed between
      // pins, it is out by what the drift does between them.
      Math.abs(after.start - truth[missed + 1].start) <= 1.5 && tidy(late.segments),
      `chunk from ${edge.toFixed(2)} s, next sentence ${after.start} s for ${truth[missed + 1].start.toFixed(2)} s`,
    );
    check(
      'and the missed sentence is placed between its neighbours, within 2.5 s',
      startError(late.segments) <= 2.5,
      `${startError(late.segments).toFixed(2)} s`,
    );

    // Beside a missing chunk, the last live word before it can align to the
    // same character said again inside it at the same cost. A single matched
    // character is no pin; without that rule the middle sentence was squeezed
    // into the first chunk.
    const repeat = alignTranscript(
      [
        { start: 0.5, end: 9.5, speaker: 'Speaker 1', text: '甲乙丙丁戊' },
        { start: 10.5, end: 19.5, speaker: 'Speaker 1', text: '己戊己己己' },
        { start: 20.5, end: 29.5, speaker: 'Speaker 1', text: '庚辛壬癸子' },
      ],
      [{ start: 0.5, end: 9.5 }, { start: 10.5, end: 19.5 }, { start: 20.5, end: 29.5 }],
      [{ start: 0, end: 10, text: '甲乙丙丁戊' }, { start: 20, end: 30, text: '庚辛壬癸子' }],
      { start: 0, end: 30 },
    );
    check(
      'a character repeated beside a missing chunk does not pin it',
      repeat.method === 'live' && repeat.segments[1].start === 10.5 && repeat.segments[0].end === 9.5,
      JSON.stringify(repeat.segments.map((s) => [s.start, s.end])),
    );

    const byFit = alignTranscript(bent, spans, [], window);
    check(
      'no live text: the linear fit, still in order without overlaps',
      byFit.method === 'fit' && tidy(byFit.segments),
      `${byFit.method}, ${startError(byFit.segments).toFixed(1)} s`,
    );
    const unrelated = alignTranscript(bent, spans, [{ start: 0, end: 20, text: 'nothing in common here at all' }], window);
    check('live text that matches nothing: the linear fit', unrelated.method === 'fit', unrelated.method);
    check(
      'no live text and no speech: unchanged',
      alignTranscript(bent, [], [], window).method === 'unchanged',
    );

    // Levels alone: no recording level to speak of is silence, not speech.
    check('a silent recording has no speech', speechSpans(new Float64Array(600)).length === 0);
    const levels = new Float64Array(100).fill(50);
    levels.fill(3000, 20, 40); // 2 s of speech
    levels[30] = 50; // a 100 ms gap between words: joined
    levels[60] = 3000; // a 100 ms click: dropped
    const found = speechSpans(levels, 5);
    check(
      'gaps between words joined, clicks dropped, offset applied',
      found.length === 1 && found[0].start === 7 && found[0].end === 9,
      JSON.stringify(found),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

console.log('\n10. Gaps where the recording was paused (#27)');
{
  const {
    gapPromptLine,
    gapRow,
    gapsIn,
    hasPause,
    linesWithGaps,
    MAX_MERGED_IDS,
    MAX_PAUSES,
    pauseId,
    pauseReason,
    PROMPT_GAP_LINES,
    reportedPause,
    withPause,
  } = await import('../dist/pauses.js');
  const { minutesPrompt } = await import('../dist/prompts.js');

  check(
    'pause reasons: each listed one kept, anything else manual',
    ['manual', 'ended', 'muted', 'suspended', 'interrupted', 'stalled'].every((r) => pauseReason(r) === r) &&
      [undefined, null, '', 'hidden', 'MUTED', 3, {}, ['muted']].every((v) => pauseReason(v) === 'manual'),
  );

  const muted = { at: 760, reason: 'muted', pausedAt: '2026-12-06T02:05:10Z', resumedAt: '2026-12-06T02:09:05Z', resumeTo: 'recording' };
  check(
    'a pause with both wall times: how long, and the cause, with no clock times (R2)',
    gapRow(muted) === 'Not recorded for about 4 min — the microphone was taken, probably by a call',
    gapRow(muted),
  );
  // The same row in every time zone: no wall clock is read.
  {
    const zones = ['UTC', 'Asia/Hong_Kong', 'America/Los_Angeles', 'Pacific/Chatham'];
    const script = `import('${new URL('../dist/pauses.js', import.meta.url).href}').then((m) => process.stdout.write(m.gapRow(${JSON.stringify(muted)})))`;
    const rows = zones.map((TZ) => spawnSync(process.execPath, ['-e', script], { env: { ...process.env, TZ }, encoding: 'utf8' }).stdout);
    check('the row is the same in every time zone', rows.every((r) => r === gapRow(muted)), JSON.stringify(rows));
  }
  check(
    'minutes are rounded: 1 min 29 s is 1, 1 min 30 s is 2, 90 min is 90',
    gapRow({ ...muted, resumedAt: '2026-12-06T02:06:39Z' }) === 'Not recorded for about 1 min — the microphone was taken, probably by a call' &&
      gapRow({ ...muted, resumedAt: '2026-12-06T02:06:40Z' }) === 'Not recorded for about 2 min — the microphone was taken, probably by a call' &&
      gapRow({ ...muted, reason: 'manual', resumedAt: '2026-12-06T03:35:10Z' }) === 'Not recorded for about 90 min — paused',
    [gapRow({ ...muted, resumedAt: '2026-12-06T02:06:39Z' }), gapRow({ ...muted, resumedAt: '2026-12-06T02:06:40Z' }), gapRow({ ...muted, reason: 'manual', resumedAt: '2026-12-06T03:35:10Z' })].join(' | '),
  );
  const causes = { manual: 'paused', ended: 'the microphone stopped', stalled: 'no sound reached the app', suspended: 'the microphone was taken, probably by a call', interrupted: 'the microphone was taken, probably by a call' };
  check(
    'each cause in words',
    Object.entries(causes).every(([reason, words]) => gapRow({ ...muted, reason }).endsWith(`— ${words}`)),
  );
  check('an old entry (no reason) reads as paused', gapRow({ ...muted, reason: undefined }).endsWith('— paused'));
  check(
    'a pause of seconds, or of none, is about 1 min, not 0',
    gapRow({ ...muted, resumedAt: '2026-12-06T02:05:30Z' }) === 'Not recorded for about 1 min — the microphone was taken, probably by a call' &&
      gapRow({ ...muted, resumedAt: muted.pausedAt }) === 'Not recorded for about 1 min — the microphone was taken, probably by a call',
    gapRow({ ...muted, resumedAt: '2026-12-06T02:05:30Z' }),
  );
  check(
    'without a valid span: "Recording paused here"',
    gapRow({ at: 5 }) === 'Recording paused here' &&
      gapRow({ ...muted, resumedAt: undefined }) === 'Recording paused here' &&
      gapRow({ ...muted, pausedAt: undefined }) === 'Recording paused here' &&
      gapRow({ ...muted, resumedAt: 'not a date' }) === 'Recording paused here' &&
      gapRow({ ...muted, pausedAt: 'not a date' }) === 'Recording paused here' &&
      // A resume stamped before its pause (two instances' clocks apart).
      gapRow({ ...muted, resumedAt: '2026-12-06T02:05:09Z' }) === 'Recording paused here',
  );

  check(
    'the minutes line',
    gapPromptLine(muted) ===
      'The recording was paused at 12:40 into the recording for about 4 minutes (the microphone was taken, probably by a call). Nothing said then was recorded.',
    gapPromptLine(muted),
  );
  check(
    'the minutes line for an old manual pause',
    gapPromptLine({ at: 65 }) === 'The recording was paused at 01:05 into the recording. Nothing said then was recorded.',
    gapPromptLine({ at: 65 }),
  );

  const old = { at: 300 };
  const ended = { at: 900, reason: 'manual', pausedAt: '2026-12-06T02:20:00Z', resumeTo: 'recording' };
  check(
    'gaps in recording order; a meeting stopped while paused has no gap at its end',
    JSON.stringify(gapsIn({ pauses: [muted, old, ended], durationSeconds: 900 }).map((p) => p.at)) === '[300,760]',
    JSON.stringify(gapsIn({ pauses: [muted, old, ended], durationSeconds: 900 }).map((p) => p.at)),
  );
  check('a meta.json with no pauses at all has none', gapsIn({}).length === 0);
  // R1: the pause the meeting ended in, with a few hundred ms of audio after
  // its position (the recorder's last frames, flushed after it).
  check(
    'the pause the meeting ended in is no gap, even with audio recorded after its position (R1)',
    JSON.stringify(gapsIn({ pauses: [muted, old, ended], durationSeconds: 900.4 }).map((p) => p.at)) === '[300,760]',
    JSON.stringify(gapsIn({ pauses: [muted, old, ended], durationSeconds: 900.4 }).map((p) => p.at)),
  );
  check(
    'and so without a durationSeconds at all',
    JSON.stringify(gapsIn({ pauses: [muted, ended] }).map((p) => p.at)) === '[760]',
    JSON.stringify(gapsIn({ pauses: [muted, ended] }).map((p) => p.at)),
  );
  check(
    'an old { at } pause last: a gap when the recording went on after it, none when it ends there',
    JSON.stringify(gapsIn({ pauses: [old], durationSeconds: 300.4 }).map((p) => p.at)) === '[300]' &&
      JSON.stringify(gapsIn({ pauses: [{ at: 900 }], durationSeconds: 900 }).map((p) => p.at)) === '[]' &&
      JSON.stringify(gapsIn({ pauses: [{ at: 900 }] }).map((p) => p.at)) === '[900]',
    JSON.stringify(gapsIn({ pauses: [old], durationSeconds: 300.4 }).map((p) => p.at)),
  );
  check(
    'a resumed last pause is always a gap',
    JSON.stringify(gapsIn({ pauses: [muted], durationSeconds: 760 }).map((p) => p.at)) === '[760]',
  );

  const seg = (start, text) => ({ start, end: start + 5, speaker: 'Speaker 1', text });
  const transcript = [seg(10, 'a'), seg(300, 'b'), seg(700, 'c'), seg(800, 'd')];
  const lines = linesWithGaps(transcript, gapsIn({ pauses: [muted, old] }), (s) => s.text, (p) => `GAP ${p.at}`);
  check(
    'a gap goes after what was said before it, before what was said at or after it',
    lines.join(',') === 'a,GAP 300,b,c,GAP 760,d',
    lines.join(','),
  );

  const meta = { id: 'x', title: 'T', body: 'B', location: '', date: '2026-12-06', expectedAttendees: [], apologies: [], agenda: [], status: 'drafting', createdAt: '' };
  const plain = minutesPrompt({ meta: { ...meta, pauses: [] }, transcript, speakers: [] });
  check(
    'with no pauses the minutes prompt has the transcript as before',
    plain.includes(transcript.map((s) => `[${s.start.toFixed(1)}s] ${s.speaker}: ${s.text}`).join('\n')) &&
      !plain.includes('The recording was paused') &&
      minutesPrompt({ meta, transcript, speakers: [] }) === plain,
  );
  const withGap = minutesPrompt({ meta: { ...meta, pauses: [muted] }, transcript, speakers: [] });
  check(
    'with a pause, its line is in the transcript where it happened, and nothing else changed',
    withGap === plain.replace('[700.0s] Speaker 1: c\n', `[700.0s] Speaker 1: c\n${gapPromptLine(muted)}\n`),
    grepLine(withGap, 'The recording was paused'),
  );

  // R4: at most PROMPT_GAP_LINES gap lines, then one line counting the rest,
  // where the first of the rest was.
  {
    const many = (n) =>
      Array.from({ length: n }, (_, i) => ({ at: 10 * (i + 1), reason: 'manual', pausedAt: '2026-12-06T02:00:00Z', resumedAt: '2026-12-06T02:01:00Z', resumeTo: 'recording' }));
    const long = Array.from({ length: 80 }, (_, i) => seg(10 * i + 5, `s${i}`));
    const promptFor = (n) => minutesPrompt({ meta: { ...meta, pauses: many(n) }, transcript: long, speakers: [] });
    const count = (text) => (text.match(/The recording was paused/g) ?? []).length;
    const at50 = promptFor(50);
    const at51 = promptFor(51);
    const at70 = promptFor(70);
    check(
      `the minutes prompt has at most ${PROMPT_GAP_LINES} gap lines, then "…and <K> further pauses." (R4)`,
      PROMPT_GAP_LINES === 50 &&
        count(at50) === 50 && !at50.includes('further pause') &&
        count(at70) === 50 && at70.includes('\n…and 20 further pauses.\n') &&
        count(at51) === 50 && at51.includes('\n…and 1 further pause.\n'),
      `50: ${count(at50)}; 51: ${count(at51)} + ${grepLine(at51, 'further')}; 70: ${count(at70)} + ${grepLine(at70, 'further')}`,
    );
    const lines70 = at70.split('\n');
    const further = lines70.indexOf('…and 20 further pauses.');
    check(
      'the count goes where the first uncounted pause was, after the last gap line',
      further > 0 &&
        lines70[further - 1] === '[505.0s] Speaker 1: s50' &&
        lines70[further + 1] === '[515.0s] Speaker 1: s51' &&
        /paused at 08:20 into/.test(lines70.slice(0, further).filter((l) => l.startsWith('The recording')).at(-1)),
      lines70.slice(further - 2, further + 2).join(' / '),
    );
  }

  // R4: pauses merge when no audio was recorded between them, and are capped.
  {
    const p1 = { at: 10, reason: 'muted', pausedAt: '2026-12-06T02:00:00.000Z', resumeTo: 'recording' };
    const resumed1 = { ...p1, resumedAt: '2026-12-06T02:01:00.000Z' };
    const p2 = { at: 10, reason: 'stalled', pausedAt: '2026-12-06T02:02:00.000Z', resumeTo: 'roll_call' };
    const merged = withPause([{ at: 2 }, resumed1], p2);
    check(
      'a pause at the same position as the last reuses it: new reason and phase, first pausedAt kept, resumedAt cleared (R4)',
      JSON.stringify(merged) ===
        JSON.stringify([{ at: 2 }, { at: 10, reason: 'stalled', pausedAt: '2026-12-06T02:00:00.000Z', resumeTo: 'roll_call' }]) &&
        !('resumedAt' in merged[1]),
      JSON.stringify(merged),
    );
    const appended = withPause([resumed1], { ...p2, at: 11 });
    check('a pause after more audio is a new entry', appended.length === 2 && appended[1].at === 11 && appended[0] === resumed1, JSON.stringify(appended));
    check(
      'the first pause of a meeting is appended',
      JSON.stringify(withPause(undefined, p1)) === JSON.stringify([p1]) && JSON.stringify(withPause([], p1)) === JSON.stringify([p1]),
    );
    const reported = { at: 10, reason: 'ended', pausedAt: '2026-12-06T02:03:00.000Z', resumedAt: '2026-12-06T02:04:00.000Z', resumeTo: 'recording' };
    const mergedReported = withPause([resumed1], reported);
    check(
      'a pause reported with the resume, at the same position, gives the last entry its resumedAt',
      JSON.stringify(mergedReported) ===
        JSON.stringify([{ at: 10, reason: 'ended', pausedAt: '2026-12-06T02:00:00.000Z', resumeTo: 'recording', resumedAt: '2026-12-06T02:04:00.000Z' }]),
      JSON.stringify(mergedReported),
    );
    check(
      'an old { at } entry merged takes the new pausedAt, having none',
      JSON.stringify(withPause([{ at: 10 }], p2)) === JSON.stringify([{ at: 10, reason: 'stalled', pausedAt: p2.pausedAt, resumeTo: 'roll_call' }]),
      JSON.stringify(withPause([{ at: 10 }], p2)),
    );

    let list = [];
    for (let i = 0; i < MAX_PAUSES + 50; i++) {
      list = withPause(list, { at: i, reason: 'manual', pausedAt: `2026-12-06T02:00:${String(i % 60).padStart(2, '0')}.000Z`, resumeTo: 'recording' });
      list[list.length - 1] = { ...list.at(-1), resumedAt: '2026-12-06T03:00:00.000Z' };
    }
    const folded = withPause(list, { at: 9_999, reason: 'muted', pausedAt: '2026-12-06T04:00:00.000Z', resumeTo: 'roll_call' });
    check(
      `at most ${MAX_PAUSES} entries: past it a pause folds into the last, never refused (R4)`,
      MAX_PAUSES === 200 &&
        list.length === MAX_PAUSES &&
        folded.length === MAX_PAUSES &&
        folded.at(-1).at === MAX_PAUSES - 1 &&
        folded.at(-1).reason === 'muted' &&
        folded.at(-1).resumeTo === 'roll_call' &&
        !('resumedAt' in folded.at(-1)) &&
        JSON.stringify(folded.slice(0, -1)) === JSON.stringify(list.slice(0, -1)),
      `${list.length} then ${folded.length}; last ${JSON.stringify(folded.at(-1))}`,
    );
    const oversized = Array.from({ length: MAX_PAUSES + 5 }, (_, i) => ({ at: i }));
    check(
      'a record already over the cap (from before it) does not grow, and loses no entry',
      withPause(oversized, { at: 9_999, reason: 'manual', resumeTo: 'recording' }).length === MAX_PAUSES + 5,
    );

    // R8: a fold at a different position spans recorded audio, so its wall
    // times are dropped; a fold at the same position is R4's merge, unchanged.
    const full = Array.from({ length: MAX_PAUSES }, (_, i) => ({
      at: i,
      reason: 'manual',
      pausedAt: '2026-12-06T02:00:00.000Z',
      resumedAt: '2026-12-06T02:01:00.000Z',
      resumeTo: 'recording',
      ...(i === MAX_PAUSES - 1 ? { id: 'lastentry1' } : {}),
    }));
    const lastAt = MAX_PAUSES - 1;
    const foldPause = withPause(full, { at: 500, reason: 'muted', pausedAt: '2026-12-06T05:00:00.000Z', resumeTo: 'roll_call', id: 'newpause01' });
    const fp = foldPause.at(-1);
    check(
      'past the cap, a pause at a different position folds in with no wall times: "Recording paused here" (R8)',
      foldPause.length === MAX_PAUSES &&
        JSON.stringify(fp) === JSON.stringify({ at: lastAt, reason: 'muted', resumeTo: 'roll_call', id: 'lastentry1', ids: ['newpause01'] }) &&
        gapRow(fp) === 'Recording paused here',
      JSON.stringify(fp),
    );
    const foldReported = withPause(full, {
      at: 500, reason: 'stalled', pausedAt: '2026-12-06T05:00:00.000Z', resumedAt: '2026-12-06T05:30:00.000Z', resumeTo: 'recording',
    }).at(-1);
    check(
      'past the cap, a reported pause (already resumed) folds in with no wall times either (R8)',
      !('pausedAt' in foldReported) && !('resumedAt' in foldReported) && foldReported.at === lastAt && foldReported.reason === 'stalled' &&
        gapRow(foldReported) === 'Recording paused here' &&
        !/minute/.test(gapPromptLine(foldReported)),
      `${JSON.stringify(foldReported)} / ${gapPromptLine(foldReported)}`,
    );
    const stamped = { ...fp, resumedAt: '2026-12-06T05:45:00.000Z' };
    check(
      'and once resumed it still reads "Recording paused here", and stays a gap in the transcript (R8)',
      gapRow(stamped) === 'Recording paused here' &&
        gapsIn({ pauses: [...foldPause.slice(0, -1), stamped], durationSeconds: 600 }).at(-1).at === lastAt &&
        gapsIn({ pauses: foldPause, durationSeconds: 600 }).at(-1).at === lastAt,
    );
    const sameAtAtCap = withPause(full, { at: lastAt, reason: 'ended', pausedAt: '2026-12-06T05:00:00.000Z', resumedAt: '2026-12-06T05:10:00.000Z', resumeTo: 'recording' }).at(-1);
    check(
      'at the cap, a pause at the same position is still R4\'s merge: first pausedAt kept, new resumedAt (R8)',
      sameAtAtCap.pausedAt === '2026-12-06T02:00:00.000Z' && sameAtAtCap.resumedAt === '2026-12-06T05:10:00.000Z' && sameAtAtCap.reason === 'ended',
      JSON.stringify(sameAtAtCap),
    );
    const belowCap = withPause(full.slice(0, 3), { at: 2, reason: 'ended', pausedAt: '2026-12-06T05:00:00.000Z', resumedAt: '2026-12-06T05:10:00.000Z', resumeTo: 'recording' }).at(-1);
    check(
      'below the cap, a same-position merge keeps its wall times as before (R8)',
      belowCap.pausedAt === '2026-12-06T02:00:00.000Z' && belowCap.resumedAt === '2026-12-06T05:10:00.000Z',
      JSON.stringify(belowCap),
    );
  }

  // R3: the pause sent with a resume, checked and clamped.
  {
    const created = '2026-12-06T01:00:00.000Z';
    const now = new Date('2026-12-06T02:00:00.000Z');
    const read = (value) => reportedPause(value, { createdAt: created, pauses: [] }, now);
    check(
      'a valid reported pause is kept, its time rewritten as the server\'s ISO string (R3)',
      JSON.stringify(read({ reason: 'muted', pausedAt: '2026-12-06T09:30:00+08:00' })) ===
        JSON.stringify({ reason: 'muted', pausedAt: '2026-12-06T01:30:00.000Z' }),
      JSON.stringify(read({ reason: 'muted', pausedAt: '2026-12-06T09:30:00+08:00' })),
    );
    check(
      'an invalid or missing reason is manual',
      ['hidden', 'MUTED', 3, null, undefined, {}, ['muted']].every((reason) => read({ reason, pausedAt: '2026-12-06T01:30:00Z' }).reason === 'manual') &&
        read({ pausedAt: '2026-12-06T01:30:00Z' }).reason === 'manual',
    );
    check(
      'a time after now is now',
      read({ reason: 'muted', pausedAt: '2099-01-01T00:00:00Z' }).pausedAt === now.toISOString(),
      read({ reason: 'muted', pausedAt: '2099-01-01T00:00:00Z' }).pausedAt,
    );
    check(
      'a time before the meeting was created is its creation',
      read({ reason: 'muted', pausedAt: '2020-01-01T00:00:00Z' }).pausedAt === created,
      read({ reason: 'muted', pausedAt: '2020-01-01T00:00:00Z' }).pausedAt,
    );
    check(
      'an unreadable or missing time, or one that is not a string, is now',
      ['not a date', '', 1_765_000_000_000, null, undefined, {}].every((pausedAt) => read({ reason: 'muted', pausedAt }).pausedAt === now.toISOString()) &&
        read({ reason: 'muted' }).pausedAt === now.toISOString(),
    );
    check(
      'nothing else from the request is kept',
      Object.keys(read({ reason: 'muted', pausedAt: '2026-12-06T01:30:00Z', at: 5, resumedAt: 'x', label: '<b>' })).sort().join() === 'pausedAt,reason',
    );
    check(
      'no pause object: nothing to record',
      [undefined, null, 'muted', 3, true, ['muted']].every((value) => read(value) === null),
    );
  }

  // R7: the lower bound is the later of the meeting's creation and the last
  // entry's resume (or, with no usable resume, the time it paused at); with
  // no bound usable, the reported pause has no pausedAt.
  {
    const now = new Date('2026-12-06T02:00:00.000Z');
    const created = '2026-12-06T01:00:00.000Z';
    const lastResumed = '2026-12-06T01:40:00.000Z';
    const resumedEntry = { at: 10, reason: 'muted', pausedAt: '2026-12-06T01:35:00.000Z', resumedAt: lastResumed, resumeTo: 'recording' };
    const at = (pausedAt, meta) => reportedPause({ reason: 'muted', pausedAt }, meta, now)?.pausedAt;
    check(
      'a time before the last pause\'s resume is that resume, though the meeting was created earlier (R7)',
      at('2026-12-06T01:20:00Z', { createdAt: created, pauses: [{ at: 2 }, resumedEntry] }) === lastResumed,
      at('2026-12-06T01:20:00Z', { createdAt: created, pauses: [{ at: 2 }, resumedEntry] }),
    );
    check(
      'a time between the last resume and now is kept (R7)',
      at('2026-12-06T01:50:00Z', { createdAt: created, pauses: [resumedEntry] }) === '2026-12-06T01:50:00.000Z',
    );
    check(
      'only the last entry\'s times count, not an earlier one\'s (R7)',
      at('2026-12-06T01:20:00Z', { createdAt: created, pauses: [resumedEntry, { at: 20 }] }) === '2026-12-06T01:20:00.000Z',
      at('2026-12-06T01:20:00Z', { createdAt: created, pauses: [resumedEntry, { at: 20 }] }),
    );
    check(
      'a creation later than the last resume is the bound: the later of the two wins (R7)',
      at('2026-12-06T01:20:00Z', { createdAt: '2026-12-06T01:45:00.000Z', pauses: [resumedEntry] }) === '2026-12-06T01:45:00.000Z',
    );
    const unusable = [undefined, '', 'garbage', '2099-01-01T00:00:00.000Z', 1_765_000_000_000];
    const lastPaused = resumedEntry.pausedAt;
    check(
      'a last resume that is missing, unreadable or after now is not used: the time that entry paused at is the bound (R7)',
      unusable.every(
        (resumedAt) => at('2020-01-01T00:00:00Z', { createdAt: created, pauses: [{ ...resumedEntry, resumedAt }] }) === lastPaused,
      ),
      unusable.map((resumedAt) => at('2020-01-01T00:00:00Z', { createdAt: created, pauses: [{ ...resumedEntry, resumedAt }] })).join(' '),
    );
    check(
      'that entry\'s pause time is still only a lower bound: a later phone time is kept, and a creation later than it wins (R7)',
      at('2026-12-06T01:50:00Z', { createdAt: created, pauses: [{ ...resumedEntry, resumedAt: undefined }] }) === '2026-12-06T01:50:00.000Z' &&
        at('2020-01-01T00:00:00Z', { createdAt: '2026-12-06T01:38:00.000Z', pauses: [{ ...resumedEntry, resumedAt: 'garbage' }] }) ===
          '2026-12-06T01:38:00.000Z',
    );
    check(
      'a last entry with neither time usable leaves creation as the bound (R7)',
      unusable.every(
        (t) => at('2020-01-01T00:00:00Z', { createdAt: created, pauses: [{ ...resumedEntry, resumedAt: t, pausedAt: t }] }) === created,
      ),
      unusable.map((t) => at('2020-01-01T00:00:00Z', { createdAt: created, pauses: [{ ...resumedEntry, resumedAt: t, pausedAt: t }] })).join(' '),
    );
    check(
      'a creation that is missing, unreadable or after now is not used: the last resume is the bound (R7)',
      unusable.every(
        (createdAt) => at('2020-01-01T00:00:00Z', { createdAt, pauses: [resumedEntry] }) === lastResumed,
      ),
      unusable.map((createdAt) => at('2020-01-01T00:00:00Z', { createdAt, pauses: [resumedEntry] })).join(' '),
    );
    const neither = [
      {},
      { createdAt: undefined, pauses: [] },
      { createdAt: 'garbage', pauses: [{ at: 1 }] },
      { createdAt: 'garbage', pauses: [null] },
      {
        createdAt: '2099-01-01T00:00:00.000Z',
        pauses: [{ ...resumedEntry, pausedAt: '2099-01-01T00:00:00.000Z', resumedAt: '2099-01-01T00:00:00.000Z' }],
      },
      { createdAt: 1_765_000_000_000, pauses: [{ ...resumedEntry, pausedAt: 'garbage', resumedAt: undefined }] },
      { createdAt: '', pauses: 'not a list' },
    ];
    const sent = ['2020-01-01T00:00:00Z', '2026-12-06T01:59:00Z', 'not a date', undefined];
    check(
      'with no bound usable, the reported pause has no pausedAt, whatever the phone sent: not now (R7)',
      neither.every((meta) =>
        sent.every((pausedAt) => {
          const r = reportedPause({ reason: 'muted', pausedAt, pauseId: 'NoBound_00000001' }, meta, now);
          return r !== null && !('pausedAt' in r) && r.reason === 'muted' && r.id === 'NoBound_00000001';
        }),
      ),
      neither.map((meta) => JSON.stringify(reportedPause({ reason: 'muted', pausedAt: '2020-01-01T00:00:00Z' }, meta, now))).join(' '),
    );
    const unbounded = { at: 30, ...reportedPause({ reason: 'muted', pausedAt: '2026-12-06T01:59:00Z' }, {}, now), resumedAt: now.toISOString() };
    check(
      'and stored with its resume, it reads "Recording paused here" and drafts with no length (R7)',
      gapRow(unbounded) === 'Recording paused here' && !/minute/.test(gapPromptLine(unbounded)),
      `${gapRow(unbounded)} / ${gapPromptLine(unbounded)}`,
    );
    check(
      'a time after now is still now, with both bounds in place (R7)',
      at('2099-01-01T00:00:00Z', { createdAt: created, pauses: [resumedEntry] }) === now.toISOString(),
    );
  }

  // R6: each pause carries the phone's id, so a late or repeated report of it
  // is recognised. A bad id is ignored as though absent.
  {
    const good = 'Ab3_-xYz09QwErTy'; // 16, as the phone makes them
    check(
      'a pause id of 8 to 40 characters from [A-Za-z0-9_-] is accepted as sent (R6)',
      pauseId(good) === good && pauseId('a'.repeat(8)) === 'a'.repeat(8) && pauseId('Z'.repeat(40)) === 'Z'.repeat(40),
    );
    const bad = [
      'a'.repeat(41), // one too long
      'a'.repeat(7), // one too short
      '',
      'abcdéfgh12', // unicode letter
      'abcd\u{1F600}efgh', // emoji
      'abcdefgh\n', // a trailing newline, which a `$` without the `m` flag must not let through
      'abc defgh',
      'abcd.efgh',
      '../../etc/passwd',
      '<script>x</script>',
      12345678,
      null,
      undefined,
      {},
      ['abcdefgh'],
    ];
    check(
      'anything else is no id at all: too long (41), too short, unicode, spaces, punctuation, not a string (R6)',
      bad.every((value) => pauseId(value) === undefined),
      bad.filter((value) => pauseId(value) !== undefined).map((v) => JSON.stringify(v)).join(' '),
    );

    const list = [{ at: 1 }, { at: 2, id: good }, { at: 3, id: 'otherid12' }];
    check(
      'a pause is found by its id; no id, an unknown id, or no list finds nothing (R6)',
      hasPause(list, good) &&
        hasPause(list, 'otherid12') &&
        !hasPause(list, undefined) &&
        !hasPause(list, 'unknown123') &&
        !hasPause(undefined, good) &&
        !hasPause([{ at: 1 }, null], good),
    );

    const created = '2026-12-06T01:00:00.000Z';
    const now = new Date('2026-12-06T02:00:00.000Z');
    const withId = reportedPause({ reason: 'muted', pausedAt: '2026-12-06T01:30:00Z', pauseId: good }, { createdAt: created }, now);
    check(
      'a reported pause keeps a valid id as `id` (R6)',
      JSON.stringify(withId) === JSON.stringify({ reason: 'muted', pausedAt: '2026-12-06T01:30:00.000Z', id: good }),
      JSON.stringify(withId),
    );
    const badIds = ['a'.repeat(41), 'abcdéfgh12', '<script>', 12345678, null];
    check(
      'a reported pause with a bad id is still recorded, with no id key (R6)',
      badIds.every((pauseId) => {
        const r = reportedPause({ reason: 'muted', pausedAt: '2026-12-06T01:30:00Z', pauseId }, { createdAt: created }, now);
        return r && r.reason === 'muted' && !('id' in r);
      }),
    );
    check(
      'an old client\'s reported pause, with no id, is read as before (R6)',
      JSON.stringify(reportedPause({ reason: 'muted', pausedAt: '2026-12-06T01:30:00Z' }, { createdAt: created }, now)) ===
        JSON.stringify({ reason: 'muted', pausedAt: '2026-12-06T01:30:00.000Z' }),
    );
    check(
      'only `pauseId` gives the id: an `id` field in the request is not read (R6)',
      !('id' in reportedPause({ reason: 'muted', pausedAt: '2026-12-06T01:30:00Z', id: good }, { createdAt: created }, now)),
    );

    const first = { at: 10, reason: 'muted', pausedAt: '2026-12-06T02:00:00.000Z', resumedAt: '2026-12-06T02:01:00.000Z', resumeTo: 'recording', id: 'firstid123' };
    const second = { at: 10, reason: 'stalled', pausedAt: '2026-12-06T02:02:00.000Z', resumeTo: 'recording', id: 'secondid12' };
    check(
      'a merge keeps the existing entry\'s id (R6)',
      withPause([first], second)[0].id === 'firstid123',
      JSON.stringify(withPause([first], second)),
    );
    const { id: _dropped, ...noId } = first;
    check(
      'a merge into an entry with no id takes the new one (R6)',
      withPause([noId], second)[0].id === 'secondid12',
      JSON.stringify(withPause([noId], second)),
    );
    const { id: _none, ...secondNoId } = second;
    check(
      'a merge where neither has an id leaves no id key (R6)',
      !('id' in withPause([noId], secondNoId)[0]),
      JSON.stringify(withPause([noId], secondNoId)),
    );
    check('a new entry is appended with its id as given', withPause([first], { ...second, at: 11 })[1].id === 'secondid12');
    check(
      'a new entry, and a merge where no id was merged away, has no `ids` key',
      !('ids' in withPause([first], { ...second, at: 11 })[1]) &&
        !('ids' in withPause([noId], second)[0]) &&
        !('ids' in withPause([noId], secondNoId)[0]) &&
        !('ids' in withPause([first], secondNoId)[0]),
    );

    // A merge keeps every id, not just the first, so a late /pause or a
    // repeated resume carrying a merged-away id is still recognised.
    const mergedOnce = withPause([first], second)[0];
    check(
      'a merge keeps the new entry\'s id in `ids` (R6)',
      mergedOnce.id === 'firstid123' && JSON.stringify(mergedOnce.ids) === JSON.stringify(['secondid12']),
      JSON.stringify(mergedOnce),
    );
    check(
      'hasPause finds a merged-away id as well as the entry\'s own (R6)',
      hasPause([mergedOnce], 'secondid12') && hasPause([mergedOnce], 'firstid123') && !hasPause([mergedOnce], 'thirdid123'),
    );
    const third = { ...second, reason: 'ended', id: 'thirdid123' };
    const mergedTwice = withPause([mergedOnce], third)[0];
    check(
      'a second merge adds to `ids`, oldest first, and keeps the first id (R6)',
      mergedTwice.id === 'firstid123' && JSON.stringify(mergedTwice.ids) === JSON.stringify(['secondid12', 'thirdid123']),
      JSON.stringify(mergedTwice),
    );
    const dupes = [
      withPause([mergedOnce], { ...second, id: 'secondid12' })[0],
      withPause([mergedOnce], { ...second, id: 'firstid123' })[0],
      withPause([{ ...first, ids: ['secondid12', 'secondid12', 'firstid123'] }], third)[0],
    ];
    check(
      'no id is held twice, and the entry\'s own id is never in `ids` (R6)',
      JSON.stringify(dupes[0].ids) === JSON.stringify(['secondid12']) &&
        JSON.stringify(dupes[1].ids) === JSON.stringify(['secondid12']) &&
        JSON.stringify(dupes[2].ids) === JSON.stringify(['secondid12', 'thirdid123']),
      JSON.stringify(dupes.map((d) => d.ids)),
    );
    let run = [first];
    const runIds = Array.from({ length: MAX_MERGED_IDS + 3 }, (_, i) => `runpause${String(i).padStart(2, '0')}`);
    for (const id of runIds) run = withPause(run, { ...second, id });
    const capped = run[0];
    check(
      `\`ids\` holds at most ${MAX_MERGED_IDS}, the oldest dropped first, and hasPause follows it (R6)`,
      MAX_MERGED_IDS === 8 &&
        run.length === 1 &&
        capped.id === 'firstid123' &&
        JSON.stringify(capped.ids) === JSON.stringify(runIds.slice(-MAX_MERGED_IDS)) &&
        hasPause(run, runIds.at(-1)) &&
        hasPause(run, runIds.at(-MAX_MERGED_IDS)) &&
        !hasPause(run, runIds[0]) &&
        hasPause(run, 'firstid123'),
      JSON.stringify(capped.ids),
    );
    check(
      'a stored `ids` that is not a list, or holds non-strings, is not trusted (R6)',
      JSON.stringify(withPause([{ ...first, ids: 'secondid12' }], third)[0].ids) === JSON.stringify(['thirdid123']) &&
        JSON.stringify(withPause([{ ...first, ids: [3, null, 'secondid12'] }], third)[0].ids) === JSON.stringify(['secondid12', 'thirdid123']) &&
        !hasPause([{ at: 1, ids: 'secondid12' }], 'secondid12') &&
        !hasPause([{ at: 1, ids: null }, null], 'secondid12'),
    );

    // Never rendered or sent to the model.
    const resumed = { ...first, id: good, ids: ['MergedAway_00001', 'MergedAway_00002'] };
    const prompt = minutesPrompt({ meta: { ...meta, pauses: [resumed] }, transcript, speakers: [] });
    const secret = [good, ...resumed.ids, 'MergedAway'];
    check(
      'the id and the merged ids are in no gap row, no prompt line, and not in the minutes prompt (R6)',
      secret.every((s) => !gapRow(resumed).includes(s) && !gapPromptLine(resumed).includes(s) && !prompt.includes(s)) &&
        prompt.includes('The recording was paused at'),
    );
  }
}

/**
 * Minimal zip reader -- enough to pull the stored/deflated parts out of a .docx
 * without adding a dependency just for the tests.
 */
function unzip(buffer) {
  const parts = new Map();
  let offset = 0;
  while (offset + 30 <= buffer.length) {
    if (buffer.readUInt32LE(offset) !== 0x04034b50) break;
    const method = buffer.readUInt16LE(offset + 8);
    let compressedSize = buffer.readUInt32LE(offset + 18);
    const nameLength = buffer.readUInt16LE(offset + 26);
    const extraLength = buffer.readUInt16LE(offset + 28);
    const name = buffer.toString('utf8', offset + 30, offset + 30 + nameLength);
    const dataStart = offset + 30 + nameLength + extraLength;

    if (compressedSize === 0) {
      // Streamed entry: size lives in the trailing data descriptor, so find the
      // next local header or the central directory instead.
      let next = dataStart;
      while (next + 4 <= buffer.length) {
        const sig = buffer.readUInt32LE(next);
        if (sig === 0x04034b50 || sig === 0x02014b50 || sig === 0x08074b50) break;
        next++;
      }
      compressedSize = next - dataStart;
    }

    const raw = buffer.subarray(dataStart, dataStart + compressedSize);
    try {
      parts.set(name, method === 0 ? raw.toString('utf8') : inflateRawSync(raw).toString('utf8'));
    } catch {
      parts.set(name, '');
    }

    offset = dataStart + compressedSize;
    // Skip a data descriptor if one follows.
    if (offset + 4 <= buffer.length && buffer.readUInt32LE(offset) === 0x08074b50) {
      offset += 16;
    }
  }
  return parts;
}

function grepLine(text, needle) {
  return text.split('\n').find((l) => l.includes(needle)) ?? '(not found)';
}

console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`}\n`);
process.exit(failures === 0 ? 0 : 1);
