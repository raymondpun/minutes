/**
 * Pausing and continuing a recording (#27): the decisions in
 * web/src/lib/pauseController.ts, driven with fakes.
 *
 *   node --test web/scripts/pauseController.test.mjs
 *
 * The API, the recorder, the uplink, the clock and the timers are all fakes
 * passed in. Every wait the controller asks for (between pause request
 * attempts, and the 5 s a stop or Continue gives a pause in progress) goes
 * through the fake delay, which never fires by itself: a test resolves it, so
 * a backoff is read off the list of waits asked for, without waiting.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const { createPauseController } = await import('../src/lib/pauseController.ts');
const { MIC_STILL_IN_USE } = await import('../src/lib/pauses.ts');

/* ------------------------------------------------------------- fakes --- */

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Let every promise chain that can move, move. */
const flush = async () => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
};

const BYTES_PER_SECOND = 32_000;
const T0 = Date.parse('2026-12-06T10:00:00Z');

/** A refused request, as api.ts's ApiError carries it. */
function refused(status, text = `refused ${status}`) {
  return Object.assign(new Error(text), { status });
}
const offline = () => new TypeError('Failed to fetch');

/** The fake id maker's `n`th id: 16 characters, as a real one has. */
const pauseId = (n) => `pause-id-${String(n).padStart(7, '0')}`;
/** The pause a resume reports, for the `n`th pause of the recording. */
const report = (reason, pausedAtMs, n = 1) => ({
  reason,
  pausedAt: new Date(pausedAtMs).toISOString(),
  pauseId: pauseId(n),
});

/**
 * The controller with fake dependencies. `calls` is every outward call in
 * order: 'start 2', 'stop 1', 'drain', 'pause muted', 'resume', 'vibrate 200',
 * 'resumeContext 1'.
 */
function harness() {
  const calls = [];
  const delays = [];
  const recorders = [];
  const events = { phase: [], pause: [], gaps: [], continued: [], error: [], busy: [], level: [], label: [] };
  const h = {
    calls,
    delays,
    recorders,
    events,
    bytes: 0,
    now: T0,
    /** What the next pause request answers; called once per attempt. */
    pauseReply: () => Promise.resolve({}),
    /** What the next resume request answers. No status: the controller's memory decides. */
    resumeReply: () => Promise.resolve({}),
    /** The `pause` each resume request carried, in order (undefined: none). */
    resumeBodies: [],
    /** The pause id each pause request carried, in order. */
    pauseIds: [],
    /** How many pause ids have been made: the next is pauseId(made + 1). */
    idsMade: 0,
    /** Set to make the next startRecorder fail. */
    startError: null,
    /** Most recorders running at once. */
    maxRunning: 0,
    /** The device id each recorder was started with. */
    deviceIds: [],
    uplink: { drain: (ms) => (calls.push(`drain ${ms}`), Promise.resolve()) },
  };

  class FakeRecorder {
    constructor(gen) {
      this.gen = gen;
      /** Start order: 1 for the first recorder of the meeting. */
      this.n = recorders.length + 1;
      this.stopped = false;
      this.cause = null;
      this.state = 'running';
      this.canResume = true;
      this.deviceLabel = `Fake mic ${this.n}`;
      /** Set to a promise to hold resumeContext() until it settles. */
      this.resumeGate = null;
    }
    async stop() {
      calls.push(`stop ${this.n}`);
      this.stopped = true;
    }
    async resumeContext() {
      calls.push(`resumeContext ${this.n}`);
      if (this.resumeGate) await this.resumeGate;
      return this.canResume;
    }
    interruption() {
      return this.cause;
    }
    contextState() {
      return this.state;
    }
  }

  const deps = {
    meetingId: () => 'm1',
    pauseMeeting: (id, reason, pauseId) => {
      calls.push(`pause ${reason}`);
      h.pauseIds.push(pauseId);
      return h.pauseReply(pauseId);
    },
    newPauseId: () => pauseId(++h.idsMade),
    resumeMeeting: (id, pause) => {
      calls.push('resume');
      h.resumeBodies.push(pause);
      return h.resumeReply(pause);
    },
    startRecorder: async (gen, uplink, deviceId) => {
      calls.push(`start ${recorders.length + 1}`);
      h.deviceIds.push(deviceId);
      if (h.startError) throw h.startError;
      const recorder = new FakeRecorder(gen);
      recorders.push(recorder);
      h.maxRunning = Math.max(h.maxRunning, recorders.filter((r) => !r.stopped).length);
      return recorder;
    },
    uplink: () => h.uplink,
    bytesCaptured: () => h.bytes,
    delay: (ms) => {
      const d = deferred();
      delays.push({ ms, resolve: d.resolve });
      return d.promise;
    },
    now: () => h.now,
    vibrate: (ms) => calls.push(`vibrate ${ms}`),
    log: () => {},
    statusOf: (err) => (typeof err?.status === 'number' ? err.status : undefined),
    micErrorMessage: (err) => `GENERIC: ${err?.name ?? err}`,
  };
  const on = {
    onPhase: (v) => events.phase.push(v),
    onPause: (v) => events.pause.push(v),
    onGaps: (v) => events.gaps.push(v),
    onContinued: (v) => events.continued.push(v),
    onError: (v) => events.error.push(v),
    onBusy: (v) => events.busy.push(v),
    onLevel: (v) => events.level.push(v),
    onDeviceLabel: (v) => events.label.push(v),
  };
  h.c = createPauseController(deps, on);
  /** The recorder in use, if any. */
  h.held = () => h.c.recorder();
  /** Resolve every wait asked for so far that is `ms` long. */
  h.elapse = async (ms) => {
    for (const d of delays.filter((x) => x.ms === ms && !x.done)) {
      d.done = true;
      d.resolve();
    }
    await flush();
  };
  h.lastError = () => events.error.at(-1);
  /** Calls named `name`: 'pause' counts 'pause manual', not 'resumeContext 1'. */
  h.count = (name) => calls.filter((c) => c === name || c.startsWith(`${name} `)).length;
  return h;
}

