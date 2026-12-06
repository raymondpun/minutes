/**
 * A recording must notice when capture stops (#27).
 *
 *   node web/scripts/recorder-interruptions.test.mjs
 *
 * Drives the real web/src/lib/recorder.ts under plain Node (type stripping, no
 * test runner dependency) with fake browser objects: a microphone track that
 * fires mute / unmute / ended, an AudioContext whose state changes, a page
 * that goes hidden, and the AudioWorklet's frames, sent by hand. Timers and
 * Date are node:test's fakes, so the watchdog is driven without waiting.
 *
 * The contract the recorder is expected to meet (the fix adds it):
 *
 *   type InterruptionReason =
 *     'ended' | 'muted' | 'suspended' | 'interrupted' | 'stalled';
 *
 *   RecorderCallbacks gains
 *     onInterrupted(reason: InterruptionReason): void
 *       capture has stopped, or what arrives is not the room. Called once per
 *       interruption, at once for an event and after ~3 s without a frame for
 *       'stalled'.
 *     onRestored(reason: InterruptionReason): void
 *       that cause has cleared by itself (unmute, the context running again).
 *     onVisibility(hidden: boolean): void
 *       the page was hidden or shown. A notice only (contract decision D2):
 *       hiding the page is not an interruption. On Android capture keeps
 *       working in the background; on iPhone a hidden page whose frames stop
 *       is reported as 'stalled', at the latest when it is visible again.
 *
 *   While interrupted the recorder passes nothing on through onAudio: a muted
 *   track's silence is not the meeting.
 *
 * The watchdog must use setTimeout / setInterval and Date.now (faked here),
 * not performance.now. A module the recorder imports must be imported with
 * its .ts extension (allowImportingTsExtensions is on) or Node cannot load it.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';

/* ------------------------------------------------------------- fakes --- */

/** Dispatches the event and calls the matching on<type> property, as a browser does. */
function fire(target, type) {
  target.dispatchEvent(new Event(type));
}

class FakeTarget extends EventTarget {
  dispatchEvent(event) {
    const result = super.dispatchEvent(event);
    const handler = this[`on${event.type}`];
    if (typeof handler === 'function') handler.call(this, event);
    return result;
  }
}

class FakeTrack extends FakeTarget {
  kind = 'audio';
  label = 'Fake microphone';
  readyState = 'live';
  muted = false;
  enabled = true;
  stop() {
    // A track stopped by the page does not fire 'ended'.
    this.readyState = 'ended';
  }
  /** The OS took the mic (a call): the track ends by itself. */
  endByOS() {
    this.readyState = 'ended';
    fire(this, 'ended');
  }
  mute() {
    this.muted = true;
    fire(this, 'mute');
  }
  unmute() {
    this.muted = false;
    fire(this, 'unmute');
  }
}

class FakeContext extends FakeTarget {
  static last = null;
  state = 'running';
  sampleRate = 16_000;
  audioWorklet = { addModule: async () => {} };
  constructor() {
    super();
    FakeContext.last = this;
  }
  createMediaStreamSource() {
    return { connect() {}, disconnect() {} };
  }
  async resume() {
    this.setState('running');
  }
  async suspend() {
    this.setState('suspended');
  }
  async close() {
    this.state = 'closed';
  }
  setState(state) {
    if (this.state === state) return;
    this.state = state;
    fire(this, 'statechange');
  }
}

class FakeWorkletNode {
  static last = null;
  constructor() {
    this.port = { onmessage: null, postMessage() {} };
    FakeWorkletNode.last = this;
  }
  connect() {}
  disconnect() {}
}

const fakeDocument = new FakeTarget();
fakeDocument.visibilityState = 'visible';
fakeDocument.hidden = false;

function setVisibility(state) {
  fakeDocument.visibilityState = state;
  fakeDocument.hidden = state === 'hidden';
  fire(fakeDocument, 'visibilitychange');
}

let track;

globalThis.window = globalThis;
globalThis.AudioContext = FakeContext;
globalThis.AudioWorkletNode = FakeWorkletNode;
globalThis.document = fakeDocument;
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: {
    userAgent: 'node',
    mediaDevices: {
      async getUserMedia() {
        track = new FakeTrack();
        return { getAudioTracks: () => [track], getTracks: () => [track] };
      },
    },
  },
});

const { startRecorder } = await import('../src/lib/recorder.ts');

/* ----------------------------------------------------------- harness --- */

/** One worklet post: 4096 samples at 16 kHz is 256 ms of audio. */
const FRAME_SAMPLES = 4096;
const FRAME_MS = (FRAME_SAMPLES / 16_000) * 1000;

let calls;
let recorder;

/** What the recorder told the app, in order. */
function said() {
  return calls.length
    ? calls.map((c) => `${c.name}(${c.arg})`).join(', ')
    : 'nothing';
}

const interruptions = () => calls.filter((c) => c.name === 'onInterrupted').map((c) => c.arg);
const restorations = () => calls.filter((c) => c.name === 'onRestored').map((c) => c.arg);
const visibility = () => calls.filter((c) => c.name === 'onVisibility').map((c) => c.arg);
const secondsSent = () => calls.filter((c) => c.name === 'onAudio').length;

