/**
 * The transcript's gap rows are written twice: by the server (transcript.txt,
 * server/src/pauses.ts) and by the web app (the transcript view,
 * web/src/lib/gaps.ts). The contract says the two must match (#27). These
 * tests feed the same pauses to both and expect the same words, in the same
 * places, so neither copy can change alone. Each case also says what both
 * must say, so the two are not merely equal but right (contract revision 2:
 * "Not recorded for about <n> min — <cause>", no clock times, and the pause
 * the meeting ended in left out).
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

const iso = (s) => new Date(s).toISOString();
/** A pause from `from` lasting `seconds`, with both wall times. */
const span = (from, seconds, extra = {}) => ({
  at: 60,
  pausedAt: iso(from),
  resumedAt: new Date(Date.parse(from) + seconds * 1000).toISOString(),
  ...extra,
});

const CALL = 'the microphone was taken, probably by a call';
const CAUSES = {
  manual: 'paused',
  ended: 'the microphone stopped',
  muted: CALL,
  suspended: CALL,
  interrupted: CALL,
  stalled: 'no sound reached the app',
  undefined: 'paused',
};
const REASONS = ['manual', 'ended', 'muted', 'suspended', 'interrupted', 'stalled', undefined];

/** [pause, what both copies must say] */
const PAUSES = {
  ...Object.fromEntries(
    REASONS.map((r) => [
      `reason ${r}`,
      [span('2026-12-06T02:05:10Z', 235, { reason: r }), `Not recorded for about 4 min — ${CAUSES[r]}`],
    ]),
  ),
  '20 seconds (1 min, not 0)': [
    span('2026-12-06T02:05:00Z', 20, { reason: 'stalled' }),
    'Not recorded for about 1 min — no sound reached the app',
  ],
  '89 seconds': [span('2026-12-06T02:05:00Z', 89), 'Not recorded for about 1 min — paused'],
  '90 seconds (rounds up)': [span('2026-12-06T02:05:00Z', 90), 'Not recorded for about 2 min — paused'],
  'over an hour': [
    span('2026-12-06T09:00:00Z', 75 * 60, { reason: 'ended' }),
    'Not recorded for about 75 min — the microphone stopped',
  ],
  'no wall times (an old entry)': [{ at: 60 }, 'Recording paused here'],
  'no resumedAt': [{ at: 60, reason: 'muted', pausedAt: iso('2026-12-06T02:05:00Z') }, 'Recording paused here'],
  'no pausedAt': [{ at: 60, resumedAt: iso('2026-12-06T02:05:00Z') }, 'Recording paused here'],
  'unreadable pausedAt': [
    { at: 60, pausedAt: 'not a time', resumedAt: iso('2026-12-06T02:05:00Z') },
    'Recording paused here',
  ],
  'unreadable resumedAt': [{ at: 60, pausedAt: iso('2026-12-06T02:05:00Z'), resumedAt: 'soon' }, 'Recording paused here'],
  // Clocks of two instances apart: no span, rather than "about 1 min".
  'a resume stamped before its pause': [
    { at: 60, pausedAt: iso('2026-12-06T10:00:30Z'), resumedAt: iso('2026-12-06T10:00:00Z') },
    'Recording paused here',
  ],
  'a resume stamped the same instant as its pause': [
    { at: 60, pausedAt: iso('2026-12-06T10:00:30Z'), resumedAt: iso('2026-12-06T10:00:30Z') },
    'Not recorded for about 1 min — paused',
  ],
};

