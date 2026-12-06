/**
 * Gap lines: merging the server's live_gap events, the wording of a pause in
 * the transcript and the live feed, and where each row goes (#27, #22).
 *
 *   node --test web/scripts/gaps.test.mjs
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const {
  addGap,
  addPause,
  causeText,
  feedGapRows,
  gapRowText,
  gapsInTail,
  interleave,
  liveGapText,
  pauseRows,
} = await import('../src/lib/gaps.ts');

/** An ISO time for a local wall-clock time today, whatever the machine's zone. */
const local = (h, m) => new Date(2026, 11, 6, h, m).toISOString();

describe('live gaps merge when they touch or overlap', () => {
  test('one gap is kept as it is', () => {
    assert.deepEqual(addGap([], { start: 60, end: 80 }), [{ start: 60, end: 80 }]);
  });

  test('back-to-back chunks become one gap', () => {
    let gaps = [];
    gaps = addGap(gaps, { start: 720, end: 740 });
    gaps = addGap(gaps, { start: 740, end: 760 });
    gaps = addGap(gaps, { start: 760, end: 780 });
    assert.deepEqual(gaps, [{ start: 720, end: 780 }]);
  });

  test('chunk edges that differ by rounding still touch', () => {
    assert.deepEqual(addGap([{ start: 0, end: 20.4 }], { start: 21, end: 40 }), [
      { start: 0, end: 40 },
    ]);
  });

  test('overlapping gaps merge', () => {
    assert.deepEqual(addGap([{ start: 10, end: 30 }], { start: 20, end: 50 }), [
      { start: 10, end: 50 },
    ]);
  });

  test('a gap bridging two others merges all three', () => {
    const gaps = [
      { start: 0, end: 10 },
      { start: 30, end: 40 },
    ];
    assert.deepEqual(addGap(gaps, { start: 10, end: 30 }), [{ start: 0, end: 40 }]);
  });

  test('separate gaps stay separate, in time order', () => {
    const gaps = addGap([{ start: 300, end: 320 }], { start: 60, end: 80 });
    assert.deepEqual(gaps, [
      { start: 60, end: 80 },
      { start: 300, end: 320 },
    ]);
  });

  test('the list passed in is not changed', () => {
    const gaps = [{ start: 0, end: 10 }];
    addGap(gaps, { start: 10, end: 20 });
    assert.deepEqual(gaps, [{ start: 0, end: 10 }]);
  });
});

describe('live gaps: edge cases of merging', () => {
  test('up to a second apart they touch; more than a second apart they do not', () => {
    assert.deepEqual(addGap([{ start: 0, end: 10 }], { start: 11, end: 20 }), [{ start: 0, end: 20 }]);
    assert.deepEqual(addGap([{ start: 0, end: 10 }], { start: 11.5, end: 20 }), [
      { start: 0, end: 10 },
      { start: 11.5, end: 20 },
    ]);
    // The same from the other side: a gap ending a second before one starts.
    assert.deepEqual(addGap([{ start: 21, end: 30 }], { start: 0, end: 20 }), [{ start: 0, end: 30 }]);
  });

  test('a gap inside one already there changes nothing', () => {
    assert.deepEqual(addGap([{ start: 0, end: 60 }], { start: 20, end: 25 }), [{ start: 0, end: 60 }]);
  });

  test('the same gap twice is one gap', () => {
    assert.deepEqual(addGap([{ start: 20, end: 25 }], { start: 20, end: 25 }), [{ start: 20, end: 25 }]);
  });

  test('a gap covering several swallows them all, and leaves the rest', () => {
    const gaps = [
      { start: 0, end: 5 },
      { start: 30, end: 35 },
      { start: 50, end: 55 },
      { start: 200, end: 220 },
    ];
    assert.deepEqual(addGap(gaps, { start: 20, end: 60 }), [
      { start: 0, end: 5 },
      { start: 20, end: 60 },
      { start: 200, end: 220 },
    ]);
  });

  test('gaps arriving out of order (a replaced chunk is told before an older one fails) end up as one', () => {
    // Chunk 20–25 is replaced while 0–20 is still being tried; 0–20 fails after.
    let gaps = addGap([], { start: 20, end: 25 });
    gaps = addGap(gaps, { start: 0, end: 20 });
    gaps = addGap(gaps, { start: 25, end: 30 });
    assert.deepEqual(gaps, [{ start: 0, end: 30 }]);
  });

  test('start and end given the wrong way round are put right', () => {
    assert.deepEqual(addGap([], { start: 40, end: 20 }), [{ start: 20, end: 40 }]);
    assert.deepEqual(addGap([{ start: 0, end: 20 }], { start: 40, end: 21 }), [{ start: 0, end: 40 }]);
  });

  test('a zero-length gap is kept, and merges with a neighbour', () => {
    assert.deepEqual(addGap([], { start: 10, end: 10 }), [{ start: 10, end: 10 }]);
    assert.deepEqual(addGap([{ start: 10, end: 10 }], { start: 11, end: 20 }), [{ start: 10, end: 20 }]);
  });
});

