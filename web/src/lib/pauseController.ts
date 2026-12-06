/**
 * Pausing and continuing a recording (#27): the decisions, without React.
 *
 * The Pause button and every interruption the recorder reports come through
 * pauseCapture(); Continue recording, and a cause clearing by itself, come
 * through resumeCapture() and captureRestored(). Everything these touch in the
 * browser (the API, the recorder, the uplink, timers, the vibration motor, the
 * debug log) is passed in, and everything the screen shows is reported through
 * the event callbacks, so plain Node can drive it with fakes
 * (web/scripts/pauseController.test.mjs).
 *
 * Pure, and loaded by plain Node in web/scripts: imports carry their .ts
 * extension, and only erasable TypeScript is used.
 */
import { continuedText, keepsMic, MIC_STILL_IN_USE, secondsFromBytes } from './pauses.ts';
import { addPause, type PauseEntry } from './gaps.ts';
import type { PauseReason } from '../types.ts';
import type { Phase } from '../screens/Recording.tsx';

/** The phase a pause returns to. */
export type ResumeTo = 'recording' | 'roll_call';

/**
 * A pause the server may never have heard about, sent with the resume so the
 * server can record it (contract revision 2, R3).
 */
export interface UnheardPause {
  reason: PauseReason;
  /** ISO wall time the pause began, as the phone saw it. */
  pausedAt: string;
  /**
   * The pause's id, the same one its pause requests carried, so the server
   * records it once however many of them, and of these, reach it (R6).
   */
  pauseId: string;
}

/** The pause in force: why, where in the recording, and since when. */
export interface PauseState {
  reason: PauseReason;
  /** Recording-seconds captured when it began. */
  at: number;
  /** Wall time it began, ms. */
  since: number;
  /** The pause request has failed at least once and is being tried again. */
  retrying: boolean;
}

/** What the controller uses of a recorder. RecorderHandle has all of it. */
export interface RecorderLike {
  stop(): Promise<void>;
  resumeContext(): Promise<boolean>;
  interruption(): PauseReason | null;
  contextState(): string;
  deviceLabel: string;
}

/** What the controller uses of the uplink. */
export interface UplinkLike {
  drain(timeoutMs?: number): Promise<void>;
}

export interface PauseControllerDeps<U extends UplinkLike, R extends RecorderLike> {
  /** The meeting being recorded; null when there is none. */
  meetingId(): string | null;
  /** `pauseId`: the same for every attempt at one pause. */
  pauseMeeting(id: string, reason: PauseReason, pauseId: string): Promise<unknown>;
  /** A new pause's id (newPauseId() in pauses.ts; a fake in tests). */
  newPauseId(): string;
  /** `pause`: one no pause request got through for, for the server to record. */
  resumeMeeting(id: string, pause?: UnheardPause): Promise<{ status: string }>;
  /**
   * Start a recorder whose events carry `gen` (to interrupted() and
   * restored()) and whose audio goes to `uplink`.
   */
  startRecorder(gen: number, uplink: U, deviceId: string | undefined): Promise<R>;
  /** The uplink in use, or null once it has gone. */
  uplink(): U | null;
  /** Bytes of audio passed to the uplink this recording: the clock. */
  bytesCaptured(): number;
  delay(ms: number): Promise<void>;
  /** Wall time, ms. */
  now(): number;
  vibrate(ms: number): void;
  /** The ?debug=1 log. */
  log(text: string): void;
  /** The HTTP status of a request the server answered and refused, else undefined. */
  statusOf(err: unknown): number | undefined;
  /** What the person has to do about a failure to get the microphone. */
  micErrorMessage(err: unknown): string;
}

/** What the screen shows, reported as it changes. */
export interface PauseControllerEvents {
  onPhase(phase: Phase): void;
  onPause(pause: PauseState | null): void;
  /** This recording's pauses, for gap lines in the live feed. */
  onGaps(gaps: PauseEntry[]): void;
  /** "Recording continued…", once an automatic pause has ended; null to clear. */
  onContinued(text: string | null): void;
  /** null clears the error on screen. */
  onError(text: string | null): void;
  onBusy(busy: boolean): void;
  onLevel(level: number): void;
  onDeviceLabel(label: string): void;
}

