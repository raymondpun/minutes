/**
 * The screen wake lock (#27): the warning on screen follows the lock the page
 * really holds, and a lock that was refused is asked for again.
 *
 *   node --test web/scripts/wakeLock.test.mjs
 *
 * Drives the real web/src/lib/wakeLock.ts under plain Node with a fake
 * navigator.wakeLock and a fake document. setTimeout is node:test's fake, so
 * the 15 s retry runs without waiting.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';

/* ------------------------------------------------------------- fakes --- */

class FakeSentinel extends EventTarget {
  released = false;
  async release() {
    if (this.released) return;
    this.released = true;
    this.dispatchEvent(new Event('release'));
  }
}

/**
 * navigator.wakeLock. Each request takes the next answer from `answers`
 * ('grant' or 'refuse'); with none left it grants. `gate`, when set, holds a
 * request until it is resolved, to see a release that lands meanwhile.
 */
const wakeLock = {
  answers: [],
  requests: 0,
  sentinels: [],
  gate: null,
  async request(type) {
    assert.equal(type, 'screen');
    this.requests++;
    const answer = this.answers.shift() ?? 'grant';
    if (this.gate) await this.gate;
    if (answer === 'refuse') {
      throw Object.assign(new Error('refused'), { name: 'NotAllowedError' });
    }
    const sentinel = new FakeSentinel();
    this.sentinels.push(sentinel);
    return sentinel;
  },
};

const fakeDocument = new EventTarget();
fakeDocument.visibilityState = 'visible';

function setVisibility(state) {
  fakeDocument.visibilityState = state;
  fakeDocument.dispatchEvent(new Event('visibilitychange'));
}

globalThis.window = globalThis;
globalThis.document = fakeDocument;
const fakeNavigator = { userAgent: 'node', wakeLock };
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: fakeNavigator });

const { ScreenLockGuard } = await import('../src/lib/wakeLock.ts');

/* ----------------------------------------------------------- harness --- */

const RETRY_MS = 15_000;

/** Let the promise chains a timer or an event started run to the end. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

let changes;
let guard;

beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout'] });
  fakeDocument.visibilityState = 'visible';
  Object.assign(wakeLock, { answers: [], requests: 0, sentinels: [], gate: null });
  changes = [];
  guard = new ScreenLockGuard((held) => changes.push(held));
});

afterEach(async () => {
  await guard.release();
  mock.timers.reset();
});

/* ------------------------------------------------------------- tests --- */

describe('a refused lock is asked for again', () => {
  test('refused: the warning shows, and 15 s later it is asked again and held', async () => {
    wakeLock.answers = ['refuse'];
    assert.equal(await guard.acquire(), false);
    assert.deepEqual(changes, [false]);
    assert.equal(guard.held, false);

    mock.timers.tick(RETRY_MS - 1);
    await settle();
    assert.equal(wakeLock.requests, 1, 'not before 15 s');

    mock.timers.tick(1);
    await settle();
    assert.equal(wakeLock.requests, 2);
    assert.equal(guard.held, true);
    assert.deepEqual(changes, [false, true]);
  });

  test('refused again: it keeps asking, every 15 s', async () => {
    wakeLock.answers = ['refuse', 'refuse', 'grant'];
    await guard.acquire();
    mock.timers.tick(RETRY_MS);
    await settle();
    assert.equal(wakeLock.requests, 2);
    assert.equal(guard.held, false);
    mock.timers.tick(RETRY_MS);
    await settle();
    assert.equal(wakeLock.requests, 3);
    assert.equal(guard.held, true);
    assert.deepEqual(changes, [false, false, true]);
  });

  test('a retry that falls while the page is hidden waits for the page to come back', async () => {
    wakeLock.answers = ['refuse'];
    await guard.acquire();
    fakeDocument.visibilityState = 'hidden';
    mock.timers.tick(RETRY_MS);
    await settle();
    assert.equal(wakeLock.requests, 1, 'a hidden page cannot hold the lock, so it is not asked');

    setVisibility('visible');
    await settle();
    assert.equal(wakeLock.requests, 2);
    assert.equal(guard.held, true);
  });

  test('refused at the start, the page coming back asks again at once', async () => {
    wakeLock.answers = ['refuse'];
    await guard.acquire();
    setVisibility('hidden');
    setVisibility('visible');
    await settle();
    assert.equal(wakeLock.requests, 2);
    assert.equal(guard.held, true);
    assert.deepEqual(changes, [false, true]);

    // The retry timer from the refusal was cleared by the new attempt.
    mock.timers.tick(RETRY_MS);
    await settle();
    assert.equal(wakeLock.requests, 2);
  });
});