/** Frames arriving from the worklet in real time, the clock moving with them. */
function audioFor(ms, value = 0.1) {
  const frames = Math.round(ms / FRAME_MS);
  for (let i = 0; i < frames; i++) {
    const samples = new Float32Array(FRAME_SAMPLES).fill(value);
    FakeWorkletNode.last.port.onmessage?.({ data: samples });
    mock.timers.tick(FRAME_MS);
  }
}

/** Time passing with no frames at all, as when the context is suspended. */
function silenceFor(ms) {
  mock.timers.tick(ms);
}

beforeEach(async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
  fakeDocument.visibilityState = 'visible';
  fakeDocument.hidden = false;
  calls = [];
  const record = (name) => (arg) =>
    calls.push({ name, arg: arg instanceof Error ? arg.message : arg instanceof ArrayBuffer ? `${arg.byteLength} bytes` : arg });
  recorder = await startRecorder({
    onAudio: record('onAudio'),
    onLevel: () => {},
    onError: record('onError'),
    onInterrupted: record('onInterrupted'),
    onRestored: record('onRestored'),
    onVisibility: record('onVisibility'),
  });
  // A few seconds of a normal meeting first.
  audioFor(3_000);
  calls = calls.filter((c) => c.name !== 'onAudio');
});

afterEach(async () => {
  const stopping = recorder.stop();
  mock.timers.tick(100);
  await stopping;
  mock.timers.reset();
});

/* ------------------------------------------------------------- tests --- */

describe('the recorder notices each way capture can stop', () => {
  test('the microphone track ends (the OS took the mic)', () => {
    track.endByOS();
    assert.deepEqual(
      interruptions(),
      ['ended'],
      `after the track's 'ended' the recorder said: ${said()}`,
    );
  });

  test('the microphone track is muted (Android during a call)', () => {
    track.mute();
    assert.deepEqual(
      interruptions(),
      ['muted'],
      `after the track's 'mute' the recorder said: ${said()}`,
    );
  });

  test('the audio context is suspended (iPhone during a call)', () => {
    FakeContext.last.setState('suspended');
    assert.deepEqual(
      interruptions(),
      ['suspended'],
      `after the context went 'suspended' the recorder said: ${said()}`,
    );
  });

  test("the audio context is 'interrupted' (Safari's own state for a call)", () => {
    FakeContext.last.setState('interrupted');
    assert.deepEqual(
      interruptions(),
      ['interrupted'],
      `after the context went 'interrupted' the recorder said: ${said()}`,
    );
  });

  test('no frames for about 3 seconds while recording (watchdog)', () => {
    // Nothing reports this: the worklet simply stops posting.
    silenceFor(4_000);
    assert.deepEqual(
      interruptions(),
      ['stalled'],
      `after 4 s with no audio frames the recorder said: ${said()}`,
    );
  });

  test('a normal meeting is not reported as interrupted', () => {
    audioFor(20_000);
    assert.deepEqual(interruptions(), [], `with audio flowing the recorder said: ${said()}`);
  });
});

// Contract decision D2: the page going hidden is a notice, not a pause. What
// matters is whether audio keeps arriving.
describe('the page going hidden', () => {
  test('hidden with audio still arriving (Android in the background) records on', () => {
    setVisibility('hidden');
    audioFor(5_000);
    assert.deepEqual(
      interruptions(),
      [],
      `hidden with frames arriving, the recorder said: ${said()}`,
    );
    assert.ok(
      secondsSent() >= 4,
      `hidden with 5 s of frames arriving, only ${secondsSent()} second(s) reached onAudio`,
    );
    assert.deepEqual(visibility(), [true], `on hiding, the recorder said: ${said()}`);

    setVisibility('visible');
    assert.deepEqual(
      interruptions(),
      [],
      `visible again after frames kept arriving, the recorder said: ${said()}`,
    );
    assert.deepEqual(visibility(), [true, false], `on showing, the recorder said: ${said()}`);
  });

  test('hidden and the frames stop, timers frozen (iPhone): stalled on coming back', () => {
    setVisibility('hidden');
    // Ten seconds pass with no frames and no timer running.
    mock.timers.setTime(Date.now() + 10_000);
    setVisibility('visible');
    assert.deepEqual(
      interruptions(),
      ['stalled'],
      `visible again after 10 s hidden with no frames, the recorder said: ${said()}`,
    );
    calls = calls.filter((c) => c.name !== 'onAudio');
    audioFor(2_000);
    assert.equal(
      secondsSent(),
      0,
      `after 'stalled', ${secondsSent()} second(s) of later frames went to onAudio`,
    );
  });

  test('hidden and the frames stop, timers running: stalled after about 3 s', () => {
    setVisibility('hidden');
    silenceFor(2_000);
    assert.deepEqual(interruptions(), [], `2 s hidden with no frames, the recorder said: ${said()}`);
    silenceFor(2_000);
    assert.deepEqual(
      interruptions(),
      ['stalled'],
      `4 s hidden with no frames, the recorder said: ${said()}`,
    );
  });
});

