/**
 * Microphone capture for a phone sitting on a meeting table.
 *
 * Why raw PCM over an AudioWorklet rather than MediaRecorder:
 *
 *   MediaRecorder's timeslice chunks after the first are container fragments
 *   with no header. Sending fragment 7 to a transcription API on its own does
 *   not decode. Stopping and restarting the recorder every 20s produces valid
 *   files but drops audio at every seam, and 270 seams in a 90 minute meeting
 *   is 270 chances to lose the word that mattered.
 *
 *   Raw PCM has neither problem: it concatenates by appending, and any slice of
 *   it is valid audio. The server keeps the master copy, so the phone holds
 *   almost nothing in memory and a browser crash mid-meeting costs seconds
 *   rather than everything.
 *
 * Works identically on iOS Safari and Android Chrome -- there is no codec to
 * negotiate, which is the other half of why MediaRecorder is not used here.
 *
 * Interruptions (#27). A phone call takes the microphone, and each browser
 * says so differently: Android mutes the track, iPhone suspends the audio
 * context (Safari's own state for it is 'interrupted'), the OS can end the
 * track outright, and sometimes the frames simply stop. Each of these is
 * reported once through onInterrupted. From then on nothing more is passed to
 * onAudio -- a muted track's silence is not the meeting -- until the app calls
 * resumeContext(), so the app decides when recording continues. The one
 * exception is the worklet's answer to the flush asked for at the
 * interruption: audio captured before it. Only that first answer is passed
 * on, and before the gate opens again the worklet is told to drop what it
 * buffered meanwhile and start a new epoch. Frames from an older epoch, posted
 * before the worklet read that and still on their way, are not passed on.
 *
 * The page going hidden is only a notice (onVisibility). On Android capture
 * keeps working in the background; on iPhone a hidden page whose capture stops
 * is caught by the context's state, the track's mute or the watchdog, which
 * also checks as soon as the page is visible again (timers may not have run
 * while it was hidden), once the worklet messages already waiting have been
 * handled.
 *
 * This module is loaded by plain Node in web/scripts (type stripping): any
 * import must carry its .ts extension, and only erasable syntax is allowed.
 */

import type { InterruptionReason } from '../types.ts';

export type { InterruptionReason };

const TARGET_SAMPLE_RATE = 16_000;

/** Post ~1s of audio at a time: small enough to feel live, large enough to be cheap. */
const EMIT_SAMPLES = TARGET_SAMPLE_RATE;

/**
 * No frame for longer than this while recording means capture has stopped,
 * once at least two checks in a row have seen no frame. With the watchdog
 * looking every second that is reported 3-4 s after the last frame.
 */
const STALL_MS = 3_000;
/** How often the watchdog looks. */
const WATCHDOG_MS = 1_000;
/** Checks in a row that must see no frame before a stall is reported. */
const QUIET_CHECKS = 2;
/** How long resumeContext() waits for the context, which can hang on iPhone mid-call. */
const RESUME_TIMEOUT_MS = 2_000;

const WORKLET_SOURCE = `
class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = [];
    this.count = 0;
    // Post roughly every 4096 samples rather than every 128-sample render
    // quantum, or we spend the meeting doing postMessage.
    this.threshold = 4096;
    // Up to 4095 samples sit here below the threshold. On stop that is a
    // quarter of a second of audio -- the last word of the meeting, and again
    // at every pause -- so the main thread can ask for it before tearing down.
    // That answer is wrapped as { flush }, so it is passed on even while the
    // main thread is dropping frames after an interruption.
    // { drop: epoch } throws away what was buffered while the main thread was
    // dropping frames, and starts a new epoch. Every post carries the epoch
    // it was captured in, so the main thread can tell frames from before the
    // drop, already on their way, from those after it.
    this.epoch = 0;
    this.port.onmessage = (e) => {
      if (e.data === 'flush') {
        const merged = this.take();
        if (merged) this.port.postMessage({ flush: merged, epoch: this.epoch }, [merged.buffer]);
      } else if (e.data && typeof e.data.drop === 'number') {
        this.buffer = [];
        this.count = 0;
        this.epoch = e.data.drop;
      }
    };
  }
  take() {
    if (!this.count) return null;
    const merged = new Float32Array(this.count);
    let offset = 0;
    for (const b of this.buffer) { merged.set(b, offset); offset += b.length; }
    this.buffer = [];
    this.count = 0;
    return merged;
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel && channel.length) {
      this.buffer.push(new Float32Array(channel));
      this.count += channel.length;
      if (this.count >= this.threshold) {
        const merged = this.take();
        this.port.postMessage({ frame: merged, epoch: this.epoch }, [merged.buffer]);
      }
    }
    return true;
  }
}
registerProcessor('capture-processor', CaptureProcessor);
`;