export interface PauseController<U extends UplinkLike, R extends RecorderLike> {
  phase(): Phase;
  pauseState(): PauseState | null;
  gaps(): PauseEntry[];
  recorder(): R | null;
  /** True from the start of recording until it ends; events outside it are ignored. */
  isLive(): boolean;
  /** Whether events from the recorder started with `gen` are still acted on. */
  isCurrent(gen: number): boolean;
  setPhase(phase: Phase): void;
  /** A new recording: no pause, no gaps, no banner. */
  reset(): void;
  /** The meeting has stopped: no pause in force. */
  clearPause(): void;
  /** Start the meeting's first recorder. */
  begin(uplink: U, deviceId: string | undefined): Promise<R>;
  /** From here interruptions pause, including one already in force. */
  goLive(): void;
  /** Nothing pauses or continues from here on. */
  halt(): void;
  /** halt(), then wait (at most 5 s) for a pause in progress. */
  end(): Promise<void>;
  /** Stop the recorder and let go of the mic. Its later events are ignored. */
  releaseMic(): Promise<void>;
  pauseCapture(reason: PauseReason): Promise<void>;
  resumeCapture(how: 'tap' | 'auto'): Promise<void>;
  captureRestored(): void;
  /** A recorder's interruption; ignored unless `gen` is the current recorder. */
  interrupted(gen: number, reason: PauseReason): void;
  /** A recorder's cause cleared; ignored unless `gen` is the current recorder. */
  restored(gen: number): void;
  /** The server ended the roll call. */
  rollCallEnded(): void;
}

/** The pause as the phone recorded it, and whether a pause request got through. */
interface PauseRecord extends UnheardPause {
  heard: boolean;
}

/** How long a stop or Continue waits for a pause in progress. */
export const SETTLE_MS = 5_000;
/** The longest wait between pause request attempts. */
export const MAX_RETRY_MS = 10_000;