/** A recording under way, in `phase`, with its first recorder (gen 1). */
async function recording(phase = 'recording') {
  const h = harness();
  h.c.reset();
  await h.c.begin(h.uplink, 'mic-1');
  h.c.setPhase(phase);
  h.c.goLive();
  h.bytes = 90 * BYTES_PER_SECOND;
  h.calls.length = 0;
  return h;
}

/** Paused for `reason`, the pause request answered. */
async function paused(reason, phase = 'recording') {
  const h = await recording(phase);
  await h.c.pauseCapture(reason);
  h.calls.length = 0;
  return h;
}

/* ------------------------------------------------------------- tests --- */

describe('1. the Pause button', () => {
  test('the screen says paused at once, with a gap where the audio stops', async () => {
    const h = await recording();
    h.now = T0 + 60_000;
    const done = h.c.pauseCapture('manual');
    // Before anything has been awaited.
    assert.equal(h.c.phase(), 'paused');
    assert.deepEqual(h.c.pauseState(), { reason: 'manual', at: 90, since: T0 + 60_000, retrying: false });
    assert.deepEqual(h.c.gaps(), [
      { at: 90, reason: 'manual', pausedAt: new Date(T0 + 60_000).toISOString(), resumeTo: 'recording' },
    ]);
    assert.equal(h.events.level.at(-1), 0);
    await done;
  });

  test('releases the mic, and drains the uplink before the pause request', async () => {
    const h = await recording();
    await h.c.pauseCapture('manual');
    assert.deepEqual(h.calls, ['stop 1', 'drain 5000', 'pause manual']);
    assert.equal(h.held(), null);
  });
});

describe('2. a cause that can clear by itself', () => {
  for (const reason of ['muted', 'suspended', 'interrupted']) {
    test(`${reason}: keeps the mic, vibrates, and says why`, async () => {
      const h = await recording();
      const held = h.held();
      await h.c.pauseCapture(reason);
      assert.equal(h.held(), held);
      assert.equal(held.stopped, false);
      assert.deepEqual(h.calls, ['vibrate 200', 'drain 5000', `pause ${reason}`]);
      assert.equal(h.c.pauseState().reason, reason);
      assert.equal(h.c.gaps()[0].reason, reason);
    });
  }
});

describe('3. a cause that does not clear by itself', () => {
  for (const reason of ['ended', 'stalled']) {
    test(`${reason}: releases the mic, as Pause does`, async () => {
      const h = await recording();
      const held = h.held();
      await h.c.pauseCapture(reason);
      assert.equal(h.held(), null);
      assert.equal(held.stopped, true);
      assert.deepEqual(h.calls, ['vibrate 200', 'stop 1', 'drain 5000', `pause ${reason}`]);
      assert.equal(h.c.pauseState().reason, reason);
    });
  }

  test('the Pause button does not vibrate', async () => {
    const h = await recording();
    await h.c.pauseCapture('manual');
    assert.equal(h.count('vibrate'), 0);
  });
});

describe('4. pausing again while pausing or paused', () => {
  test('a second pause while the first is in progress adds nothing', async () => {
    const h = await recording();
    const reply = deferred();
    h.pauseReply = () => reply.promise;
    const first = h.c.pauseCapture('muted');
    await flush();
    await h.c.pauseCapture('manual');
    await h.c.pauseCapture('stalled');
    reply.resolve({});
    await first;
    assert.equal(h.c.gaps().length, 1);
    assert.equal(h.count('pause'), 1);
  });

  test('a second pause while paused adds nothing', async () => {
    const h = await paused('manual');
    await h.c.pauseCapture('manual');
    await h.c.pauseCapture('ended');
    assert.equal(h.c.gaps().length, 1);
    assert.deepEqual(h.calls, []);
    assert.equal(h.c.pauseState().reason, 'manual');
  });

  test('ended while paused for muted lets the held mic go, and the reason says ended', async () => {
    const h = await paused('muted');
    const held = h.held();
    h.c.interrupted(1, 'ended');
    await flush();
    assert.equal(held.stopped, true);
    assert.equal(h.held(), null);
    assert.equal(h.c.pauseState().reason, 'ended');
    assert.equal(h.c.gaps().length, 1);
    assert.equal(h.count('pause'), 0);
  });

  test('muted while paused for muted changes nothing', async () => {
    const h = await paused('muted');
    h.c.interrupted(1, 'suspended');
    await flush();
    assert.equal(h.held().stopped, false);
    assert.equal(h.c.pauseState().reason, 'muted');
  });
});