describe('the warning follows the lock', () => {
  test('granted: held, and the warning is told so', async () => {
    assert.equal(await guard.acquire(), true);
    assert.equal(guard.held, true);
    assert.deepEqual(changes, [true]);
  });

  test('dropped by the browser (page hidden): the warning shows; back on the page, it is retaken', async () => {
    await guard.acquire();
    setVisibility('hidden');
    await wakeLock.sentinels[0].release(); // the browser drops it
    assert.equal(guard.held, false);
    assert.deepEqual(changes, [true, false]);

    setVisibility('visible');
    await settle();
    assert.equal(wakeLock.requests, 2);
    assert.equal(guard.held, true);
    assert.deepEqual(changes, [true, false, true]);
  });

  test('coming back to the page while the lock is still held asks for nothing', async () => {
    await guard.acquire();
    setVisibility('hidden');
    setVisibility('visible');
    await settle();
    assert.equal(wakeLock.requests, 1);
    assert.deepEqual(changes, [true]);
  });

  test('a stale lock released late does not clear the one held now', async () => {
    await guard.acquire();
    const first = wakeLock.sentinels[0];
    await first.release();
    setVisibility('visible');
    await settle();
    assert.equal(guard.held, true);
    // The first lock's release event again, after the second was granted.
    first.dispatchEvent(new Event('release'));
    assert.equal(guard.held, true);
    assert.deepEqual(changes, [true, false, true]);
  });
});

describe('release() ends it', () => {
  test('the lock is let go, without a "lost" warning, and nothing asks again', async () => {
    await guard.acquire();
    await guard.release();
    assert.equal(wakeLock.sentinels[0].released, true);
    assert.equal(guard.held, false);
    assert.deepEqual(changes, [true], 'letting go on purpose is not the lock being lost');

    setVisibility('hidden');
    setVisibility('visible');
    mock.timers.tick(RETRY_MS);
    await settle();
    assert.equal(wakeLock.requests, 1);
    assert.equal(await guard.acquire(), false, 'a released guard stays released');
  });

  test('after a refusal, release() cancels the retry', async () => {
    wakeLock.answers = ['refuse'];
    await guard.acquire();
    await guard.release();
    mock.timers.tick(RETRY_MS);
    await settle();
    assert.equal(wakeLock.requests, 1);
  });

  test('a lock granted after release() is let go at once', async () => {
    let open;
    wakeLock.gate = new Promise((resolve) => (open = resolve));
    const pending = guard.acquire();
    await settle();
    await guard.release();
    open();
    assert.equal(await pending, false);
    assert.equal(wakeLock.sentinels[0].released, true);
    assert.equal(guard.held, false);
    assert.deepEqual(changes, []);
  });
});

describe('where Wake Lock is missing', () => {
  test('nothing is asked for and nothing is reported', async () => {
    delete fakeNavigator.wakeLock;
    try {
      assert.equal(ScreenLockGuard.supported, false);
      const bare = new ScreenLockGuard((held) => changes.push(held));
      assert.equal(await bare.acquire(), false);
      setVisibility('visible');
      await settle();
      assert.deepEqual(changes, []);
      assert.equal(wakeLock.requests, 0);
    } finally {
      fakeNavigator.wakeLock = wakeLock;
    }
  });
});