describe('the wording of a gap', () => {
  test('a stretch with no live text says why, and that recording continues', () => {
    assert.equal(
      liveGapText({ start: 720, end: 780 }),
      'No live text for 12:00–13:00: the AI service isn’t answering. Recording continues, ' +
        'and the full transcript is made from the recording when you stop.',
    );
  });

  test('each cause, in plain words', () => {
    assert.equal(causeText('manual'), 'paused');
    assert.equal(causeText(undefined), 'paused');
    for (const reason of ['muted', 'suspended', 'interrupted']) {
      assert.equal(causeText(reason), 'the microphone was taken, probably by a call');
    }
    assert.equal(causeText('ended'), 'the microphone stopped');
    assert.equal(causeText('stalled'), 'no sound reached the app');
  });

  test('a pause with both wall times says how long, and no clock times', () => {
    assert.equal(
      gapRowText({ at: 760, reason: 'muted', pausedAt: local(14, 5), resumedAt: local(14, 9) }),
      'Not recorded for about 4 min — the microphone was taken, probably by a call',
    );
  });

  test('an old pause with no reason reads as paused', () => {
    assert.equal(
      gapRowText({ at: 60, pausedAt: local(9, 0), resumedAt: local(9, 30) }),
      'Not recorded for about 30 min — paused',
    );
  });

  test('a short pause still says a minute, not zero', () => {
    const pausedAt = new Date(2026, 11, 6, 10, 0, 0).toISOString();
    const resumedAt = new Date(2026, 11, 6, 10, 0, 20).toISOString();
    assert.equal(
      gapRowText({ at: 0, reason: 'stalled', pausedAt, resumedAt }),
      'Not recorded for about 1 min — no sound reached the app',
    );
  });

  test('minutes are rounded: 89 s is 1 min, 90 s is 2, 75 min is 75', () => {
    const from = Date.parse('2026-12-06T10:00:00Z');
    const lasting = (seconds) => ({
      at: 0,
      reason: 'ended',
      pausedAt: new Date(from).toISOString(),
      resumedAt: new Date(from + seconds * 1000).toISOString(),
    });
    assert.equal(gapRowText(lasting(89)), 'Not recorded for about 1 min — the microphone stopped');
    assert.equal(gapRowText(lasting(90)), 'Not recorded for about 2 min — the microphone stopped');
    assert.equal(gapRowText(lasting(75 * 60)), 'Not recorded for about 75 min — the microphone stopped');
  });

  test('without a valid span: "Recording paused here"', () => {
    assert.equal(gapRowText({ at: 60 }), 'Recording paused here');
    assert.equal(gapRowText({ at: 60, pausedAt: local(9, 0) }), 'Recording paused here');
    assert.equal(gapRowText({ at: 60, resumedAt: local(9, 0) }), 'Recording paused here');
    assert.equal(
      gapRowText({ at: 60, pausedAt: 'not a time', resumedAt: local(9, 5) }),
      'Recording paused here',
    );
    // The resume stamped before the pause: two clocks that disagree.
    assert.equal(gapRowText({ at: 60, pausedAt: local(9, 5), resumedAt: local(9, 0) }), 'Recording paused here');
  });
});