describe('5. the pause request', () => {
  test('retried after 1, 2, 4, 8 s, then every 10 s, showing it is retrying', async () => {
    const h = await recording();
    let failures = 6;
    h.pauseReply = () => (failures-- > 0 ? Promise.reject(offline()) : Promise.resolve({}));
    const done = h.c.pauseCapture('manual');
    await flush();
    assert.equal(h.c.pauseState().retrying, true);
    for (const ms of [1000, 2000, 4000, 8000, 10_000, 10_000]) {
      assert.deepEqual(h.delays.filter((d) => !d.done).map((d) => d.ms), [ms]);
      await h.elapse(ms);
    }
    await done;
    assert.equal(h.count('pause'), 7);
    assert.equal(h.c.pauseState().retrying, false);
    assert.equal(h.c.phase(), 'paused');
  });

  test('429 is retried', async () => {
    const h = await recording();
    let first = true;
    h.pauseReply = () => (first ? ((first = false), Promise.reject(refused(429))) : Promise.resolve({}));
    const done = h.c.pauseCapture('manual');
    await flush();
    await h.elapse(1000);
    await done;
    assert.equal(h.count('pause'), 2);
  });

  for (const status of [400, 404, 409]) {
    test(`${status} stops, and says the server was not told`, async () => {
      const h = await recording();
      h.pauseReply = () => Promise.reject(refused(status, 'Meeting is not recording'));
      await h.c.pauseCapture('muted');
      assert.equal(h.count('pause'), 1);
      assert.deepEqual(h.delays, []);
      assert.equal(h.lastError(), 'Meeting is not recording — recording has stopped, but the server was not told.');
      assert.equal(h.c.phase(), 'paused');
    });
  }

  test('a 5xx is retried', async () => {
    const h = await recording();
    let first = true;
    h.pauseReply = () => (first ? ((first = false), Promise.reject(refused(503))) : Promise.resolve({}));
    const done = h.c.pauseCapture('manual');
    await flush();
    await h.elapse(1000);
    await done;
    assert.equal(h.count('pause'), 2);
  });

  test('Continue recording stops the retries, and the resume carries the pause', async () => {
    const h = await recording();
    h.now = T0 + 60_000;
    h.pauseReply = () => Promise.reject(offline());
    void h.c.pauseCapture('manual');
    await flush();
    assert.equal(h.count('pause'), 1);
    // The pause's own time is sent, not the time of the tap.
    h.now = T0 + 300_000;
    await h.c.resumeCapture('tap');
    await h.elapse(1000);
    await h.elapse(2000);
    assert.equal(h.count('pause'), 1);
    assert.equal(h.c.phase(), 'recording');
    assert.deepEqual(h.resumeBodies, [report('manual', T0 + 60_000)]);
  });

  test('End meeting stops the retries', async () => {
    const h = await recording();
    h.pauseReply = () => Promise.reject(offline());
    void h.c.pauseCapture('manual');
    await flush();
    await h.c.end();
    await h.elapse(1000);
    await h.elapse(2000);
    assert.equal(h.count('pause'), 1);
  });

  test('a pause that lands after the person continued is followed by a resume', async () => {
    const h = await recording();
    const reply = deferred();
    h.pauseReply = () => reply.promise;
    void h.c.pauseCapture('manual');
    await flush();
    const resumed = h.c.resumeCapture('tap');
    await flush();
    // Continue gives the pause in progress 5 s, then carries on.
    await h.elapse(5000);
    await resumed;
    assert.equal(h.c.phase(), 'recording');
    assert.deepEqual(h.calls.filter((c) => c === 'resume'), ['resume']);
    reply.resolve({});
    await flush();
    assert.deepEqual(h.calls.slice(-2), ['resume', 'resume']);
  });

  test('a pause that lands after End meeting, still paused, is not followed by a resume', async () => {
    const h = await recording();
    const reply = deferred();
    h.pauseReply = () => reply.promise;
    void h.c.pauseCapture('manual');
    await flush();
    const ended = h.c.end();
    await h.elapse(5000);
    await ended;
    reply.resolve({});
    await flush();
    assert.equal(h.count('resume'), 0);
  });
});