describe('the gap is not filled with silence', () => {
  test("a muted track's silence is not sent on as the meeting", () => {
    track.mute();
    calls = calls.filter((c) => c.name !== 'onAudio');
    // A muted track renders zeros, and the worklet keeps posting them.
    audioFor(5_000, 0);
    const sent = calls.filter((c) => c.name === 'onAudio').length;
    assert.equal(
      sent,
      0,
      `while muted, ${sent} second(s) of the track's silence went to onAudio as meeting audio`,
    );
  });
});

describe('the recorder says when the cause clears', () => {
  test('unmute after mute', () => {
    track.mute();
    track.unmute();
    assert.deepEqual(
      restorations(),
      ['muted'],
      `after 'mute' then 'unmute' the recorder said: ${said()}`,
    );
  });

  test('the context running again after suspended', () => {
    FakeContext.last.setState('suspended');
    FakeContext.last.setState('running');
    assert.deepEqual(
      restorations(),
      ['suspended'],
      `after 'suspended' then 'running' the recorder said: ${said()}`,
    );
  });
});

describe('continuing after an interruption', () => {
  test('nothing flows when the cause clears until resumeContext() says so', async () => {
    FakeContext.last.setState('suspended');
    FakeContext.last.setState('running');
    calls = calls.filter((c) => c.name !== 'onAudio');
    audioFor(3_000);
    assert.equal(secondsSent(), 0, `before resumeContext(), ${secondsSent()} second(s) went to onAudio`);

    assert.equal(await recorder.resumeContext(), true);
    audioFor(3_000);
    assert.ok(secondsSent() >= 2, `after resumeContext(), only ${secondsSent()} second(s) went to onAudio`);
  });

  test('resumeContext() resumes a suspended context itself (the one tap)', async () => {
    FakeContext.last.setState('suspended');
    assert.equal(await recorder.resumeContext(), true);
    assert.equal(recorder.contextState(), 'running');
    assert.deepEqual(restorations(), ['suspended']);
    assert.equal(recorder.interruption(), null);
  });

  test('resumeContext() refuses while the track is still muted, and succeeds once unmuted', async () => {
    track.mute();
    assert.equal(await recorder.resumeContext(), false);
    assert.equal(recorder.interruption(), 'muted');
    track.unmute();
    assert.equal(await recorder.resumeContext(), true);
  });

  test('resumeContext() refuses after the track ended: a new recorder is needed', async () => {
    track.endByOS();
    assert.equal(await recorder.resumeContext(), false);
    assert.equal(recorder.interruption(), 'ended');
  });

  test('the watchdog stays quiet while interrupted, and restarts its count on continuing', async () => {
    track.mute();
    silenceFor(10_000);
    assert.deepEqual(interruptions(), ['muted'], `while muted the recorder said: ${said()}`);
    track.unmute();
    assert.equal(await recorder.resumeContext(), true);
    silenceFor(2_000);
    assert.deepEqual(interruptions(), ['muted'], `2 s after continuing the recorder said: ${said()}`);
    silenceFor(2_000);
    assert.deepEqual(interruptions(), ['muted', 'stalled']);
  });
});

describe('everything captured before an interruption is passed on', () => {
  test('the partial second goes to onAudio before onInterrupted', () => {
    // beforeEach left 3 s of frames: 12 x 4096 samples, 1152 short of a whole second.
    track.mute();
    assert.deepEqual(
      calls.map((c) => c.name),
      ['onAudio', 'onInterrupted'],
      `at the mute the recorder said: ${said()}`,
    );
    assert.equal(calls[0].arg, `${(12 * 4096 - 3 * 16_000) * 2} bytes`);
  });

  test("the worklet's tail is asked for, and passed on although later frames are not", () => {
    const posted = [];
    FakeWorkletNode.last.port.postMessage = (message) => posted.push(message);
    track.mute();
    assert.deepEqual(posted, ['flush']);
    calls = calls.filter((c) => c.name !== 'onAudio');
    FakeWorkletNode.last.port.onmessage?.({ data: { flush: new Float32Array(1000).fill(0.1) } });
    FakeWorkletNode.last.port.onmessage?.({ data: new Float32Array(FRAME_SAMPLES * 8) });
    assert.deepEqual(
      calls.filter((c) => c.name === 'onAudio').map((c) => c.arg),
      ['2000 bytes'],
      `after the tail and later frames the recorder said: ${said()}`,
    );
  });
});

describe('stop() leaves nothing behind', () => {
  test('no events, no watchdog and no visibility notices after stop', async () => {
    const stopping = recorder.stop();
    mock.timers.tick(100);
    await stopping;
    calls = [];
    track.mute();
    FakeContext.last.setState('suspended');
    setVisibility('hidden');
    setVisibility('visible');
    silenceFor(10_000);
    assert.deepEqual(calls, [], `after stop() the recorder said: ${said()}`);
  });
});
