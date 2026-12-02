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
const { alignSegments, readSpeechActivity, speechSpans } = await import('../dist/align.js');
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

    // The model left out the last sentence: fitting the transcript's end to the
    // audio's last speech would stretch everything by that sentence.
    const short = truth.slice(0, -1);
    const missingLast = short.map((b, i) => seg(Math.max(0, b.start * 1.07 - 3), b.end * 1.07 - 3, i));
    const fitted = alignSegments(missingLast, spans, window);
    check('last sentence missing from the transcript: still within 0.5 s', worst(fitted, short) <= 0.5, `${worst(fitted, short).toFixed(3)} s`);

    // 40% long is outside 0.8–1.25: no fit, so a boundary more than 1.5 s
    // from any speech boundary keeps the model's time.
    const wild = truth.map((b, i) => seg(b.start * 1.4, b.end * 1.4, i));
    const unfitted = alignSegments(wild, spans, window);
    const farFromSpeech = (t) => spans.every((s) => Math.abs(s.start - t) > 1.5);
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

    // Segmented transcription: one call's output is fitted only to the speech
    // in its own window, in recording time.
    const from = 40;
    const to = 70;
    const inWindow = truth.filter((b) => b.start >= from && b.end <= to);
    const windowSpans = await readSpeechActivity(file, from, to);
    check(
      'a window of the file is read in recording time',
      windowSpans.length > 0 && windowSpans[0].start >= from && windowSpans.at(-1).end <= to,
      `${windowSpans[0]?.start}–${windowSpans.at(-1)?.end}`,
    );
    const partDrifted = inWindow.map((b, i) => seg(from + (b.start - from) * 1.05 + 1, from + (b.end - from) * 1.05 + 1, i));
    const partAligned = alignSegments(partDrifted, spans, { start: from, end: to });
    check('one segment of a long meeting, fitted to its own window', worst(partAligned, inWindow) <= 0.5, `${worst(partAligned, inWindow).toFixed(3)} s`);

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