describe('5b. Continue during the drain: the server never ends paused while the phone records', () => {
  /**
   * The meeting's status on the server, changed when a request is applied
   * there. `pauses` are the attempts, in order: 'fail', a deferred that
   * applies the pause when it is resolved (a slow request), or `{ lost }`, a
   * deferred that applies the pause when it is resolved and then fails, as
   * a request whose answer is lost on the way back does.
   *
   * `knowsIds`: the server recognises a pause id it has already recorded
   * (contract R6) and records nothing for it again. Without it, it stands
   * for a server that did not take the id.
   */
  function withServer(h, pauses, { knowsIds = false } = {}) {
    /** `pauses`: the entries the server records, as contract R3 has it. */
    const server = { status: 'recording', pauses: [] };
    /** The pause ids the server has recorded. */
    const ids = new Set();
    const known = (pauseId) => knowsIds && ids.has(pauseId);
    const drained = deferred();
    h.uplink = { drain: () => drained.promise };
    let attempt = 0;
    const pauseThere = (pauseId) => {
      if (server.status === 'paused' || known(pauseId)) return;
      server.status = 'paused';
      server.pauses.push({ from: 'pause' });
      ids.add(pauseId);
    };
    h.pauseReply = (pauseId) => {
      const plan = pauses[attempt++] ?? 'ok';
      if (plan === 'fail') return Promise.reject(offline());
      if (plan === 'ok') {
        pauseThere(pauseId);
        return Promise.resolve({});
      }
      if (plan.lost) {
        return plan.lost.promise.then(() => {
          pauseThere(pauseId);
          throw offline();
        });
      }
      return plan.promise.then(() => {
        pauseThere(pauseId);
        return {};
      });
    };
    /** The resume as the server applies it: a pause it never heard is recorded from the body. */
    server.resume = (pause) => {
      if (server.status !== 'paused' && pause && !known(pause.pauseId)) {
        server.pauses.push({ from: 'resume', ...pause });
        ids.add(pause.pauseId);
      }
      server.status = 'recording';
    };
    h.resumeReply = (pause) => {
      server.resume(pause);
      return Promise.resolve({ status: 'recording' });
    };
    return { server, drained, attempts: () => attempt };
  }

  /** Every wait asked for so far, and any it leads to, run out. */
  async function runOutWaits(h) {
    for (let i = 0; i < 6; i++) {
      for (const ms of [1000, 2000, 4000, 8000, 10_000, 5000]) await h.elapse(ms);
    }
  }

  test('first attempt fails: no retries, the server ends recording, and the resume carries the pause', async () => {
    const h = await recording();
    const { server, drained, attempts } = withServer(h, ['fail']);
    void h.c.pauseCapture('manual');
    await flush();
    const resumed = h.c.resumeCapture('tap');
    await flush();
    drained.resolve();
    await flush();
    await runOutWaits(h);
    await resumed;
    await runOutWaits(h);
    assert.equal(h.c.phase(), 'recording');
    assert.equal(attempts(), 1);
    assert.equal(server.status, 'recording');
    // The gap is kept: the server recorded it from the resume.
    assert.deepEqual(server.pauses, [{ from: 'resume', ...report('manual', T0) }]);
  });

  test('first attempt succeeds: the pause is still sent, and the resume follows it without it', async () => {
    const h = await recording();
    const { server, drained } = withServer(h, ['ok']);
    void h.c.pauseCapture('manual');
    await flush();
    const resumed = h.c.resumeCapture('tap');
    await flush();
    drained.resolve();
    await resumed;
    assert.deepEqual(h.calls.filter((c) => c === 'pause manual' || c === 'resume'), ['pause manual', 'resume']);
    assert.equal(server.status, 'recording');
    assert.deepEqual(h.resumeBodies, [undefined]);
    assert.deepEqual(server.pauses, [{ from: 'pause' }]);
  });

  test('first attempt slower than the 5 s Continue waits: a resume follows it when it lands', async () => {
    const h = await recording();
    const slow = deferred();
    const { server, drained } = withServer(h, [slow]);
    void h.c.pauseCapture('manual');
    await flush();
    const resumed = h.c.resumeCapture('tap');
    await flush();
    drained.resolve();
    await flush();
    await h.elapse(5000);
    await resumed;
    assert.equal(h.c.phase(), 'recording');
    slow.resolve();
    await flush();
    assert.equal(server.status, 'recording');
  });

  test('a slow pause that lands during the resume, after the resume was applied: resumed again once it is done', async () => {
    const h = await recording();
    const slow = deferred();
    const { server, drained } = withServer(h, [slow]);
    // The resume is applied at the server at once, but its answer is slow.
    const answer = deferred();
    h.resumeReply = () => {
      server.status = 'recording';
      return answer.promise;
    };
    void h.c.pauseCapture('manual');
    await flush();
    const resumed = h.c.resumeCapture('tap');
    await flush();
    drained.resolve();
    await flush();
    await h.elapse(5000);
    // The pause overtaken in transit lands now, while the phone is still resuming.
    slow.resolve();
    await flush();
    assert.equal(server.status, 'paused');
    answer.resolve({ status: 'recording' });
    await resumed;
    await flush();
    assert.equal(h.c.phase(), 'recording');
    assert.equal(server.status, 'recording');
  });

  test('a slow pause that lands while a failed resume leaves the phone paused: no resume', async () => {
    const h = await recording();
    const slow = deferred();
    const { server, drained } = withServer(h, [slow]);
    const answer = deferred();
    h.resumeReply = () => answer.promise;
    void h.c.pauseCapture('manual');
    await flush();
    const resumed = h.c.resumeCapture('tap');
    await flush();
    drained.resolve();
    await flush();
    await h.elapse(5000);
    slow.resolve();
    await flush();
    answer.reject(offline());
    await resumed;
    await flush();
    assert.equal(h.c.phase(), 'paused');
    assert.equal(server.status, 'paused');
    assert.equal(h.count('resume'), 1);
  });

  /**
   * Contract R6, the reviewer's case: the pause is applied at the server
   * after the resume that carried it, and its answer is lost, so the phone
   * sees only a failure. A failure after the person continued may be a pause
   * the server applied, so it is followed by a resume, as a late success is.
   */
  async function continuedThenLost(knowsIds) {
    const h = await recording();
    const lost = deferred();
    const { server, drained } = withServer(h, [{ lost }], { knowsIds });
    void h.c.pauseCapture('manual');
    await flush();
    const resumed = h.c.resumeCapture('tap');
    await flush();
    drained.resolve();
    await flush();
    await h.elapse(5000);
    await resumed;
    assert.equal(h.c.phase(), 'recording');
    assert.equal(server.status, 'recording');
    // The pause overtaken in transit lands now, and its answer never comes back.
    lost.resolve();
    await flush();
    return { h, server };
  }

  test('a pause applied after the resume, its answer lost: resumed again, the server ends recording', async () => {
    const { h, server } = await continuedThenLost(false);
    assert.equal(server.status, 'recording');
    assert.equal(h.c.phase(), 'recording');
    // The resume that reported the pause, then the one that closes the late pause.
    assert.deepEqual(h.resumeBodies, [report('manual', T0), undefined]);
  });

  test('the same, at a server that knows the id: the late pause is recognised, one pause recorded', async () => {
    const { server } = await continuedThenLost(true);
    assert.equal(server.status, 'recording');
    assert.deepEqual(server.pauses, [{ from: 'resume', ...report('manual', T0) }]);
  });

  test('a refused pause after the person continued is not followed by a resume', async () => {
    const h = await recording();
    const answer = deferred();
    h.pauseReply = () => answer.promise;
    void h.c.pauseCapture('manual');
    await flush();
    const resumed = h.c.resumeCapture('tap');
    await flush();
    await h.elapse(5000);
    await resumed;
    assert.equal(h.count('resume'), 1);
    answer.reject(refused(409));
    await flush();
    assert.equal(h.count('resume'), 1);
  });

  test('a pause that failed after End meeting, still paused, is not followed by a resume', async () => {
    const h = await recording();
    const answer = deferred();
    h.pauseReply = () => answer.promise;
    void h.c.pauseCapture('manual');
    await flush();
    const ended = h.c.end();
    await h.elapse(5000);
    await ended;
    answer.reject(offline());
    await flush();
    assert.equal(h.count('resume'), 0);
  });

  test('End meeting during the drain: the first attempt is sent, no retries', async () => {
    const h = await recording();
    const { drained, attempts } = withServer(h, ['fail']);
    void h.c.pauseCapture('manual');
    await flush();
    const ended = h.c.end();
    drained.resolve();
    await flush();
    await ended;
    await runOutWaits(h);
    assert.equal(attempts(), 1);
    assert.equal(h.count('resume'), 0);
  });
});

