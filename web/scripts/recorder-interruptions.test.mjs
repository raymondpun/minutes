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
 *       interruption, at once for an event (or at the start, for a track that
 *       is already muted) and for 'stalled' once two watchdog checks in a row
 *       have seen no frame and the last one was over 3 s ago: 3-4 s after the
 *       last frame, about 4 s at worst.
 *     onRestored(reason: InterruptionReason): void
 *       that cause has cleared by itself (unmute, the context running again).
 *     onVisibility(hidden: boolean): void
 *       the page was hidden or shown. A notice only (contract decision D2):
 *       hiding the page is not an interruption. On Android capture keeps
 *       working in the background; on iPhone a hidden page whose frames stop
 *       is reported as 'stalled' soon after it is visible again: the check
 *       then runs on a zero timer, after the worklet messages already waiting.
 *
 *   While interrupted the recorder passes nothing on through onAudio: a muted
 *   track's silence is not the meeting. The one exception is the worklet's
 *   first answer to the flush asked for at the interruption, which is audio
 *   from before it. Before resumeContext() lets frames through again, the
 *   worklet is told to 'drop' what it buffered meanwhile (contract R1), as
 *   { drop: epoch }. The worklet tags each post with its epoch, and only
 *   frames of the current one are passed on, however late a frame from
 *   before the drop arrives (contract R9).
 *
 * The watchdog must use setTimeout / setInterval and Date.now (faked here),
 * not performance.now. A module the recorder imports must be imported with
 * its .ts extension (allowImportingTsExtensions is on) or Node cannot load it.
 */
import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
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
  /** The worklet's source, as the recorder hands it to addModule(). */
  static workletSource = null;
  audioWorklet = {
    addModule: async (url) => {
      FakeContext.workletSource = await resolveObjectURL(url)?.text();
    },
  };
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
    /** Every message the recorder sent the worklet, in order. */
    this.posted = [];
    /**
     * The epoch the worklet is in: the last { drop } it was sent (contract
     * R9). The helpers below tag what they deliver with it.
     */
    this.epoch = 0;
    /** Called with each message the recorder sends, to answer it. */
    this.onPost = null;
    const node = this;
    this.port = {
      onmessage: null,
      postMessage(message) {
        node.posted.push(message);
        if (message && typeof message.drop === 'number') node.epoch = message.drop;
        node.onPost?.(message);
      },
    };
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
/** The next microphone track starts muted (a call already in progress). */
let nextTrackMuted = false;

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
        track.muted = nextTrackMuted;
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
    frame(value);
    mock.timers.tick(FRAME_MS);
  }
}

/** Time passing with no frames at all, as when the context is suspended. */
function silenceFor(ms) {
  mock.timers.tick(ms);
}

/**
 * The same, a few ms at a time, so each watchdog check reads the clock at its
 * own time (a single tick() runs every check due with Date at the end).
 * Returns the ms after which the first interruption was reported, or null.
 */
function silenceInSteps(ms, step = 10) {
  for (let t = step; t <= ms; t += step) {
    mock.timers.tick(step);
    if (interruptions().length) return t;
  }
  return null;
}

/**
 * One worklet post, as it arrives on the main thread, tagged with the epoch
 * it was captured in: by default the worklet's current one.
 */
function frame(value = 0.1, samples = FRAME_SAMPLES, epoch = FakeWorkletNode.last.epoch) {
  FakeWorkletNode.last.port.onmessage?.({ data: { frame: new Float32Array(samples).fill(value), epoch } });
}

/** The worklet's answer to 'flush': what it held below its post threshold. */
function flushAnswer(samples, epoch = FakeWorkletNode.last.epoch) {
  FakeWorkletNode.last.port.onmessage?.({ data: { flush: new Float32Array(samples).fill(0.1), epoch } });
}

/** onAudio sizes, in order, since `calls` was last cleared. */
const audioSent = () => calls.filter((c) => c.name === 'onAudio').map((c) => c.arg);