describe('one gap row: the web and the server both say it', () => {
  for (const [name, [pause, expected]] of Object.entries(PAUSES)) {
    test(name, () => {
      assert.equal(web.gapRowText(pause), expected, 'web');
      assert.equal(server.gapRow(pause), expected, 'server');
    });
  }

  test('each cause in words, the same', () => {
    for (const reason of REASONS) {
      assert.equal(web.causeText(reason), CAUSES[reason], `web ${reason}`);
      assert.equal(server.pauseCause(reason), CAUSES[reason], `server ${reason}`);
    }
  });

  // Both copies used to print wall-clock times, read in each process's own
  // time zone (#33). The words now carry only a length, which no zone
  // changes: across midnight, and across the clocks going back in London.
  test('the words do not depend on the time zone', () => {
    const zoneBefore = process.env.TZ;
    after(() => {
      if (zoneBefore === undefined) delete process.env.TZ;
      else process.env.TZ = zoneBefore;
    });
    const cases = [
      [span('2026-12-06T23:58:00Z', 5 * 60 + 10, { reason: 'muted' }), `Not recorded for about 5 min — ${CALL}`],
      [span('2026-10-25T00:50:00Z', 20 * 60), 'Not recorded for about 20 min — paused'],
      [span('2026-12-06T02:05:10Z', 235, { reason: 'stalled' }), 'Not recorded for about 4 min — no sound reached the app'],
    ];
    for (const zone of ['UTC', 'Asia/Hong_Kong', 'Europe/London', 'America/New_York', 'Asia/Kolkata']) {
      process.env.TZ = zone;
      for (const [pause, expected] of cases) {
        assert.equal(web.gapRowText(pause), expected, `web in ${zone}`);
        assert.equal(server.gapRow(pause), expected, `server in ${zone}`);
      }
    }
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
/** A pause with a pausedAt and no resumedAt: only ever the one the meeting ended in. */
const stillPaused = (at) => ({ at, reason: 'muted', pausedAt: iso('2026-12-06T02:00:00Z') });

const transcript = [seg(0), seg(10), seg(20), seg(30)];
const said = transcript.map((s) => s.text);
const GAP = 'GAP Not recorded for about 3 min — paused';
const HERE = 'GAP Recording paused here';

/** { pauses, durationSeconds, expected lines } */
const LAYOUTS = {
  'a pause where a line starts goes before that line': {
    pauses: [resumed(10)],
    expected: ['said at 0', GAP, 'said at 10', 'said at 20', 'said at 30'],
  },
  'a pause between two lines goes between them': {
    pauses: [resumed(15)],
    expected: ['said at 0', 'said at 10', GAP, 'said at 20', 'said at 30'],
  },
  'a pause at 0 goes before the first line': { pauses: [resumed(0)], expected: [GAP, ...said] },
  'a pause after the last line goes at the end': {
    pauses: [resumed(40)],
    durationSeconds: 60,
    expected: [...said, GAP],
  },
  'two pauses at one point both go before the line': {
    pauses: [{ at: 20 }, resumed(20)],
    expected: ['said at 0', 'said at 10', HERE, GAP, 'said at 20', 'said at 30'],
  },
  'a meeting stopped while paused: the last pause is left out': {
    pauses: [resumed(15), stillPaused(40)],
    durationSeconds: 40,
    expected: ['said at 0', 'said at 10', GAP, 'said at 20', 'said at 30'],
  },
  'a last pause past the end of the audio is left out too': {
    pauses: [stillPaused(41)],
    durationSeconds: 40,
    expected: said,
  },
  // R1: the audio can run on past the pause (the worklet's tail), so where
  // the audio ends does not decide it.
  'the pause the meeting ended in is left out before the end of the audio too': {
    pauses: [stillPaused(25)],
    durationSeconds: 40,
    expected: said,
  },
  'the pause the meeting ended in is left out without a duration': { pauses: [stillPaused(40)], expected: said },
  'the pause the meeting ended in is left out when the duration is not a number': {
    pauses: [stillPaused(40)],
    durationSeconds: null,
    expected: said,
  },
  'an old { at } last pause before the end of the audio stays': {
    pauses: [{ at: 25 }],
    durationSeconds: 40,
    expected: ['said at 0', 'said at 10', 'said at 20', HERE, 'said at 30'],
  },
  'an old { at } last pause at the end of the audio is left out': {
    pauses: [resumed(15), { at: 40 }],
    durationSeconds: 40,
    expected: ['said at 0', 'said at 10', GAP, 'said at 20', 'said at 30'],
  },
  'an old { at } last pause stays without a duration': { pauses: [{ at: 40 }], expected: [...said, HERE] },
  'an old { at } last pause stays when the duration is not a number': {
    pauses: [{ at: 40 }],
    durationSeconds: null,
    expected: [...said, HERE],
  },
  'a resumed last pause at the end stays': { pauses: [resumed(40)], durationSeconds: 40, expected: [...said, GAP] },
  'only the last pause is left out: an unresumed one before it stays': {
    pauses: [stillPaused(5), resumed(15)],
    durationSeconds: 40,
    expected: ['said at 0', HERE, 'said at 10', GAP, 'said at 20', 'said at 30'],
  },
  'an old meta.json: { at } only': {
    pauses: [{ at: 15 }, { at: 30 }],
    durationSeconds: 40,
    expected: ['said at 0', 'said at 10', HERE, 'said at 20', HERE, 'said at 30'],
  },
  'no pauses': { pauses: [], expected: said },
  // The server sorts before it picks the trailing pause; so must the web.
  'out of order: the trailing pause is the latest, not the last listed': {
    pauses: [stillPaused(40), resumed(15)],
    durationSeconds: 40,
    expected: ['said at 0', 'said at 10', GAP, 'said at 20', 'said at 30'],
  },
  'out of order: an unresumed pause listed last but not the latest stays': {
    pauses: [stillPaused(45), stillPaused(25)],
    durationSeconds: 40,
    expected: ['said at 0', 'said at 10', 'said at 20', HERE, 'said at 30'],
  },
  'out of order, no trailing pause: still placed by time': {
    pauses: [resumed(30), { at: 5 }, resumed(15)],
    durationSeconds: 40,
    expected: ['said at 0', HERE, 'said at 10', GAP, 'said at 20', GAP, 'said at 30'],
  },
  // The server drops entries whose `at` is not a finite number; so must the web.
  'an at that is not a finite number is dropped': {
    pauses: [{ at: Number.NaN }, { at: '15' }, { at: null }, { at: Number.POSITIVE_INFINITY }, {}, resumed(15)],
    durationSeconds: 40,
    expected: ['said at 0', 'said at 10', GAP, 'said at 20', 'said at 30'],
  },
  'a null entry is dropped': {
    pauses: [null, resumed(15)],
    durationSeconds: 40,
    expected: ['said at 0', 'said at 10', GAP, 'said at 20', 'said at 30'],
  },
  'a dropped entry listed last does not hide the trailing pause': {
    pauses: [stillPaused(40), { at: Number.NaN }],
    durationSeconds: 40,
    expected: said,
  },
};

describe('where the rows go: the web and the server both place them so', () => {
  for (const [name, { pauses, durationSeconds, expected }] of Object.entries(LAYOUTS)) {
    test(name, () => {
      assert.deepEqual(webLines(transcript, pauses, durationSeconds), expected, 'web');
      assert.deepEqual(serverLines(transcript, pauses, durationSeconds), expected, 'server');
    });
  }

  test('with no transcript yet, the rows alone, the same', () => {
    const pauses = [resumed(15), { at: 30 }];
    assert.deepEqual(webLines([], pauses, 40), [GAP, HERE], 'web');
    assert.deepEqual(serverLines([], pauses, 40), [GAP, HERE], 'server');
  });

  // The placing rule from the contract, row by row: after every line starting
  // before `at`, before every line starting at or after it.
  test('the rule itself, row by row', () => {
    const pauses = [resumed(10), { at: 25 }, stillPaused(40)];
    const expected = ['said at 0', GAP, 'said at 10', 'said at 20', HERE, 'said at 30'];
    assert.deepEqual(webLines(transcript, pauses, 40), expected, 'web');
    assert.deepEqual(serverLines(transcript, pauses, 40), expected, 'server');
  });
});

// Contract R9: the live feed adds a pause as the server records it (R4). Below
// the server's cap of 200 entries, and without ids, both lists are the same.
describe('adding a pause: the web and the server keep the same list', () => {
  const before = [
    { at: 30, reason: 'manual', pausedAt: iso('2026-12-06T10:00:00Z'), resumedAt: iso('2026-12-06T10:01:00Z'), resumeTo: 'recording' },
    { at: 90, reason: 'muted', pausedAt: iso('2026-12-06T10:03:00Z'), resumedAt: iso('2026-12-06T10:05:00Z'), resumeTo: 'roll_call' },
  ];
  const CASES = {
    'a new place': { at: 120, reason: 'stalled', pausedAt: iso('2026-12-06T10:07:00Z'), resumeTo: 'recording' },
    'the same place as the last': { at: 90, reason: 'ended', pausedAt: iso('2026-12-06T10:06:00Z'), resumeTo: 'recording' },
    'the same place, as a reported pause already resumed': {
      at: 90,
      reason: 'manual',
      pausedAt: iso('2026-12-06T10:06:00Z'),
      resumedAt: iso('2026-12-06T10:08:00Z'),
      resumeTo: 'recording',
    },
    'the same place as an earlier one, not the last': { at: 30, reason: 'muted', pausedAt: iso('2026-12-06T10:06:00Z') },
  };
  for (const [name, entry] of Object.entries(CASES)) {
    test(name, () => {
      assert.deepEqual(web.addPause(before, entry), server.withPause(before, entry));
    });
  }
});