describe('where gap rows go', () => {
  const lines = [{ start: 0 }, { start: 30 }, { start: 60 }];
  const startOf = (l) => l.start;
  const row = (at) => ({ at, text: `gap at ${at}`, key: `k${at}` });
  const shape = (rows) => rows.map((r) => (r.kind === 'gap' ? `gap ${r.gap.at}` : `line ${r.item.start}`));

  test('before the first line at or after it', () => {
    assert.deepEqual(shape(interleave(lines, startOf, [row(30)])), [
      'line 0',
      'gap 30',
      'line 30',
      'line 60',
    ]);
    assert.deepEqual(shape(interleave(lines, startOf, [row(45)])), [
      'line 0',
      'line 30',
      'gap 45',
      'line 60',
    ]);
  });

  test('after the last line, at the end; before the first, at the top', () => {
    assert.deepEqual(shape(interleave(lines, startOf, [row(90), row(0)])), [
      'gap 0',
      'line 0',
      'line 30',
      'line 60',
      'gap 90',
    ]);
  });

  test('with no lines yet, the gaps alone', () => {
    assert.deepEqual(shape(interleave([], startOf, [row(10)])), ['gap 10']);
  });

  test('each line keeps its index', () => {
    const indexes = interleave(lines, startOf, [row(10)])
      .filter((r) => r.kind === 'item')
      .map((r) => r.index);
    assert.deepEqual(indexes, [0, 1, 2]);
  });

  test('the live feed has a row per pause and per merged live gap, in time order', () => {
    const rows = feedGapRows(
      [{ at: 600, reason: 'manual', pausedAt: local(10, 0), resumedAt: local(10, 5) }],
      [{ start: 120, end: 180 }],
    );
    assert.deepEqual(
      rows.map((r) => r.at),
      [120, 600],
    );
    assert.match(rows[0].text, /^No live text for 02:00–03:00/);
    assert.equal(rows[1].text, 'Not recorded for about 5 min — paused');
    assert.notEqual(rows[0].key, rows[1].key);
  });

  test('transcript rows come from meta.pauses, and none when there are none', () => {
    assert.deepEqual(pauseRows(undefined), []);
    assert.deepEqual(pauseRows([]), []);
    assert.deepEqual(
      pauseRows([{ at: 300 }, { at: 100 }]).map((r) => r.at),
      [100, 300],
    );
  });
});

describe('a meeting stopped while paused', () => {
  test('its last, unresumed pause at the end of the audio is left out', () => {
    const pauses = [
      { at: 100, pausedAt: local(9, 0), resumedAt: local(9, 5) },
      { at: 600, pausedAt: local(9, 20) },
    ];
    assert.deepEqual(
      pauseRows(pauses, 600).map((r) => r.at),
      [100],
    );
  });

  test('an old { at } pause before the end of the audio stays; one at the end is left out', () => {
    assert.deepEqual(
      pauseRows([{ at: 300 }], 600).map((r) => r.text),
      ['Recording paused here'],
    );
    assert.deepEqual(
      pauseRows([{ at: 100 }, { at: 600 }], 600).map((r) => r.at),
      [100],
    );
  });

  // Contract revision 2, R1: a pause with a pausedAt and no resumedAt can only
  // be the one the meeting ended in, wherever the audio ends.
  test('its last pause with a pausedAt and no resumedAt is left out before the end of the audio too', () => {
    const pauses = [
      { at: 100, pausedAt: local(9, 0), resumedAt: local(9, 5) },
      { at: 590, reason: 'muted', pausedAt: local(9, 20) },
    ];
    assert.deepEqual(
      pauseRows(pauses, 600).map((r) => r.at),
      [100],
    );
  });

  test('and without a duration', () => {
    assert.deepEqual(pauseRows([{ at: 590, reason: 'muted', pausedAt: local(9, 20) }]), []);
    assert.deepEqual(pauseRows([{ at: 590, pausedAt: local(9, 20) }], null), []);
  });

  test('a resumed last pause stays, and without a duration an old { at } pause stays', () => {
    const resumed = [{ at: 600, pausedAt: local(9, 20), resumedAt: local(9, 25) }];
    assert.equal(pauseRows(resumed, 600).length, 1);
    assert.equal(pauseRows([{ at: 600 }]).length, 1);
  });

  test('only the last pause can be the trailing one', () => {
    assert.deepEqual(
      pauseRows([{ at: 600 }, { at: 600, pausedAt: local(9, 0), resumedAt: local(9, 1) }], 600).length,
      2,
    );
    // An unresumed pause that is not the last stays, as "Recording paused here".
    assert.deepEqual(
      pauseRows(
        [
          { at: 100, pausedAt: local(9, 0) },
          { at: 300, pausedAt: local(9, 10), resumedAt: local(9, 12) },
        ],
        600,
      ).map((r) => r.text),
      ['Recording paused here', 'Not recorded for about 2 min — paused'],
    );
  });
});