export function createPauseController<U extends UplinkLike, R extends RecorderLike>(
  deps: PauseControllerDeps<U, R>,
  on: PauseControllerEvents,
): PauseController<U, R> {
  let phase: Phase = 'roll_call';
  let pause: PauseState | null = null;
  let gaps: PauseEntry[] = [];
  let live = false;
  let recorder: R | null = null;
  /** Bumped whenever a recorder is let go, so its late events are ignored. */
  let generation = 0;
  let deviceId: string | undefined;
  let resumeTo: ResumeTo = 'recording';
  let pausing = false;
  let resuming = false;
  /** An interruption that arrived while resuming, to act on once that is done. */
  let pendingInterruption: PauseReason | null = null;
  /** The pause in progress (stopping the mic, draining, telling the server). */
  let pauseTask: Promise<void> | null = null;
  /** The resume in progress, which a pause landing late waits for. */
  let resumeTask: Promise<void> | null = null;
  /** Bumped when the person acts, which stops the pause request being retried. */
  let pauseToken = 0;
  /** Ends the wait between pause request attempts early. */
  let wakePauseRetry: (() => void) | null = null;
  /** The latest pause, as the phone recorded it. */
  let record: PauseRecord | null = null;
  /** The server ended the roll call while a resume was in flight. */
  let rollCallEndedWhileResuming = false;

  const setPhase = (next: Phase) => {
    phase = next;
    on.onPhase(next);
  };

  const setPause = (next: PauseState | null) => {
    pause = next;
    on.onPause(next);
  };

  const setGaps = (next: PauseEntry[]) => {
    gaps = next;
    on.onGaps(next);
  };

  const releaseMic = async () => {
    const held = recorder;
    recorder = null;
    generation++;
    on.onLevel(0);
    await held?.stop().catch(() => {});
  };

  /** Stop retrying the pause request: the person has acted. */
  const cancelPauseRequest = () => {
    pauseToken++;
    wakePauseRetry?.();
  };

  /** Wait for the pause in progress, but never long: the person is waiting. */
  const settlePause = async () => {
    const task = pauseTask;
    if (task) await Promise.race([task, deps.delay(SETTLE_MS)]);
  };

  /**
   * A pause request reached the server, or may have, after recording
   * continued, or while it was continuing: the server must not stay paused
   * behind a screen that says recording. A resume still going may have
   * reached the server before this pause did, so wait for it, then go by the
   * screen. A resume with nothing to report changes nothing on a meeting that
   * is already recording.
   */
  const resumeAfterLatePause = (id: string) => {
    const after = resumeTask ?? Promise.resolve();
    void after
      .catch(() => {})
      .then(() => {
        if (phase !== 'paused') void deps.resumeMeeting(id).catch(() => {});
      });
  };

  /** Wait `ms`, or less if cancelPauseRequest() is called meanwhile. */
  const retryWait = (ms: number) =>
    new Promise<void>((resolve) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        if (wakePauseRetry === done) wakePauseRetry = null;
        resolve();
      };
      wakePauseRetry = done;
      void deps.delay(ms).then(done);
    });

  /**
   * Tell the server the meeting is paused, and keep trying until it hears, or
   * until the person acts (Continue, Resume, End meeting). The request is safe
   * to repeat. A refusal (4xx) is not retried: the meeting is not in a state
   * that can pause, and saying so beats trying forever.
   *
   * `token` is taken when the pause began, so the person acting during the
   * drain also stops the retries. The first attempt is still sent: the pause
   * is part of the record, and a resume after it is ordered behind it below.
   * Every attempt carries the pause's id, so the server records it once.
   */
  const tellServerPaused = async (entry: PauseRecord, id: string, token: number) => {
    const { reason, pauseId } = entry;
    let wait = 1_000;
    for (;;) {
      deps.log(`pause request (${reason})`);
      try {
        await deps.pauseMeeting(id, reason, pauseId);
        entry.heard = true;
        if (token !== pauseToken) {
          resumeAfterLatePause(id);
          return;
        }
        deps.log('pause request ok');
        if (pause?.retrying) setPause({ ...pause, retrying: false });
        return;
      } catch (err) {
        const status = deps.statusOf(err);
        const refusal = status !== undefined && status >= 400 && status < 500 && status !== 429;
        if (token !== pauseToken) {
          // The person acted while this was in flight. A refusal changed
          // nothing at the server, but any other failure may be an answer
          // lost on the way back from a pause the server applied: treat it
          // as one that landed late.
          if (!refusal) resumeAfterLatePause(id);
          return;
        }
        if (refusal) {
          deps.log(`pause request refused (${status})`);
          on.onError(`${message(err)} — recording has stopped, but the server was not told.`);
          return;
        }
        deps.log('pause request failed; trying again');
        if (pause && !pause.retrying) setPause({ ...pause, retrying: true });
        await retryWait(wait);
        if (token !== pauseToken) return;
        wait = Math.min(MAX_RETRY_MS, wait * 2);
      }
    }
  };

  /**
   * The one way recording pauses: the Pause button ('manual') and every
   * interruption the recorder reports (its reason) come through here.
   *
   * Pause releases the microphone rather than just muting the upload. The
   * phone's recording indicator goes out, so the room can see it has actually
   * stopped listening -- during a break or an off-the-record aside that matters
   * more than the tokens saved. A cause that can clear by itself (a call
   * muting the track, or suspending the context) keeps the mic instead, so the
   * recorder sees it clear and recording can carry on alone (decision D1).
   */
  const pauseCapture = (reason: PauseReason): Promise<void> => {
    const id = deps.meetingId();
    if (!id || !live) return Promise.resolve();

    if (resuming) {
      // Act on it once the resume in progress has finished.
      pendingInterruption = reason;
      return Promise.resolve();
    }

    if (phase === 'paused' || pausing) {
      // Already paused. If the mic held for the cause to clear has now gone
      // for good, let it go, and say why the screen's advice changed.
      const current = pause;
      if (!keepsMic(reason) && reason !== 'manual' && recorder) {
        deps.log(`while paused: ${reason}; releasing the mic`);
        void releaseMic();
        if (current && keepsMic(current.reason)) setPause({ ...current, reason });
      }
      return Promise.resolve();
    }

    pausing = true;
    // From here the person acting (Continue, End meeting) stops the retries,
    // even while the uplink is still draining.
    const token = ++pauseToken;
    const task = (async () => {
      const from: ResumeTo = phase === 'roll_call' ? 'roll_call' : 'recording';
      resumeTo = from;
      if (reason !== 'manual') deps.vibrate(200);

      // The screen says paused at once, whatever the server says: showing
      // "recording" over a dead microphone is the one state the chair must
      // never be left in.
      const at = secondsFromBytes(deps.bytesCaptured());
      const since = deps.now();
      const pausedAt = new Date(since).toISOString();
      const entry: PauseRecord = { reason, pausedAt, pauseId: deps.newPauseId(), heard: false };
      record = entry;
      setPause({ reason, at, since, retrying: false });
      // No audio since the last pause: the same gap, as the server keeps it.
      setGaps(addPause(gaps, { at, reason, pausedAt, resumeTo: from }));
      on.onContinued(null);
      setPhase('paused');
      on.onLevel(0);

      if (!keepsMic(reason)) await releaseMic();
      // Let what was captured reach the server before it records where the
      // pause is.
      await deps.uplink()?.drain(5_000);
      await tellServerPaused(entry, id, token);
    })().finally(() => {
      pausing = false;
      if (pauseTask === task) pauseTask = null;
    });
    pauseTask = task;
    return task;
  };

  /**
   * Back from a pause to the phase it paused from. Continue recording first
   * tries the mic held through the interruption (one tap), then falls back to
   * a new recorder, which asks for the mic again. 'auto' is the cause having
   * cleared by itself: it only ever uses the held mic.
   */
  const resumeCapture = (how: 'tap' | 'auto'): Promise<void> => {
    const id = deps.meetingId();
    if (!id || resuming || phase !== 'paused') return Promise.resolve();
    const task = runResume(id, how).finally(() => {
      if (resumeTask === task) resumeTask = null;
    });
    resumeTask = task;
    return task;
  };

  const runResume = async (id: string, how: 'tap' | 'auto') => {
    resuming = true;
    pendingInterruption = null;
    rollCallEndedWhileResuming = false;
    on.onBusy(true);
    if (how === 'tap') on.onError(null);
    deps.log(how === 'auto' ? 'continue: the cause cleared' : 'continue: tapped');

    // The person acting stops the pause request being retried. An automatic
    // continue is not the person acting: captureRestored() has already waited
    // for the request, so the server hears the pause, then the resume. If no
    // attempt got through, the resume carries the pause, so the gap is kept.
    if (how === 'tap') cancelPauseRequest();
    await settlePause();
    const paused = pause;
    if (!live || phase !== 'paused') {
      resuming = false;
      on.onBusy(false);
      return;
    }

    try {
      const uplink = deps.uplink();
      if (!uplink) throw new Error('Connection was lost. End the meeting and try again.');

      let held = recorder;
      if (held && !(await held.resumeContext())) {
        deps.log('the held mic cannot continue');
        if (how === 'auto') return;
        await releaseMic();
        held = null;
        // What the released recorder reported is no longer about this one.
        pendingInterruption = null;
      }
      if (!held) {
        if (how === 'auto') return;
        // Never two capture graphs at once: they would interleave two PCM
        // streams into one socket and corrupt the recording. releaseMic() has
        // cleared any earlier one.
        const gen = ++generation;
        held = await deps.startRecorder(gen, uplink, deviceId);
        recorder = held;
        on.onDeviceLabel(held.deviceLabel);
      }

      // No pause request got through (they failed, were refused, or the tap
      // stopped them): the server records the pause from this, if it never
      // paused. One still in flight may land later; the resume that follows
      // it (tellServerPaused) closes it again.
      const unheard: UnheardPause | undefined =
        record && !record.heard
          ? { reason: record.reason, pausedAt: record.pausedAt, pauseId: record.pauseId }
          : undefined;
      deps.log(unheard ? 'resume request, with the pause' : 'resume request');
      let resumedTo: ResumeTo = resumeTo;
      try {
        const updated = await deps.resumeMeeting(id, unheard);
        // The server's word on the phase wins: the roll call may have ended
        // while paused, and then the meeting resumes to recording.
        if (updated.status === 'roll_call' || updated.status === 'recording') {
          resumedTo = updated.status;
        }
      } catch (err) {
        // The microphone is live but the server does not know the meeting
        // resumed. Rather than leave it capturing behind a screen that says
        // nothing is being recorded, release it and stay honestly paused.
        deps.log('resume request failed');
        await releaseMic();
        throw err;
      }
      deps.log('resume request ok');

      const resumedAt = new Date(deps.now()).toISOString();
      setGaps(
        gaps.map((gap, i) => (i === gaps.length - 1 && !gap.resumedAt ? { ...gap, resumedAt } : gap)),
      );
      if (paused && paused.reason !== 'manual') on.onContinued(continuedText(deps.now() - paused.since));
      setPause(null);
      setPhase(resumedTo);
      // The roll call ended while the resume was in flight, perhaps after the
      // server answered that it was still running: it has ended now.
      if (rollCallEndedWhileResuming && resumedTo === 'roll_call') setPhase('recording');

      // Something stopped capture again while it was being restored: acted on
      // below, once this resume is over.
      pendingInterruption ??= held.interruption();
    } catch (err) {
      const name = (err as { name?: string } | null)?.name;
      on.onError(
        name === 'NotReadableError' && paused && paused.reason !== 'manual'
          ? MIC_STILL_IN_USE
          : deps.micErrorMessage(err),
      );
    } finally {
      resuming = false;
      on.onBusy(false);
      // An interruption during the resume: pause again, or, if still paused,
      // let go of a mic that has now gone for good.
      const again = pendingInterruption;
      pendingInterruption = null;
      if (again) void pauseCapture(again);
    }
  };

  /** The pause can end by itself: its cause has cleared and the held mic is running. */
  const canContinueAlone = () => {
    const held = recorder;
    const paused = pause;
    if (phase !== 'paused' || !paused || !keepsMic(paused.reason) || !held) return false;
    return held.interruption() === null && held.contextState() === 'running';
  };

  /**
   * D1: the cause cleared by itself and the context is running, so carry on.
   * A pause request still going (draining, in flight, or waiting to retry) is
   * left to finish first, however long that takes: cancelling it would leave
   * the server never knowing about the pause, and the transcript and minutes
   * without its gap. Meanwhile Continue recording still works, and cancels it.
   */
  const captureRestored = () => {
    if (!canContinueAlone()) return;
    const task = pauseTask;
    if (!task) {
      void resumeCapture('auto');
      return;
    }
    deps.log('continue: waiting for the pause request');
    void task
      .catch(() => {})
      .then(() => {
        // Anything may have happened meanwhile: the person continued or
        // ended the meeting, or the mic was lost for good.
        if (live && !resuming && canContinueAlone()) void resumeCapture('auto');
      });
  };

  const isCurrent = (gen: number) => gen === generation && live;

  return {
    phase: () => phase,
    pauseState: () => pause,
    gaps: () => gaps,
    recorder: () => recorder,
    isLive: () => live,
    isCurrent,
    setPhase,
    reset() {
      setPause(null);
      on.onContinued(null);
      setGaps([]);
      pendingInterruption = null;
    },
    clearPause() {
      setPause(null);
    },
    async begin(uplink, id) {
      const gen = ++generation;
      const started = await deps.startRecorder(gen, uplink, id);
      recorder = started;
      deviceId = id;
      on.onDeviceLabel(started.deviceLabel);
      return started;
    },
    goLive() {
      live = true;
      // The mic may have been taken while the meeting was being started.
      const already = recorder?.interruption();
      if (already) void pauseCapture(already);
    },
    halt() {
      live = false;
      cancelPauseRequest();
    },
    async end() {
      live = false;
      cancelPauseRequest();
      await settlePause();
    },
    releaseMic,
    pauseCapture,
    resumeCapture,
    captureRestored,
    interrupted(gen, reason) {
      if (isCurrent(gen)) void pauseCapture(reason);
    },
    restored(gen) {
      if (isCurrent(gen)) captureRestored();
    },
    rollCallEnded() {
      // During a pause, the pause now returns to the meeting rather than the
      // roll call. During a resume, the phase it sets may still be the roll
      // call: the resume moves on to the meeting once it has set it.
      if (phase === 'paused') {
        resumeTo = 'recording';
        if (resuming) rollCallEndedWhileResuming = true;
      } else setPhase('recording');
    },
  };
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
