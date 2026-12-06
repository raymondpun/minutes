/**
 * The transcript's gap rows are written twice: by the server (transcript.txt,
 * server/src/pauses.ts) and by the web app (the transcript view,
 * web/src/lib/gaps.ts). The contract says the two must match (#27). These
 * tests feed the same pauses to both and expect the same words, in the same
 * places, in several time zones, so neither copy can change alone.
 *
 *   node --test web/scripts/gaps-parity.test.mjs
 *
 * The server module is loaded from its source with Node's type stripping, so
 * this needs no server build.
 */
import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';

const server = await import('../../server/src/pauses.ts');
const web = await import('../src/lib/gaps.ts');

/** Both copies read wall times in the process's zone: compare them in several. */
const ZONES = ['UTC', 'Asia/Hong_Kong', 'Europe/London', 'America/New_York', 'Asia/Kolkata'];
const zoneBefore = process.env.TZ;
function inEachZone(fn) {
  for (const zone of ZONES) {
    process.env.TZ = zone;
    fn(zone);
  }
}
after(() => {
  if (zoneBefore === undefined) delete process.env.TZ;
  else process.env.TZ = zoneBefore;
});

const iso = (s) => new Date(s).toISOString();
/** A pause from `from` lasting `seconds`, with both wall times. */
const span = (from, seconds, extra = {}) => ({
  at: 60,
  pausedAt: iso(from),
  resumedAt: new Date(Date.parse(from) + seconds * 1000).toISOString(),
  ...extra,
});

const REASONS = ['manual', 'ended', 'muted', 'suspended', 'interrupted', 'stalled', undefined];

const PAUSES = {
  ...Object.fromEntries(REASONS.map((r) => [`reason ${r}`, span('2026-12-06T02:05:10Z', 235, { reason: r })])),
  '20 seconds (1 min, not 0)': span('2026-12-06T02:05:00Z', 20, { reason: 'stalled' }),
  '89 seconds': span('2026-12-06T02:05:00Z', 89),
  '90 seconds (rounds up)': span('2026-12-06T02:05:00Z', 90),
  'over an hour': span('2026-12-06T09:00:00Z', 75 * 60, { reason: 'ended' }),
  'across midnight UTC': span('2026-12-06T23:58:00Z', 5 * 60 + 10, { reason: 'muted' }),
  'across the clocks going back in London': span('2026-10-25T00:50:00Z', 20 * 60),
  'no wall times (an old entry)': { at: 60 },
  'no resumedAt': { at: 60, reason: 'muted', pausedAt: iso('2026-12-06T02:05:00Z') },
  'no pausedAt': { at: 60, resumedAt: iso('2026-12-06T02:05:00Z') },
  'unreadable pausedAt': { at: 60, pausedAt: 'not a time', resumedAt: iso('2026-12-06T02:05:00Z') },
  'unreadable resumedAt': { at: 60, pausedAt: iso('2026-12-06T02:05:00Z'), resumedAt: 'soon' },
};

describe('one gap row: the web says what the server says', () => {
  for (const [name, pause] of Object.entries(PAUSES)) {
    test(name, () => {
      inEachZone((zone) => assert.equal(web.gapRowText(pause), server.gapRow(pause), zone));
    });
  }

  test('each cause in words, the same', () => {
    for (const reason of REASONS) assert.equal(web.causeText(reason), server.pauseCause(reason), String(reason));
  });

  // The server's wallSpan() gives up when the resume is before the pause
  // (clocks of two instances apart): "Recording paused here", not
  // "Not recorded: 10:00–10:00 (1 min)".
  test('a resume stamped before its pause (clocks of two instances apart)', () => {
    const pause = { at: 60, pausedAt: iso('2026-12-06T10:00:30Z'), resumedAt: iso('2026-12-06T10:00:00Z') };
    inEachZone((zone) => assert.equal(web.gapRowText(pause), server.gapRow(pause), zone));
    assert.equal(web.gapRowText(pause), 'Recording paused here');
  });

  test('a resume stamped the same instant as its pause', () => {
    const pause = { at: 60, pausedAt: iso('2026-12-06T10:00:30Z'), resumedAt: iso('2026-12-06T10:00:30Z') };
    inEachZone((zone) => assert.equal(web.gapRowText(pause), server.gapRow(pause), zone));
  });
});

/* ------------------------------------------------------ where rows go --- */

const seg = (start) => ({ start, end: start + 5, speaker: 'Speaker 1', text: `said at ${start}` });