/**
 * What the worklet posts: about a quarter of a second of audio, or its answer
 * to 'flush'. Each carries the epoch it was captured in (see 'drop').
 */
type WorkletPost =
  | { frame: Float32Array; epoch: number }
  | { flush: Float32Array; epoch: number };

export interface RecorderCallbacks {
  /** Called with ~1s of 16 kHz mono little-endian 16-bit PCM. */
  onAudio: (pcm: ArrayBuffer) => void;
  /** 0..1, for the level meter. Fires ~10x/second. */
  onLevel: (level: number) => void;
  onError: (error: Error) => void;
  /**
   * Capture has stopped, or what arrives is not the room. Once per cause: at
   * once for an event, 3-4 s after the last frame for 'stalled'. Everything
   * captured before it has already gone to onAudio.
   */
  onInterrupted: (reason: InterruptionReason) => void;
  /**
   * That cause has cleared by itself (unmute, the context running again).
   * Audio still does not flow until resumeContext() succeeds.
   */
  onRestored: (reason: InterruptionReason) => void;
  /** The page was hidden or shown. A notice only: capture carries on. */
  onVisibility?: (hidden: boolean) => void;
  /** Every raw event, in words, for the ?debug=1 log. No audio, no text. */
  onEvent?: (event: string) => void;
}

export interface RecorderHandle {
  /** Pass on what is still held, then release the mic and the context. */
  stop: () => Promise<void>;
  /**
   * After an interruption: resume the context if needed and, if the mic is
   * live, unmuted and running, let audio flow again. False means it cannot,
   * and the caller starts a new recorder instead.
   */
  resumeContext: () => Promise<boolean>;
  /** The first cause still in force, or null when none is. */
  interruption: () => InterruptionReason | null;
  /** The context's state as the browser reports it, including Safari's 'interrupted'. */
  contextState: () => string;
  /** Actual hardware sample rate, useful when diagnosing a bad recording. */
  sampleRate: number;
  deviceLabel: string;
}