describe('the gaps in the live feed when it shows only its tail', () => {
  const line = (start) => ({ start, text: `line ${start}` });
  const startOf = (l) => l.start;
  const row = (at) => ({ at, text: `gap ${at}`, key: `gap-${at}` });
  const ats = (rows) => rows.map((r) => r.at);
  // Lines at 0, 10, ..., 90; the tail is the last four: 60, 70, 80, 90.
  const lines = Array.from({ length: 10 }, (_, i) => line(i * 10));
  const from = 6;

  test('a gap between the last hidden line and the first shown one is kept', () => {
    // interleave() over the whole feed puts it just above line 60.
    assert.deepEqual(ats(gapsInTail(lines, from, startOf, [row(55)])), [55]);
  });

  test('a gap at the first shown line is kept; one at the last hidden line is not', () => {
    assert.deepEqual(ats(gapsInTail(lines, from, startOf, [row(50), row(60)])), [60]);
  });

  test('gaps above the hidden lines are left out; those in and after the tail kept', () => {
    assert.deepEqual(ats(gapsInTail(lines, from, startOf, [row(0), row(25), row(75), row(200)])), [75, 200]);
  });

  test('nothing hidden: every gap', () => {
    const gaps = [row(0), row(55)];
    assert.equal(gapsInTail(lines, 0, startOf, gaps), gaps);
    assert.equal(gapsInTail([], 3, startOf, gaps), gaps);
  });

  test('everything hidden: only the gaps after the last line', () => {
    assert.deepEqual(ats(gapsInTail(lines, 10, startOf, [row(85), row(95)])), [95]);
    assert.deepEqual(ats(gapsInTail(lines, 99, startOf, [row(85), row(95)])), [95]);
  });

  test('two lines at one time, cut between them: a gap at that time stays above both', () => {
    const tied = [line(0), line(10), line(10), line(20)];
    assert.deepEqual(ats(gapsInTail(tied, 2, startOf, [row(10)])), []);
  });

  // The rule itself: the tail with its gaps reads exactly as the whole feed
  // does after its last hidden line, for every place the feed can be cut.
  test('the tail reads as the end of the whole feed, for every cut', () => {
    const gaps = [0, 5, 10, 10, 35, 50, 55, 90, 91].map((at, i) => ({ at, text: `gap ${at}`, key: `gap-${i}` }));
    const starts = [0, 10, 10, 20, 30, 50, 50, 60, 90];
    const feed = starts.map((start, i) => ({ start, id: `line-${i}` }));
    const key = (r) => (r.kind === 'gap' ? r.gap.key : r.item.id);
    const whole = interleave(feed, startOf, gaps).map(key);
    for (let cut = 0; cut <= feed.length; cut++) {
      const expected = cut === 0 ? whole : whole.slice(whole.indexOf(feed[cut - 1].id) + 1);
      const tail = interleave(feed.slice(cut), startOf, gapsInTail(feed, cut, startOf, gaps)).map(key);
      assert.deepEqual(tail, expected, `cut at ${cut}`);
    }
  });
});

// Contract R9: the live feed keeps a recording's pauses as the server does
// (R4), so a pause with no audio since the last one is not a second gap line.
describe('a pause added to the live feed', () => {
  const first = { at: 90, reason: 'manual', pausedAt: local(10, 0), resumedAt: local(10, 5), resumeTo: 'recording' };

  test('at a new place: a new entry', () => {
    const next = { at: 120, reason: 'muted', pausedAt: local(10, 7), resumeTo: 'recording' };
    assert.deepEqual(addPause([first], next), [first, next]);
    assert.deepEqual(addPause([], next), [next]);
  });

  test('at the same place: the last entry, with its first time and the new reason, not resumed', () => {
    const again = { at: 90, reason: 'stalled', pausedAt: local(10, 6), resumeTo: 'roll_call' };
    assert.deepEqual(addPause([first], again), [
      { at: 90, reason: 'stalled', pausedAt: local(10, 0), resumeTo: 'roll_call' },
    ]);
  });

  test('only the last entry is reused', () => {
    const second = { at: 120, reason: 'muted', pausedAt: local(10, 7), resumedAt: local(10, 8) };
    const again = { at: 90, reason: 'ended', pausedAt: local(10, 9) };
    assert.equal(addPause([first, second], again).length, 3);
  });

  test("the reused entry keeps its id, or takes the new one's", () => {
    const again = { at: 90, reason: 'muted', pausedAt: local(10, 6), id: 'new-id-000000001' };
    assert.equal(addPause([{ ...first, id: 'old-id-000000001' }], again)[0].id, 'old-id-000000001');
    assert.equal(addPause([first], again)[0].id, 'new-id-000000001');
    assert.equal('id' in addPause([first], { at: 90, reason: 'muted' })[0], false);
  });

  test('the list it was given is not changed', () => {
    const list = [first];
    addPause(list, { at: 90, reason: 'muted' });
    assert.deepEqual(list, [first]);
  });
});