describe('5c. a pause no request got through for is sent with the resume (contract R3)', () => {
  test('a refused pause: the resume carries it', async () => {
    const h = await recording();
    h.now = T0 + 30_000;
    h.pauseReply = () => Promise.reject(refused(409));
    await h.c.pauseCapture('muted');
    h.now = T0 + 90_000;
    await h.c.resumeCapture('tap');
    assert.deepEqual(h.resumeBodies, [report('muted', T0 + 30_000)]);
    assert.equal(h.c.phase(), 'recording');
  });

  test('a pause that got through on a retry: the resume does not carry it', async () => {
    const h = await recording();
    let first = true;
    h.pauseReply = () => (first ? ((first = false), Promise.reject(offline())) : Promise.resolve({}));
    const done = h.c.pauseCapture('manual');
    await flush();
    await h.elapse(1000);
    await done;
    assert.equal(h.count('pause'), 2);
    await h.c.resumeCapture('tap');
    assert.deepEqual(h.resumeBodies, [undefined]);
  });

  test('a resume that fails carries it again on the next tap', async () => {
    const h = await recording();
    h.pauseReply = () => Promise.reject(refused(409));
    await h.c.pauseCapture('manual');
    h.resumeReply = () => Promise.reject(offline());
    await h.c.resumeCapture('tap');
    assert.equal(h.c.phase(), 'paused');
    h.resumeReply = () => Promise.resolve({});
    await h.c.resumeCapture('tap');
    // The same pause, so the same id both times.
    const pause = report('manual', T0);
    assert.deepEqual(h.resumeBodies, [pause, pause]);
    assert.equal(h.c.phase(), 'recording');
  });

  test('carrying on by itself after a refused pause carries it too', async () => {
    const h = await recording();
    h.pauseReply = () => Promise.reject(refused(409));
    await h.c.pauseCapture('muted');
    h.c.restored(1);
    await flush();
    assert.deepEqual(h.calls.filter((c) => c === 'resume'), ['resume']);
    assert.deepEqual(h.resumeBodies, [report('muted', T0)]);
  });

  test('only the pause being ended: the next one, heard, is not carried', async () => {
    const h = await recording();
    h.pauseReply = () => Promise.reject(refused(409));
    await h.c.pauseCapture('manual');
    await h.c.resumeCapture('tap');
    h.pauseReply = () => Promise.resolve({});
    h.now = T0 + 60_000;
    await h.c.pauseCapture('manual');
    await h.c.resumeCapture('tap');
    assert.deepEqual(h.resumeBodies, [report('manual', T0), undefined]);
  });

  test('it carries the reason the pause began with, as the pause request did', async () => {
    const h = await recording();
    h.pauseReply = () => Promise.reject(refused(409));
    await h.c.pauseCapture('muted');
    h.c.interrupted(1, 'ended');
    await flush();
    assert.equal(h.c.pauseState().reason, 'ended');
    await h.c.resumeCapture('tap');
    assert.deepEqual(h.resumeBodies, [report('muted', T0)]);
  });
});

describe('6. the phase a pause returns to', () => {
  test('a pause during the roll call returns to the roll call', async () => {
    const h = await paused('manual', 'roll_call');
    assert.equal(h.c.gaps()[0].resumeTo, 'roll_call');
    await h.c.resumeCapture('tap');
    assert.equal(h.c.phase(), 'roll_call');
  });

  test('a pause during the meeting returns to the meeting', async () => {
    const h = await paused('manual', 'recording');
    await h.c.resumeCapture('tap');
    assert.equal(h.c.phase(), 'recording');
  });

  test('the roll call ending while paused: back to recording', async () => {
    const h = await paused('manual', 'roll_call');
    h.c.rollCallEnded();
    assert.equal(h.c.phase(), 'paused');
    await h.c.resumeCapture('tap');
    assert.equal(h.c.phase(), 'recording');
  });

  test('the roll call ending while not paused moves to recording', async () => {
    const h = await recording('roll_call');
    h.c.rollCallEnded();
    assert.equal(h.c.phase(), 'recording');
  });

  test("the server's answer wins", async () => {
    const h = await paused('manual', 'roll_call');
    h.resumeReply = () => Promise.resolve({ status: 'recording' });
    await h.c.resumeCapture('tap');
    assert.equal(h.c.phase(), 'recording');

    const h2 = await paused('manual', 'recording');
    h2.resumeReply = () => Promise.resolve({ status: 'roll_call' });
    await h2.c.resumeCapture('tap');
    assert.equal(h2.c.phase(), 'roll_call');
  });

  test('an answer that is neither leaves the memory to decide', async () => {
    const h = await paused('manual', 'roll_call');
    h.resumeReply = () => Promise.resolve({ status: 'paused' });
    await h.c.resumeCapture('tap');
    assert.equal(h.c.phase(), 'roll_call');
  });

  // R5: the server answers the resume with 'roll_call', and its live socket
  // says the roll call ended before that answer is read.
  test('the roll call ending while the resume is in flight: applied once the phase is set', async () => {
    const h = await paused('manual', 'roll_call');
    const answer = deferred();
    h.resumeReply = () => answer.promise;
    const resumed = h.c.resumeCapture('tap');
    await flush();
    assert.equal(h.count('resume'), 1);
    h.c.rollCallEnded();
    assert.equal(h.c.phase(), 'paused');
    answer.resolve({ status: 'roll_call' });
    await resumed;
    assert.equal(h.c.phase(), 'recording');
    assert.equal(h.events.phase.at(-1), 'recording');
  });

  test('the roll call ending while a resume is in flight that fails: the next resume goes to recording', async () => {
    const h = await paused('manual', 'roll_call');
    const answer = deferred();
    h.resumeReply = () => answer.promise;
    const resumed = h.c.resumeCapture('tap');
    await flush();
    h.c.rollCallEnded();
    answer.reject(offline());
    await resumed;
    assert.equal(h.c.phase(), 'paused');
    h.resumeReply = () => Promise.resolve({});
    await h.c.resumeCapture('tap');
    assert.equal(h.c.phase(), 'recording');
  });

  test('a roll call that ended during an earlier resume does not end a later one', async () => {
    const h = await paused('manual', 'roll_call');
    const answer = deferred();
    h.resumeReply = () => answer.promise;
    const resumed = h.c.resumeCapture('tap');
    await flush();
    h.c.rollCallEnded();
    answer.reject(offline());
    await resumed;
    // The meeting goes back to the roll call by the server's word (a new
    // roll call, say): nothing left over moves it on.
    h.resumeReply = () => Promise.resolve({ status: 'roll_call' });
    await h.c.resumeCapture('tap');
    assert.equal(h.c.phase(), 'roll_call');
  });
});