/** transcript.txt's lines, as index.ts builds them, without the clocks. */
function serverLines(transcript, pauses, durationSeconds) {
  return server.linesWithGaps(
    transcript,
    server.gapsIn({ pauses, durationSeconds }),
    (s) => s.text,
    (p) => `GAP ${server.gapRow(p)}`,
  );
}

/** The transcript view's rows, as MinutesView builds them. */
function webLines(transcript, pauses, durationSeconds) {
  return web
    .interleave(transcript, (s) => s.start, web.pauseRows(pauses, durationSeconds))
    .map((row) => (row.kind === 'gap' ? `GAP ${row.gap.text}` : row.item.text));
}

const resumed = (at) => ({ at, reason: 'manual', pausedAt: iso('2026-12-06T02:00:00Z'), resumedAt: iso('2026-12-06T02:03:00Z') });
const stillPaused = (at) => ({ at, reason: 'muted', pausedAt: iso('2026-12-06T02:00:00Z') });

const transcript = [seg(0), seg(10), seg(20), seg(30)];

const LAYOUTS = {
  'a pause where a line starts goes before that line': { pauses: [resumed(10)] },
  'a pause between two lines goes between them': { pauses: [resumed(15)] },
  'a pause at 0 goes before the first line': { pauses: [resumed(0)] },
  'a pause after the last line goes at the end': { pauses: [resumed(40)], durationSeconds: 60 },
  'two pauses at one point both go before the line': { pauses: [{ at: 20 }, resumed(20)] },
  'a meeting stopped while paused: the last pause is left out': {
    pauses: [resumed(15), stillPaused(40)],
    durationSeconds: 40,
  },
  'a last pause past the end of the audio is left out too': { pauses: [stillPaused(41)], durationSeconds: 40 },
  'an unresumed pause before the end stays': { pauses: [stillPaused(25)], durationSeconds: 40 },
  'a resumed last pause at the end stays': { pauses: [resumed(40)], durationSeconds: 40 },
  'without a duration, nothing is left out': { pauses: [stillPaused(40)] },
  'an old meta.json: { at } only': { pauses: [{ at: 15 }, { at: 30 }], durationSeconds: 40 },
  'no pauses': { pauses: [] },
  // The server sorts before it picks the trailing pause; so must the web.
  'out of order: the trailing pause is the latest, not the last listed': {
    pauses: [stillPaused(40), resumed(15)],
    durationSeconds: 40,
  },
  'out of order: an unresumed pause listed last but not the latest stays': {
    pauses: [stillPaused(45), stillPaused(25)],
    durationSeconds: 40,
  },
  'out of order, no trailing pause: still placed by time': {
    pauses: [resumed(30), { at: 5 }, resumed(15)],
    durationSeconds: 40,
  },
  // The server drops entries whose `at` is not a finite number; so must the web.
  'an at that is not a finite number is dropped': {
    pauses: [{ at: Number.NaN }, { at: '15' }, { at: null }, { at: Number.POSITIVE_INFINITY }, {}, resumed(15)],
    durationSeconds: 40,
  },
  'a null entry is dropped': { pauses: [null, resumed(15)], durationSeconds: 40 },
  'a dropped entry listed last does not hide the trailing pause': {
    pauses: [stillPaused(40), { at: Number.NaN }],
    durationSeconds: 40,
  },
  'a duration that is not a number leaves the last pause in': { pauses: [stillPaused(40)], durationSeconds: null },
};

describe('where the rows go: the web places them as the server does', () => {
  for (const [name, { pauses, durationSeconds }] of Object.entries(LAYOUTS)) {
    test(name, () => {
      inEachZone((zone) =>
        assert.deepEqual(
          webLines(transcript, pauses, durationSeconds),
          serverLines(transcript, pauses, durationSeconds),
          zone,
        ),
      );
    });
  }

  test('with no transcript yet, the rows alone, the same', () => {
    const pauses = [resumed(15), { at: 30 }];
    assert.deepEqual(webLines([], pauses, 40), serverLines([], pauses, 40));
  });

  // The rule in the contract, spelt out once, so both copies are not merely
  // equal but right: after every line starting before `at`, before every line
  // starting at or after it.
  test('the rule itself, row by row', () => {
    process.env.TZ = 'UTC';
    const pauses = [resumed(10), { at: 25 }, stillPaused(40)];
    const expected = [
      'said at 0',
      'GAP Not recorded: 02:00–02:03 (3 min) — paused',
      'said at 10',
      'said at 20',
      'GAP Recording paused here',
      'said at 30',
    ];
    assert.deepEqual(webLines(transcript, pauses, 40), expected);
    assert.deepEqual(serverLines(transcript, pauses, 40), expected);
  });
});