export async function startRecorder(
  callbacks: RecorderCallbacks,
  deviceId?: string,
): Promise<RecorderHandle> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error(
      'This browser cannot access the microphone. On iPhone you must use Safari, and the page must be served over HTTPS.',
    );
  }

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
      channelCount: 1,
      // These defaults are tuned for one person on a phone call, and they work
      // against us here. Echo cancellation has nothing to cancel with no
      // speaker playing, and noise suppression treats the quiet person at the
      // far end of the table as noise. Gain control genuinely helps pull in
      // distant voices, so that one stays on.
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: true,
    },
    video: false,
  });

  const track = stream.getAudioTracks()[0];
  const deviceLabel = track?.label || 'Default microphone';

  // Everything from here can throw -- the AudioContext constructor, resume()
  // rejecting on iOS, addModule() being blocked by a CSP. Without this the
  // microphone stays live with no recorder attached to it: the phone's
  // recording indicator on, nothing being captured, and the retry failing with
  // "the microphone is in use by another app" pointing at an app that is us.
  let context: AudioContext | undefined;
  try {
    return await setUp();
  } catch (err) {
    for (const t of stream.getTracks()) t.stop();
    await context?.close().catch(() => {});
    throw err;
  }

  async function setUp(): Promise<RecorderHandle> {

  // Ask for 16 kHz directly -- most browsers honour it and skip the resample.
  const AudioCtor: typeof AudioContext =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;

  try {
    context = new AudioCtor({ sampleRate: TARGET_SAMPLE_RATE });
  } catch {
    context = new AudioCtor();
  }
  const ctx = context;

  // iOS starts contexts suspended until a user gesture has been handled.
  if (ctx.state === 'suspended') await ctx.resume();

  const workletUrl = URL.createObjectURL(
    new Blob([WORKLET_SOURCE], { type: 'application/javascript' }),
  );

  try {
    await ctx.audioWorklet.addModule(workletUrl);
  } finally {
    URL.revokeObjectURL(workletUrl);
  }

  const source = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, 'capture-processor', {
    numberOfInputs: 1,
    numberOfOutputs: 0,
    channelCount: 1,
  });

  const inputRate = ctx.sampleRate;
  const needsResample = Math.abs(inputRate - TARGET_SAMPLE_RATE) > 1;

  let carry = new Float32Array(0);
  /** Input samples left over between blocks, so the resampler keeps its phase. */
  let inputCarry = new Float32Array(0);
  let levelCounter = 0;

  let stopped = false;
  /** The causes in force now. 'ended' and 'stalled' never clear by themselves. */
  const causes = new Set<InterruptionReason>();
  /** Shut at the first interruption, opened again only by resumeContext(). */
  let gateShut = false;
  /**
   * The gate shut and the worklet was asked for its tail, which has not come
   * yet. Only that one answer is passed on while the gate is shut: it is audio
   * captured before the interruption. Any later one is not.
   */
  let tailAwaited = false;
  /**
   * Bumped each time the gate opens again, and sent to the worklet with
   * 'drop'. Only frames carrying it are passed on: one with an older epoch
   * was captured while the gate was shut, and posted before the worklet read
   * the drop, so it can arrive after the gate opens.
   */
  let epoch = 0;
  let lastFrameAt = Date.now();
  /** A frame has arrived since the watchdog last looked. */
  let frameSinceCheck = false;
  /** Watchdog checks in a row that saw no frame. */
  let quietChecks = 0;

  const note = (event: string) => {
    try {
      callbacks.onEvent?.(event);
    } catch {
      /* the log is never worth breaking capture for */
    }
  };

  const fail = (err: unknown) =>
    callbacks.onError(err instanceof Error ? err : new Error(String(err)));

  /** Resample, add to the carry, and pass on each whole second (and the rest if `all`). */
  const take = (incoming: Float32Array, all: boolean) => {
    let samples: Float32Array;
    if (needsResample) {
      // Resample across the block boundary, not within it. Restarting at
      // phase zero every block silently discarded the remainder each time --
      // at 48 kHz that is 2 samples per 4096, a 0.024% timebase error that
      // deletes over a second from a 90 minute meeting and shifts every
      // timestamp with it, plus a sampling discontinuity ~12 times a second
      // that is audible as roughness on every voice in the room.
      const merged = concat(inputCarry, incoming);
      const { out, consumed } = downsample(merged, inputRate / TARGET_SAMPLE_RATE);
      inputCarry = merged.slice(consumed);
      samples = out;
    } else {
      samples = incoming;
    }

    const merged = new Float32Array(carry.length + samples.length);
    merged.set(carry, 0);
    merged.set(samples, carry.length);

    let offset = 0;
    while (merged.length - offset >= EMIT_SAMPLES) {
      const slice = merged.subarray(offset, offset + EMIT_SAMPLES);
      callbacks.onAudio(floatToInt16(slice));
      offset += EMIT_SAMPLES;
    }
    carry = merged.slice(offset);
    if (all) passCarry();
  };

  /** The partial second held between posts. */
  const passCarry = () => {
    if (carry.length > 0) {
      callbacks.onAudio(floatToInt16(carry));
      carry = new Float32Array(0);
    }
  };

  const tellWorklet = (message: 'flush' | { drop: number }) => {
    try {
      node.port.postMessage(message);
    } catch {
      /* already gone */
    }
  };
  /** Ask the worklet for what it holds below its post threshold. */
  const askForTail = () => tellWorklet('flush');

  node.port.onmessage = (event: MessageEvent<WorkletPost>) => {
    try {
      const data = event.data;
      if (data && 'frame' in data && data.frame instanceof Float32Array) {
        lastFrameAt = Date.now();
        frameSinceCheck = true;
        // After an interruption nothing more is the meeting until the app
        // says recording continues, and nothing captured before it does.
        if (gateShut || data.epoch !== epoch) return;
        // Level meter off the raw signal, before any resampling.
        if (levelCounter++ % 2 === 0) {
          callbacks.onLevel(rms(data.frame));
        }
        take(data.frame, false);
      } else if (data && 'flush' in data && data.flush instanceof Float32Array) {
        // The worklet's tail, asked for at an interruption or at stop: audio
        // captured before it, so it is passed on whole even with the gate
        // shut. With the gate shut only the first answer is: anything after
        // it was captured after the interruption. Its epoch is not checked:
        // one from before a resume is the interruption's own tail, and the
        // worklet posted it before reading the drop, so it still arrives
        // ahead of every frame of the new epoch.
        if (gateShut) {
          if (!tailAwaited) return;
          tailAwaited = false;
        }
        take(data.flush, true);
      }
    } catch (err) {
      fail(err);
    }
  };

  source.connect(node);

  const interrupt = (reason: InterruptionReason) => {
    if (stopped || causes.has(reason)) return;
    causes.add(reason);
    note(`interrupted: ${reason}`);
    if (!gateShut) {
      gateShut = true;
      // Everything actually captured goes on first: the partial second now,
      // the worklet's tail when it answers.
      try {
        passCarry();
      } catch (err) {
        fail(err);
      }
      tailAwaited = true;
      askForTail();
    }
    callbacks.onInterrupted(reason);
  };

  const restore = (reason: InterruptionReason) => {
    if (stopped || !causes.has(reason)) return;
    causes.delete(reason);
    note(`restored: ${reason}`);
    callbacks.onRestored(reason);
  };

  // A track ending mid-meeting means the OS took the mic away -- another app
  // grabbed it, a call, or the headset disconnected. A track the page stops
  // itself does not fire this.
  const onEnded = () => {
    note('track ended');
    interrupt('ended');
  };
  // Android mutes the track for the length of a call; it renders silence.
  const onMute = () => {
    note('track mute');
    interrupt('muted');
  };
  const onUnmute = () => {
    note('track unmute');
    restore('muted');
  };
  track?.addEventListener('ended', onEnded);
  track?.addEventListener('mute', onMute);
  track?.addEventListener('unmute', onUnmute);

  const onStateChange = () => {
    // 'interrupted' is Safari's, and not in the DOM typings.
    const state = ctx.state as string;
    note(`context ${state}`);
    if (state === 'suspended') interrupt('suspended');
    else if (state === 'interrupted') interrupt('interrupted');
    else if (state === 'running') {
      restore('suspended');
      restore('interrupted');
    } else if (state === 'closed' && !stopped) interrupt('ended');
  };
  ctx.addEventListener('statechange', onStateChange);

  // A track can be muted before it is ever handed to us (a call already in
  // progress), and then no 'mute' event comes.
  if (track?.muted) {
    note('track muted at the start');
    interrupt('muted');
  }

  /**
   * No frames for too long while audio should be flowing: report it. One
   * check alone is not enough: the first one after timers were held up (a
   * hidden page, a busy main thread) can run before frames already waiting
   * are handled.
   */
  const checkFrames = () => {
    if (stopped || gateShut) return;
    if (frameSinceCheck) {
      frameSinceCheck = false;
      quietChecks = 0;
      return;
    }
    quietChecks++;
    const quiet = Date.now() - lastFrameAt;
    if (quietChecks >= QUIET_CHECKS && quiet > STALL_MS) {
      note(`watchdog: no audio for ${Math.round(quiet / 1000)} s`);
      interrupt('stalled');
    }
  };
  const watchdog = setInterval(checkFrames, WATCHDOG_MS);

  const onVisibilityChange = () => {
    const hidden = document.visibilityState === 'hidden';
    note(hidden ? 'page hidden' : 'page visible');
    callbacks.onVisibility?.(hidden);
    // Timers may not have run while hidden, so look now rather than in a
    // second -- but after the worklet messages already waiting, or frames
    // that did arrive would read as a stall.
    if (!hidden) setTimeout(checkFrames, 0);
  };
  document.addEventListener('visibilitychange', onVisibilityChange);

  const resumeContext = async (): Promise<boolean> => {
    if (stopped) return false;
    if (causes.has('ended') || causes.has('stalled')) return false;
    if (track && track.readyState !== 'live') {
      interrupt('ended');
      return false;
    }
    if (track?.muted) {
      interrupt('muted');
      return false;
    }
    if ((ctx.state as string) !== 'running') {
      note('context resume requested');
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          ctx.resume(),
          new Promise((resolve) => {
            timer = setTimeout(resolve, RESUME_TIMEOUT_MS);
          }),
        ]);
      } catch {
        /* refused: the state check below says so */
      } finally {
        clearTimeout(timer);
      }
    }
    if (stopped || (ctx.state as string) !== 'running') return false;
    // Running, whether or not a statechange said so.
    restore('suspended');
    restore('interrupted');
    if (causes.size > 0) return false;
    // What the worklet buffered while the gate was shut is not the meeting:
    // drop it, and pass on only frames posted after the drop.
    epoch++;
    tellWorklet({ drop: epoch });
    gateShut = false;
    lastFrameAt = Date.now();
    frameSinceCheck = false;
    quietChecks = 0;
    note('capture continued');
    return true;
  };

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    clearInterval(watchdog);
    track?.removeEventListener('ended', onEnded);
    track?.removeEventListener('mute', onMute);
    track?.removeEventListener('unmute', onUnmute);
    ctx.removeEventListener('statechange', onStateChange);
    document.removeEventListener('visibilitychange', onVisibilityChange);

    // Ask the worklet for whatever it is still holding below its post
    // threshold, and give it a moment to arrive, before tearing anything down.
    // With the gate shut what it holds was captured after the interruption,
    // so it is not asked for; the moment still lets the interruption's own
    // tail arrive.
    if (!gateShut) askForTail();
    await new Promise((r) => setTimeout(r, 60));

    // Flush the tail so the last partial second is not thrown away.
    passCarry();

    node.port.onmessage = null;
    try {
      source.disconnect();
      node.disconnect();
    } catch {
      /* already torn down */
    }
    for (const t of stream.getTracks()) t.stop();
    await ctx.close().catch(() => {});
  };

  const interruption = (): InterruptionReason | null => {
    for (const cause of causes) return cause;
    return null;
  };

  return {
    stop,
    resumeContext,
    interruption,
    contextState: () => ctx.state as string,
    sampleRate: inputRate,
    deviceLabel,
  };
  }
}
/**
 * Downsample by averaging each output sample's window of input.
 *
 * Averaging rather than picking: at 48 kHz the ratio is exactly 3, so linear
 * interpolation degenerated into taking every third sample with no filtering
 * at all, folding 8-24 kHz -- sibilance, fans, aircon hiss -- straight down
 * into the speech band. A box average over the window is a crude lowpass, but
 * it is a lowpass, and it costs nothing.
 *
 * Returns how much input it consumed so the caller can carry the remainder and
 * keep the phase continuous across blocks.
 */
function downsample(
  input: Float32Array,
  ratio: number,
): { out: Float32Array; consumed: number } {
  const length = Math.floor(input.length / ratio);
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const start = i * ratio;
    const end = start + ratio;
    let sum = 0;
    let n = 0;
    for (let j = Math.floor(start); j < Math.min(Math.ceil(end), input.length); j++) {
      sum += input[j] ?? 0;
      n++;
    }
    out[i] = n > 0 ? sum / n : 0;
  }
  return { out, consumed: Math.floor(length * ratio) };
}

function concat(a: Float32Array, b: Float32Array): Float32Array {
  if (a.length === 0) return b;
  const merged = new Float32Array(a.length + b.length);
  merged.set(a, 0);
  merged.set(b, a.length);
  return merged;
}

function floatToInt16(input: Float32Array): ArrayBuffer {
  const out = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i] ?? 0));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out.buffer;
}

function rms(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i] ?? 0;
    sum += v * v;
  }
  // Scaled so normal speech sits in the middle of the meter rather than
  // hugging the bottom.
  return Math.min(1, Math.sqrt(sum / samples.length) * 4);
}

export async function listMicrophones(): Promise<MediaDeviceInfo[]> {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices.filter((d) => d.kind === 'audioinput');
}