describe('7. Continue recording (a tap)', () => {
  test('uses the held mic when it can carry on', async () => {
    const h = await paused('muted');
    const held = h.held();
    await h.c.resumeCapture('tap');
    assert.deepEqual(h.calls, ['resumeContext 1', 'resume']);
    assert.equal(h.held(), held);
    assert.equal(h.c.phase(), 'recording');
    assert.equal(h.c.pauseState(), null);
  });

  test('otherwise lets it go and starts a new one: never two at once', async () => {
    const h = await paused('muted');
    h.held().canResume = false;
    await h.c.resumeCapture('tap');
    assert.deepEqual(h.calls, ['resumeContext 1', 'stop 1', 'start 2', 'resume']);
    assert.equal(h.maxRunning, 1);
    assert.equal(h.held().n, 2);
    assert.equal(h.events.label.at(-1), 'Fake mic 2');
    assert.equal(h.c.phase(), 'recording');
  });

  test('after Pause (mic released), a new recorder', async () => {
    const h = await paused('manual');
    await h.c.resumeCapture('tap');
    assert.deepEqual(h.calls, ['start 2', 'resume']);
    assert.equal(h.maxRunning, 1);
  });

  test('mic still taken after an automatic pause: "the microphone is still in use"', async () => {
    const h = await paused('muted');
    h.held().canResume = false;
    h.startError = Object.assign(new Error('Could not start audio source'), { name: 'NotReadableError' });
    await h.c.resumeCapture('tap');
    assert.equal(h.lastError(), MIC_STILL_IN_USE);
    assert.equal(h.c.phase(), 'paused');
    assert.equal(h.count('resume'), 0);
  });

  test('mic taken after the Pause button: the general message', async () => {
    const h = await paused('manual');
    h.startError = Object.assign(new Error('Could not start audio source'), { name: 'NotReadableError' });
    await h.c.resumeCapture('tap');
    assert.equal(h.lastError(), 'GENERIC: NotReadableError');
    assert.equal(h.c.phase(), 'paused');
  });

  test('a failed resume request lets the mic go and stays paused', async () => {
    const h = await paused('muted');
    const held = h.held();
    h.resumeReply = () => Promise.reject(offline());
    await h.c.resumeCapture('tap');
    assert.equal(held.stopped, true);
    assert.equal(h.held(), null);
    assert.equal(h.c.phase(), 'paused');
    assert.notEqual(h.c.pauseState(), null);
    assert.equal(h.lastError(), 'GENERIC: TypeError');
    assert.equal(h.c.gaps()[0].resumedAt, undefined);
  });

  test('a tap clears the error on screen, and is busy until done', async () => {
    const h = await paused('manual');
    await h.c.resumeCapture('tap');
    assert.equal(h.events.error[0], null);
    assert.deepEqual(h.events.busy, [true, false]);
  });

  test('without the uplink, says the connection was lost', async () => {
    const h = await paused('manual');
    h.uplink = null;
    await h.c.resumeCapture('tap');
    assert.match(h.lastError(), /GENERIC/);
    assert.equal(h.count('start'), 0);
    assert.equal(h.c.phase(), 'paused');
  });
});

describe('8. carrying on by itself (the cause cleared)', () => {
  test('only once the context is running and no cause remains', async () => {
    const h = await paused('muted');
    const held = h.held();
    held.cause = 'muted';
    h.c.restored(1);
    await flush();
    held.cause = null;
    held.state = 'suspended';
    h.c.restored(1);
    await flush();
    assert.deepEqual(h.calls, []);
    assert.equal(h.c.phase(), 'paused');

    held.state = 'running';
    h.c.restored(1);
    await flush();
    assert.deepEqual(h.calls, ['resumeContext 1', 'resume']);
    assert.equal(h.c.phase(), 'recording');
  });

  test('never after the Pause button, or once the mic is gone', async () => {
    const h = await paused('manual');
    h.c.captureRestored();
    await flush();
    const h2 = await paused('muted');
    h2.c.interrupted(1, 'ended');
    await flush();
    h2.calls.length = 0;
    h2.c.captureRestored();
    await flush();
    assert.deepEqual(h.calls, []);
    assert.deepEqual(h2.calls, []);
  });

  // Carrying on by itself is not the person acting: the pause request must
  // still reach the server, and then the resume, in that order. Cancelling it
  // left the server never knowing about the pause, and the transcript and
  // minutes without its gap.
  const pauseAndResume = (h) => h.calls.filter((c) => /^(pause|resume|resumeContext)\b/.test(c));

  test('a pause request being retried is not dropped: it lands, then the resume', async () => {
    const h = await recording();
    let failures = 2;
    h.pauseReply = () => (failures-- > 0 ? Promise.reject(offline()) : Promise.resolve({}));
    void h.c.pauseCapture('muted');
    await flush();
    h.c.restored(1);
    await flush();
    assert.equal(h.c.phase(), 'paused');
    assert.deepEqual(pauseAndResume(h), ['pause muted']);
    await h.elapse(1000);
    assert.deepEqual(pauseAndResume(h), ['pause muted', 'pause muted']);
    await h.elapse(2000);
    assert.deepEqual(pauseAndResume(h), ['pause muted', 'pause muted', 'pause muted', 'resumeContext 1', 'resume']);
    assert.equal(h.c.phase(), 'recording');
    assert.equal(h.c.pauseState(), null);
  });

  test('a pause request in flight is waited for, however long, and not followed by a second resume', async () => {
    const h = await recording();
    const reply = deferred();
    h.pauseReply = () => reply.promise;
    void h.c.pauseCapture('suspended');
    await flush();
    h.c.restored(1);
    await flush();
    // No 5 s limit here: the person is not waiting on it.
    await h.elapse(5000);
    assert.deepEqual(pauseAndResume(h), ['pause suspended']);
    reply.resolve({});
    await flush();
    assert.deepEqual(pauseAndResume(h), ['pause suspended', 'resumeContext 1', 'resume']);
    assert.equal(h.c.phase(), 'recording');
  });

  test('a pause still draining the uplink is sent before the resume', async () => {
    const h = await recording();
    const drained = deferred();
    h.uplink = { drain: () => drained.promise };
    void h.c.pauseCapture('interrupted');
    await flush();
    h.c.restored(1);
    await flush();
    assert.deepEqual(pauseAndResume(h), []);
    drained.resolve();
    await flush();
    assert.deepEqual(pauseAndResume(h), ['pause interrupted', 'resumeContext 1', 'resume']);
  });

  test('Continue recording while it waits takes over: one resume, retries stopped', async () => {
    const h = await recording();
    h.pauseReply = () => Promise.reject(offline());
    void h.c.pauseCapture('muted');
    await flush();
    h.c.restored(1);
    await flush();
    await h.c.resumeCapture('tap');
    await h.elapse(1000);
    await h.elapse(2000);
    assert.deepEqual(pauseAndResume(h), ['pause muted', 'resumeContext 1', 'resume']);
    assert.equal(h.c.phase(), 'recording');
  });

  test('End meeting while it waits: no resume', async () => {
    const h = await recording();
    h.pauseReply = () => Promise.reject(offline());
    void h.c.pauseCapture('muted');
    await flush();
    h.c.restored(1);
    await flush();
    h.events.busy.length = 0;
    await h.c.end();
    await h.elapse(1000);
    assert.deepEqual(pauseAndResume(h), ['pause muted']);
    // Nothing even starts to continue.
    assert.deepEqual(h.events.busy, []);
  });

  test('the cause back while it waits: the held mic is not tried', async () => {
    const h = await recording();
    const reply = deferred();
    h.pauseReply = () => reply.promise;
    void h.c.pauseCapture('muted');
    await flush();
    h.c.restored(1);
    await flush();
    // The call came back; the recorder already reported it once, so no new event.
    h.held().cause = 'muted';
    reply.resolve({});
    await flush();
    assert.deepEqual(pauseAndResume(h), ['pause muted']);
    assert.equal(h.c.phase(), 'paused');
  });

  test('the mic lost for good while it waits: no resume', async () => {
    const h = await recording();
    const reply = deferred();
    h.pauseReply = () => reply.promise;
    void h.c.pauseCapture('muted');
    await flush();
    h.c.restored(1);
    await flush();
    h.c.interrupted(1, 'ended');
    reply.resolve({});
    await flush();
    assert.deepEqual(pauseAndResume(h), ['pause muted']);
    assert.equal(h.c.phase(), 'paused');
  });

  test('two restores while it waits: one resume', async () => {
    const h = await recording();
    const reply = deferred();
    h.pauseReply = () => reply.promise;
    void h.c.pauseCapture('muted');
    await flush();
    h.c.restored(1);
    h.c.restored(1);
    reply.resolve({});
    await flush();
    assert.equal(h.count('resume'), 1);
  });

  test('never starts a new recorder: a held mic that cannot carry on stays paused', async () => {
    const h = await paused('suspended');
    h.held().canResume = false;
    h.c.restored(1);
    await flush();
    assert.deepEqual(h.calls, ['resumeContext 1']);
    assert.equal(h.held().stopped, false);
    assert.equal(h.c.phase(), 'paused');
  });
});

