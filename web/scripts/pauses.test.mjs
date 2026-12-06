/**
 * The recording screen's words and sums for a pause (#27): the clock from the
 * audio captured, which causes keep the mic, the headlines, and the ?debug=1
 * log.
 *
 *   node --test web/scripts/pauses.test.mjs
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const {
  continuedText,
  DEBUG_LOG_SIZE,
  debugEnabled,
  keepsMic,
  MIC_STILL_IN_USE,
  newPauseId,
  PAUSE_ID_LENGTH,
  pauseHeadline,
  pushEvent,
  savedUpToText,
  secondsFromBytes,
} = await import('../src/lib/pauses.ts');

describe('a pause id (contract R6)', () => {
  test('16 characters from [A-Za-z0-9_-], which the server accepts', () => {
    assert.equal(PAUSE_ID_LENGTH, 16);
    for (let i = 0; i < 200; i++) {
      const id = newPauseId();
      assert.match(id, /^[A-Za-z0-9_-]{16}$/);
      // The server's own check.
      assert.match(id, /^[A-Za-z0-9_-]{8,40}$/);
    }
  });

  test('random: no two alike, and every character in use', () => {
    const ids = Array.from({ length: 2000 }, () => newPauseId());
    assert.equal(new Set(ids).size, ids.length);
    // 32,000 characters drawn from 64: each is all but certain to appear.
    assert.equal(new Set(ids.join('')).size, 64);
  });

  test('drawn with crypto.getRandomValues', (t) => {
    const spy = t.mock.method(globalThis.crypto, 'getRandomValues', (bytes) => bytes.fill(0));
    assert.equal(newPauseId(), 'A'.repeat(16));
    assert.equal(spy.mock.callCount(), 1);
  });
});

describe('the clock is the audio captured', () => {
  test('32,000 bytes is one second of 16 kHz mono 16-bit audio', () => {
    assert.equal(secondsFromBytes(0), 0);
    assert.equal(secondsFromBytes(32_000), 1);
    assert.equal(secondsFromBytes(90 * 60 * 32_000), 5400);
    assert.equal(secondsFromBytes(16_000), 0.5);
  });

  test('never negative', () => {
    assert.equal(secondsFromBytes(-5), 0);
  });
});

describe('which causes keep the mic (D1)', () => {
  test('mute, suspend and interrupt can clear by themselves', () => {
    for (const reason of ['muted', 'suspended', 'interrupted']) assert.equal(keepsMic(reason), true, reason);
  });

  test('Pause, a track that ended and a stall release it', () => {
    for (const reason of ['manual', 'ended', 'stalled']) assert.equal(keepsMic(reason), false, reason);
  });
});

describe('the paused screen says why', () => {
  test('a call', () => {
    for (const reason of ['muted', 'suspended', 'interrupted']) {
      assert.equal(
        pauseHeadline(reason),
        'Recording paused: the phone’s microphone was taken, probably by a call.',
      );
    }
  });

  test('the mic stopped', () => {
    assert.equal(
      pauseHeadline('ended'),
      'Recording paused: the microphone stopped. Another app may have taken it, or a headset was disconnected.',
    );
  });

  test('no sound', () => {
    assert.equal(
      pauseHeadline('stalled'),
      'Recording paused: no sound has reached the app for a few seconds.',
    );
  });

  test('the Pause button keeps its own wording', () => {
    assert.equal(pauseHeadline('manual'), null);
  });

  test('what is saved', () => {
    assert.equal(
      savedUpToText(754.6),
      'Everything up to 12:34 is saved. Nothing is being recorded now.',
    );
  });

  test('the mic still in use', () => {
    assert.equal(
      MIC_STILL_IN_USE,
      'The microphone is still in use. Finish the call, then tap Continue recording.',
    );
  });
});

describe('after an automatic pause', () => {
  test('about how many minutes were not recorded', () => {
    assert.equal(continuedText(4 * 60_000), 'Recording continued. About 4 min were not recorded.');
    assert.equal(continuedText(4.4 * 60_000), 'Recording continued. About 4 min were not recorded.');
    assert.equal(continuedText(90_000), 'Recording continued. About 2 min were not recorded.');
  });

  test('under half a minute does not say "about 0 min"', () => {
    assert.equal(continuedText(20_000), 'Recording continued. Less than a minute was not recorded.');
    assert.equal(continuedText(-1), 'Recording continued. Less than a minute was not recorded.');
  });
});

describe('the ?debug=1 log', () => {
  test('is on only for debug=1', () => {
    assert.equal(debugEnabled('?debug=1'), true);
    assert.equal(debugEnabled('?x=2&debug=1'), true);
    assert.equal(debugEnabled(''), false);
    assert.equal(debugEnabled('?debug=0'), false);
    assert.equal(debugEnabled('?debug=true'), false);
  });

  test('keeps the last 30 events, oldest dropped first', () => {
    assert.equal(DEBUG_LOG_SIZE, 30);
    let log = [];
    for (let i = 0; i < 45; i++) log = pushEvent(log, { at: i, text: `event ${i}` });
    assert.equal(log.length, 30);
    assert.equal(log[0].text, 'event 15');
    assert.equal(log[29].text, 'event 44');
  });

  test('does not change the log passed in', () => {
    const log = [{ at: 1, text: 'a' }];
    pushEvent(log, { at: 2, text: 'b' });
    assert.equal(log.length, 1);
  });
});