const record = (name) => (arg) =>
  calls.push({ name, arg: arg instanceof Error ? arg.message : arg instanceof ArrayBuffer ? `${arg.byteLength} bytes` : arg });

/** A recorder whose every callback is written down in `calls`. */
const startRecording = () =>
  startRecorder({
    onAudio: record('onAudio'),
    onLevel: () => {},
    onError: record('onError'),
    onInterrupted: record('onInterrupted'),
    onRestored: record('onRestored'),
    onVisibility: record('onVisibility'),
  });

beforeEach(async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
  fakeDocument.visibilityState = 'visible';
  fakeDocument.hidden = false;
  nextTrackMuted = false;
  calls = [];
  recorder = await startRecording();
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

  test('no frames for 3-4 seconds while recording (watchdog)', () => {
    // Nothing reports this: the worklet simply stops posting.
    silenceFor(2_000);
    assert.deepEqual(interruptions(), [], `after 2 s with no audio frames the recorder said: ${said()}`);
    silenceFor(2_000);
    assert.deepEqual(
      interruptions(),
      ['stalled'],
      `after 4 s with no audio frames the recorder said: ${said()}`,
    );
  });

  test('the watchdog reports a stall over 3 s and at most about 4 s after the last frame', () => {
    // The worst case: the last frame arrives just after a check, so it takes
    // two more checks to see none, and more to see over 3 s.
    silenceFor(1_000 - (Date.now() % 1_000) + 20);
    frame();
    const after = silenceInSteps(6_000);
    assert.deepEqual(interruptions(), ['stalled'], `the recorder said: ${said()}`);
    assert.ok(after > 3_000, `stalled ${after} ms after the last frame: 3 s had not passed`);
    assert.ok(after <= 4_000, `stalled ${after} ms after the last frame: later than 4 s`);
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
    // The check on coming back, and the watchdog's own, run as soon as the
    // timers due do, before any more time passes.
    mock.timers.tick(0);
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

  test('hidden and the frames stop, timers running: stalled 3-4 s after the last frame', () => {
    // beforeEach's last frame came 256 ms ago.
    setVisibility('hidden');
    const after = silenceInSteps(5_000);
    assert.deepEqual(interruptions(), ['stalled'], `5 s hidden with no frames, the recorder said: ${said()}`);
    assert.ok(after + 256 > 3_000, `stalled ${after + 256} ms after the last frame: 3 s had not passed`);
    assert.ok(after + 256 <= 4_000, `stalled ${after + 256} ms after the last frame: later than 4 s`);
  });

  test('coming back runs a check of its own, before the next watchdog check is due', () => {
    // Hidden, frames stopped, timers running: the watchdog has looked twice
    // and seen nothing, and the page comes back over 3 s after the last frame
    // but before its next look.
    setVisibility('hidden');
    silenceInSteps(2_850, 50);
    assert.deepEqual(interruptions(), [], `still hidden, the recorder said: ${said()}`);
    setVisibility('visible');
    mock.timers.tick(0);
    assert.deepEqual(
      interruptions(),
      ['stalled'],
      `visible again 3.1 s after the last frame, the recorder said: ${said()}`,
    );
  });

  test('frames already waiting when the page comes back are handled before that check', () => {
    // As above, the watchdog has twice seen nothing and the last frame it
    // saw is over 3 s old, but the worklet's posts were only held up: they
    // are queued behind the visibilitychange event and arrive just after it.
    setVisibility('hidden');
    silenceInSteps(2_850, 50);
    setVisibility('visible');
    frame();
    mock.timers.tick(0);
    audioFor(1_000);
    assert.deepEqual(
      interruptions(),
      [],
      `visible again with frames waiting, the recorder said: ${said()}`,
    );
  });

  test('the same after timers were frozen while hidden (iPhone)', () => {
    setVisibility('hidden');
    mock.timers.setTime(Date.now() + 10_000);
    setVisibility('visible');
    audioFor(1_000);
    assert.deepEqual(
      interruptions(),
      [],
      `visible again after a freeze, with frames waiting, the recorder said: ${said()}`,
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
    const { posted } = FakeWorkletNode.last;
    track.mute();
    assert.deepEqual(posted, ['flush']);
    calls = calls.filter((c) => c.name !== 'onAudio');
    flushAnswer(1000);
    frame(0, FRAME_SAMPLES * 8);
    assert.deepEqual(
      calls.filter((c) => c.name === 'onAudio').map((c) => c.arg),
      ['2000 bytes'],
      `after the tail and later frames the recorder said: ${said()}`,
    );
  });
});

// Contract revision 2, R1: what the worklet holds after an interruption was
// captured after it, and a meeting that ended paused must not grow a tail of
// it.
describe('nothing captured after an interruption is passed on before the resume', () => {
  test('only the first flush answer is passed on; later ones are dropped', () => {
    track.mute();
    calls = [];
    flushAnswer(1000);
    flushAnswer(600);
    flushAnswer(400);
    assert.deepEqual(audioSent(), ['2000 bytes'], `after three flush answers the recorder said: ${said()}`);
  });

  test('a flush answer after a second cause is still dropped', () => {
    track.mute();
    flushAnswer(1000);
    calls = [];
    FakeContext.last.setState('suspended');
    flushAnswer(600);
    assert.deepEqual(audioSent(), [], `after the second cause's flush answer the recorder said: ${said()}`);
  });

  test('stop() does not ask for the tail while the gate is shut', async () => {
    const { posted } = FakeWorkletNode.last;
    track.mute();
    flushAnswer(1000);
    calls = [];
    const stopping = recorder.stop();
    mock.timers.tick(100);
    await stopping;
    assert.deepEqual(posted, ['flush'], 'stop() asked the worklet for more after the interruption');
    assert.deepEqual(audioSent(), [], `stopping while interrupted, the recorder said: ${said()}`);
  });

  test("stop() still lets the interruption's own tail arrive", async () => {
    track.mute();
    calls = [];
    const stopping = recorder.stop();
    flushAnswer(1000);
    mock.timers.tick(100);
    await stopping;
    assert.deepEqual(audioSent(), ['2000 bytes'], `stopping while the tail was on its way, the recorder said: ${said()}`);
  });

  test('stop() with nothing wrong asks for the tail and passes it on', async () => {
    const { posted } = FakeWorkletNode.last;
    FakeWorkletNode.last.onPost = (message) => {
      if (message === 'flush') flushAnswer(500);
    };
    calls = [];
    const stopping = recorder.stop();
    mock.timers.tick(100);
    await stopping;
    assert.deepEqual(posted, ['flush']);
    // The partial second the frames left (1152 samples) and the 500 of the tail.
    assert.deepEqual(audioSent(), [`${(1152 + 500) * 2} bytes`], `stopping, the recorder said: ${said()}`);
  });

  test("the worklet is told to 'drop' before frames are let through again", async () => {
    const { posted } = FakeWorkletNode.last;
    FakeWorkletNode.last.onPost = (message) => {
      // A frame and a flush answer the worklet sent before it read the drop:
      // they arrive while the gate is still shut.
      if (message?.drop !== undefined) {
        frame(0.1, FRAME_SAMPLES, 0);
        flushAnswer(700, 0);
      }
    };
    track.mute();
    flushAnswer(1000);
    track.unmute();
    calls = [];
    assert.equal(await recorder.resumeContext(), true);
    assert.deepEqual(posted, ['flush', { drop: 1 }]);
    assert.deepEqual(audioSent(), [], `while the worklet dropped its buffer, the recorder said: ${said()}`);
    audioFor(2_000);
    assert.ok(audioSent().length >= 1, `after the resume the recorder said: ${said()}`);
  });

  // Contract R9. A port delivers in order, but the main thread can open the
  // gate before it has handled frames the worklet posted before it read the
  // drop: they arrive after the gate opens, and are still not the meeting.
  test('frames from before the drop that arrive after the gate opens are not passed on', async () => {
    track.mute();
    flushAnswer(1000);
    track.unmute();
    assert.equal(await recorder.resumeContext(), true);
    assert.deepEqual(FakeWorkletNode.last.posted.at(-1), { drop: 1 });
    calls = [];
    // Two seconds the worklet captured while the gate was shut, still on their way.
    for (let i = 0; i < 8; i++) frame(0.1, FRAME_SAMPLES, 0);
    assert.deepEqual(audioSent(), [], `frames from before the drop reached onAudio: ${said()}`);
    // Then the frames captured after it.
    for (let i = 0; i < 8; i++) frame(0.1, FRAME_SAMPLES, 1);
    assert.deepEqual(audioSent(), ['32000 bytes', '32000 bytes'], `after the drop the recorder said: ${said()}`);
  });

  test('each resume starts a new epoch, and frames of the one before are not passed on', async () => {
    track.mute();
    track.unmute();
    assert.equal(await recorder.resumeContext(), true);
    FakeContext.last.setState('suspended');
    assert.equal(await recorder.resumeContext(), true);
    assert.deepEqual(
      FakeWorkletNode.last.posted.filter((m) => m !== 'flush'),
      [{ drop: 1 }, { drop: 2 }],
    );
    calls = [];
    for (let i = 0; i < 8; i++) frame(0.1, FRAME_SAMPLES, 1);
    assert.deepEqual(audioSent(), [], `frames from the epoch before reached onAudio: ${said()}`);
    for (let i = 0; i < 4; i++) frame(0.1, FRAME_SAMPLES, 2);
    assert.deepEqual(audioSent(), ['32000 bytes']);
  });

  test("the interruption's own tail, arriving after the resume, is still passed on, ahead of the new frames", async () => {
    track.mute();
    track.unmute();
    assert.equal(await recorder.resumeContext(), true);
    calls = [];
    flushAnswer(1000, 0);
    frame(0.1, FRAME_SAMPLES * 4, 1);
    assert.deepEqual(audioSent(), ['2000 bytes', '32000 bytes'], `after the resume the recorder said: ${said()}`);
  });

  test('from the interruption to the resume, only the audio from before it reaches onAudio', async () => {
    // beforeEach left 1152 samples short of a whole second.
    track.mute();
    flushAnswer(1000);
    audioFor(3_000, 0);
    flushAnswer(900);
    track.unmute();
    audioFor(3_000);
    flushAnswer(800);
    assert.deepEqual(
      audioSent(),
      [`${1152 * 2} bytes`, '2000 bytes'],
      `between the interruption and the resume the recorder said: ${said()}`,
    );
    assert.equal(await recorder.resumeContext(), true);
    calls = [];
    audioFor(3_000);
    assert.ok(audioSent().length >= 2, `after the resume the recorder said: ${said()}`);
  });
});

describe('a track that is muted before recording starts', () => {
  test('is reported at once, and nothing it renders is passed on', async () => {
    const first = recorder.stop();
    mock.timers.tick(100);
    await first;
    nextTrackMuted = true;
    calls = [];
    recorder = await startRecording();
    assert.deepEqual(interruptions(), ['muted'], `starting on a muted track the recorder said: ${said()}`);
    assert.equal(recorder.interruption(), 'muted');
    audioFor(3_000, 0);
    assert.deepEqual(audioSent(), [], `on a muted track the recorder said: ${said()}`);
    assert.equal(await recorder.resumeContext(), false);
    track.unmute();
    assert.deepEqual(restorations(), ['muted']);
    assert.equal(await recorder.resumeContext(), true);
  });

  test('a track that is not muted is not reported', () => {
    assert.deepEqual(interruptions(), [], `starting on a live track the recorder said: ${said()}`);
  });
});

/**
 * Stop the recorder beforeEach started and start another, keeping the
 * watchdog's check so a test can run it itself. A browser runs a late timer
 * once, where node's fake timers run every interval missed: calling the check
 * by hand is how a single late check is shown.
 */
async function startWithWatchdogInHand() {
  const first = recorder.stop();
  mock.timers.tick(100);
  await first;
  const fakeSetInterval = globalThis.setInterval;
  let check = null;
  globalThis.setInterval = (fn, ms) => {
    check = fn;
    return fakeSetInterval(fn, ms);
  };
  try {
    recorder = await startRecording();
  } finally {
    globalThis.setInterval = fakeSetInterval;
  }
  calls = [];
  return check;
}

describe('the watchdog needs two checks in a row with no frame', () => {
  test('one late check after a held-up main thread is not a stall; the frames queued behind it carry on', async () => {
    const check = await startWithWatchdogInHand();
    frame();
    check();
    // Ten seconds with the main thread held up: no timer runs, and the
    // worklet's posts queue. The late check runs before them.
    mock.timers.setTime(Date.now() + 10_000);
    check();
    assert.deepEqual(interruptions(), [], `after one late check the recorder said: ${said()}`);
    frame();
    check();
    check();
    assert.deepEqual(interruptions(), [], `with frames flowing again the recorder said: ${said()}`);
  });

  test('a second check in a row with still no frame, over 3 s after the last: stalled', async () => {
    const check = await startWithWatchdogInHand();
    frame();
    check();
    mock.timers.setTime(Date.now() + 10_000);
    check();
    assert.deepEqual(interruptions(), []);
    check();
    assert.deepEqual(interruptions(), ['stalled'], `after two checks with no frame the recorder said: ${said()}`);
  });
});

/**
 * The worklet's own code, run with a fake AudioWorkletProcessor: the source
 * the recorder handed to addModule().
 */
function loadWorklet() {
  let Processor = null;
  class AudioWorkletProcessor {
    constructor() {
      this.port = {
        posted: [],
        onmessage: null,
        postMessage(message) {
          this.posted.push(message);
        },
      };
    }
  }
  new Function('AudioWorkletProcessor', 'registerProcessor', FakeContext.workletSource)(
    AudioWorkletProcessor,
    (_name, cls) => {
      Processor = cls;
    },
  );
  return new Processor();
}

/** `n` render quanta of 128 samples through the worklet. */
function render(worklet, n) {
  for (let i = 0; i < n; i++) worklet.process([[new Float32Array(128).fill(0.1)]]);
}

describe('the worklet', () => {
  test("answers 'flush' with what it holds below its post threshold", () => {
    const worklet = loadWorklet();
    render(worklet, 10);
    assert.deepEqual(worklet.port.posted, []);
    worklet.port.onmessage({ data: 'flush' });
    assert.equal(worklet.port.posted.length, 1);
    assert.equal(worklet.port.posted[0].flush.length, 1280);
  });

  test("throws away what it holds on 'drop': nothing to flush, and the next post starts afresh", () => {
    const worklet = loadWorklet();
    render(worklet, 10);
    worklet.port.onmessage({ data: { drop: 1 } });
    worklet.port.onmessage({ data: 'flush' });
    assert.deepEqual(worklet.port.posted, [], "after 'drop', 'flush' found something");
    // 31 quanta is 3968 samples: below the threshold unless the dropped
    // 1280 were still held.
    render(worklet, 31);
    assert.deepEqual(worklet.port.posted, [], "after 'drop', the held samples counted toward a post");
    render(worklet, 1);
    assert.equal(worklet.port.posted.length, 1);
    assert.equal(worklet.port.posted[0].frame.length, 4096);
  });

  test('tags every frame and flush answer with its epoch, which a drop sets', () => {
    const worklet = loadWorklet();
    render(worklet, 32);
    render(worklet, 10);
    worklet.port.onmessage({ data: 'flush' });
    worklet.port.onmessage({ data: { drop: 3 } });
    render(worklet, 32);
    render(worklet, 10);
    worklet.port.onmessage({ data: 'flush' });
    assert.deepEqual(
      worklet.port.posted.map((m) => [m.frame ? 'frame' : 'flush', (m.frame ?? m.flush).length, m.epoch]),
      [
        ['frame', 4096, 0],
        ['flush', 1280, 0],
        ['frame', 4096, 3],
        ['flush', 1280, 3],
      ],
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