describe('9. an interruption while continuing', () => {
  test('is held until the resume is over, then pauses again', async () => {
    const h = await paused('muted');
    const gate = deferred();
    h.held().resumeGate = gate.promise;
    const resumed = h.c.resumeCapture('tap');
    await flush();
    h.c.interrupted(1, 'stalled');
    await flush();
    // Nothing yet: the resume is still going.
    assert.equal(h.c.pauseState().reason, 'muted');
    assert.equal(h.count('pause'), 0);
    gate.resolve();
    await resumed;
    await flush();
    assert.equal(h.c.phase(), 'paused');
    assert.equal(h.c.pauseState().reason, 'stalled');
    // No audio between the two: one gap, as the server keeps it (R9).
    assert.deepEqual(h.c.gaps().map((g) => [g.at, g.reason, g.resumedAt]), [[90, 'stalled', undefined]]);
    assert.deepEqual(h.calls, ['resumeContext 1', 'resume', 'vibrate 200', 'stop 1', 'drain 5000', 'pause stalled']);
  });

  test('a cause the recorder still reports once resumed pauses again', async () => {
    const h = await paused('muted');
    const held = h.held();
    h.resumeReply = () => {
      held.cause = 'muted';
      return Promise.resolve({});
    };
    await h.c.resumeCapture('tap');
    await flush();
    assert.equal(h.c.phase(), 'paused');
    assert.equal(h.count('pause'), 1);
    assert.equal(h.c.gaps().length, 1);
  });
});

describe('10. ending the meeting during a pause', () => {
  test('waits for the pause in progress', async () => {
    const h = await recording();
    const reply = deferred();
    h.pauseReply = () => reply.promise;
    void h.c.pauseCapture('manual');
    await flush();
    let ended = false;
    void h.c.end().then(() => (ended = true));
    await flush();
    assert.equal(ended, false);
    reply.resolve({});
    await flush();
    assert.equal(ended, true);
  });

  test('but no more than 5 s', async () => {
    const h = await recording();
    h.pauseReply = () => new Promise(() => {});
    void h.c.pauseCapture('manual');
    await flush();
    let ended = false;
    void h.c.end().then(() => (ended = true));
    await flush();
    assert.equal(ended, false);
    await h.elapse(5000);
    assert.equal(ended, true);
    assert.equal(h.c.isLive(), false);
  });

  test('nothing pauses after it', async () => {
    const h = await recording();
    await h.c.end();
    await h.c.pauseCapture('manual');
    assert.equal(h.c.phase(), 'recording');
    assert.deepEqual(h.calls, []);
  });
});

describe('11. what the screen keeps of a pause', () => {
  test('resumedAt is stamped on the pause that ended, and no other', async () => {
    const h = await recording();
    h.now = T0 + 60_000;
    await h.c.pauseCapture('manual');
    assert.equal(h.c.gaps()[0].resumedAt, undefined);
    h.now = T0 + 120_000;
    await h.c.resumeCapture('tap');
    h.bytes = 200 * BYTES_PER_SECOND;
    h.now = T0 + 180_000;
    await h.c.pauseCapture('muted');
    assert.equal(h.c.gaps()[1].resumedAt, undefined);
    h.now = T0 + 240_000;
    await h.c.resumeCapture('tap');
    assert.deepEqual(
      h.c.gaps().map((g) => [g.at, g.pausedAt, g.resumedAt]),
      [
        [90, new Date(T0 + 60_000).toISOString(), new Date(T0 + 120_000).toISOString()],
        [200, new Date(T0 + 180_000).toISOString(), new Date(T0 + 240_000).toISOString()],
      ],
    );
  });

  test('"Recording continued" only after an automatic pause', async () => {
    const h = await paused('manual');
    await h.c.resumeCapture('tap');
    assert.deepEqual(h.events.continued.filter(Boolean), []);

    const h2 = await recording();
    await h2.c.pauseCapture('interrupted');
    h2.now = T0 + 3 * 60_000;
    await h2.c.resumeCapture('tap');
    assert.equal(h2.events.continued.at(-1), 'Recording continued. About 3 min were not recorded.');
  });

  test('a new pause clears the banner', async () => {
    const h = await paused('muted');
    await h.c.resumeCapture('tap');
    await h.c.pauseCapture('manual');
    assert.equal(h.events.continued.at(-1), null);
  });
});

describe('12. a recorder that has been let go', () => {
  test('its events are ignored', async () => {
    const h = await paused('muted');
    h.held().canResume = false;
    await h.c.resumeCapture('tap');
    const second = h.held();
    assert.equal(second.n, 2);
    h.calls.length = 0;

    h.c.interrupted(1, 'ended');
    h.c.restored(1);
    await flush();
    assert.equal(h.c.phase(), 'recording');
    assert.equal(h.c.gaps().length, 1);
    assert.deepEqual(h.calls, []);
    assert.equal(h.c.isCurrent(1), false);

    // The second recorder has recorded a while: a new gap, not the first one again.
    h.bytes += 30 * BYTES_PER_SECOND;
    h.c.interrupted(second.gen, 'muted');
    await flush();
    assert.equal(h.c.phase(), 'paused');
    assert.equal(h.c.gaps().length, 2);
  });

  test('let go by Pause, with no new one yet: its level and events are ignored', async () => {
    const h = await paused('manual');
    assert.equal(h.held(), null);
    // App shows the level only while isCurrent(gen): a stopping recorder's
    // last frames must not light the meter on the paused screen.
    assert.equal(h.c.isCurrent(1), false);
    h.c.interrupted(1, 'ended');
    await flush();
    assert.equal(h.c.pauseState().reason, 'manual');
  });

  test('and once the meeting has ended, the current one is ignored too', async () => {
    const h = await recording();
    assert.equal(h.c.isCurrent(1), true);
    h.c.halt();
    assert.equal(h.c.isCurrent(1), false);
    h.c.interrupted(1, 'muted');
    await flush();
    assert.equal(h.c.phase(), 'recording');
  });
});

describe('13. each pause has an id (contract R6)', () => {
  test('the same id on every retry of the pause request, and in the resume that reports it', async () => {
    const h = await recording();
    h.pauseReply = () => Promise.reject(offline());
    void h.c.pauseCapture('muted');
    await flush();
    await h.elapse(1000);
    await h.elapse(2000);
    assert.equal(h.count('pause'), 3);
    await h.c.resumeCapture('tap');
    assert.deepEqual(h.pauseIds, [pauseId(1), pauseId(1), pauseId(1)]);
    assert.deepEqual(h.resumeBodies, [report('muted', T0)]);
  });

  test('each new pause gets a new id', async () => {
    const h = await recording();
    await h.c.pauseCapture('manual');
    await h.c.resumeCapture('tap');
    h.bytes += 60 * BYTES_PER_SECOND;
    h.now = T0 + 120_000;
    h.pauseReply = () => Promise.reject(refused(409));
    await h.c.pauseCapture('muted');
    await h.c.resumeCapture('tap');
    assert.deepEqual(h.pauseIds, [pauseId(1), pauseId(2)]);
    assert.deepEqual(h.resumeBodies, [undefined, report('muted', T0 + 120_000, 2)]);
  });

  test('a pause that never began (already paused) makes no id', async () => {
    const h = await paused('manual');
    await h.c.pauseCapture('stalled');
    assert.equal(h.idsMade, 1);
  });
});

describe('14. the live feed: a pause where the last one was is the same gap (R9)', () => {
  test('no audio since the last pause: one gap, its first time, the new reason, not resumed', async () => {
    const h = await recording();
    h.now = T0 + 60_000;
    await h.c.pauseCapture('manual');
    h.now = T0 + 120_000;
    await h.c.resumeCapture('tap');
    h.now = T0 + 130_000;
    await h.c.pauseCapture('muted');
    assert.deepEqual(h.c.gaps(), [
      { at: 90, reason: 'muted', pausedAt: new Date(T0 + 60_000).toISOString(), resumeTo: 'recording' },
    ]);
    h.now = T0 + 200_000;
    await h.c.resumeCapture('tap');
    assert.deepEqual(
      h.c.gaps().map((g) => [g.at, g.pausedAt, g.resumedAt]),
      [[90, new Date(T0 + 60_000).toISOString(), new Date(T0 + 200_000).toISOString()]],
    );
  });

  test('audio since the last pause: a gap of its own', async () => {
    const h = await paused('manual');
    await h.c.resumeCapture('tap');
    h.bytes += BYTES_PER_SECOND;
    await h.c.pauseCapture('manual');
    assert.deepEqual(h.c.gaps().map((g) => g.at), [90, 91]);
  });
});

describe('starting', () => {
  test('a cause already in force when recording starts pauses at once', async () => {
    const h = harness();
    const recorder = await h.c.begin(h.uplink, 'mic-1');
    recorder.cause = 'muted';
    h.c.setPhase('roll_call');
    h.c.goLive();
    await flush();
    assert.equal(h.c.phase(), 'paused');
    assert.equal(h.c.gaps()[0].resumeTo, 'roll_call');
  });

  test('a new recording starts with no pause, no gaps and no banner', async () => {
    const h = await paused('muted');
    h.c.reset();
    assert.equal(h.c.pauseState(), null);
    assert.deepEqual(h.c.gaps(), []);
    assert.equal(h.events.continued.at(-1), null);
  });

  test('Continue asks for the same microphone as the start', async () => {
    const h = await paused('manual');
    await h.c.resumeCapture('tap');
    assert.deepEqual(h.deviceIds, ['mic-1', 'mic-1']);
  });
});
