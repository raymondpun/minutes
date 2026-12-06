import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, type CreateMeetingInput } from './lib/api';
import { startRecorder, type RecorderCallbacks, type RecorderHandle } from './lib/recorder';
import { Uplink } from './lib/uplink';
import { ScreenLockGuard } from './lib/wakeLock';
import { addGap, type Gap, type PauseEntry } from './lib/gaps';
import {
  continuedText,
  debugEnabled,
  keepsMic,
  MIC_STILL_IN_USE,
  pushEvent,
  secondsFromBytes,
  type DebugEntry,
} from './lib/pauses';
import Setup from './screens/Setup';
import Preflight from './screens/Preflight';
import Recording, {
  type PauseNotice,
  type Phase,
  type RecordingEnded,
  type SpendLimitNotice,
} from './screens/Recording';
import Speakers from './screens/Speakers';
import MinutesView from './screens/MinutesView';
import Upload from './screens/Upload';
import ConfirmUpload from './screens/ConfirmUpload';
import Processing from './screens/Processing';
import AiCost from './components/AiCost';
import { liveLimitText, retryFromText, runBlocked, runCostText, usd } from './lib/spend';
import type {
  DigestBlock,
  LiveLine,
  MeetingMeta,
  MeetingSnapshot,
  MonthUsage,
  PauseReason,
  SpeakerConfirmation,
  SpendScope,
  UploadOffer,
} from './types';

type View = 'home' | 'setup' | 'preflight' | 'recording' | 'upload' | 'review';

/** The phase a pause returns to. */
type ResumeTo = 'recording' | 'roll_call';

/** The pause in force: why, where in the recording, and since when. */
interface PauseState {
  reason: PauseReason;
  /** Recording-seconds captured when it began. */
  at: number;
  /** Wall time it began, ms. */
  since: number;
  /** The pause request has failed at least once and is being tried again. */
  retrying: boolean;
}

export default function App() {
  const [view, setView] = useState<View>('home');
  const [meetings, setMeetings] = useState<MeetingMeta[]>([]);
  const [meta, setMeta] = useState<MeetingMeta | null>(null);
  const [snapshot, setSnapshot] = useState<MeetingSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Live recording state.
  const [elapsed, setElapsed] = useState(0);
  const [level, setLevel] = useState(0);
  const [connected, setConnected] = useState(false);
  const [liveLines, setLiveLines] = useState<LiveLine[]>([]);
  const [digest, setDigest] = useState<DigestBlock[]>([]);
  const [phase, setPhaseState] = useState<Phase>('roll_call');
  const [namesHeard, setNamesHeard] = useState<string[]>([]);
  const [pendingBytes, setPendingBytes] = useState(0);
  const [deviceLabel, setDeviceLabel] = useState('');
  const [wakeLockHeld, setWakeLockHeld] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [spendLimit, setSpendLimit] = useState<SpendLimitNotice | null>(null);
  /** Set when the server stopped taking audio for the meeting being recorded. */
  const [recordingEnded, setRecordingEnded] = useState<RecordingEnded | null>(null);
  const [monthUsage, setMonthUsage] = useState<MonthUsage | null>(null);
  const [pause, setPauseState] = useState<PauseState | null>(null);
  /** "Recording continued…", once an automatic pause has ended. */
  const [continued, setContinued] = useState<string | null>(null);
  /** This recording's pauses, for gap lines in the live feed. */
  const [pauseGaps, setPauseGaps] = useState<PauseEntry[]>([]);
  /** Merged stretches with no live text (the server's live_gap). */
  const [liveGaps, setLiveGaps] = useState<Gap[]>([]);
  /** ?debug=1: the last recorder events, for checking on a phone. */
  const debug = useMemo(() => debugEnabled(window.location.search), []);
  const [debugLog, setDebugLog] = useState<DebugEntry[]>([]);

  // Uploaded recordings.
  /** The file chosen on the setup screen; gone after a reload. */
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  /** What processing the upload on screen can cost; its meta says which meeting. */
  const [uploadOffer, setUploadOffer] = useState<UploadOffer | null>(null);
  /** Why the upload screen is asking for the file again, when the meeting itself does not say. */
  const [uploadNotice, setUploadNotice] = useState<string | null>(null);

  const recorderRef = useRef<RecorderHandle | null>(null);
  const uplinkRef = useRef<Uplink | null>(null);
  const wakeLockRef = useRef<ScreenLockGuard | null>(null);
  const deviceIdRef = useRef<string | undefined>(undefined);

  // Recorder events arrive outside React's render cycle, and the pause and
  // resume code reads state after awaiting, so what they need lives in refs.
  const phaseRef = useRef<Phase>('roll_call');
  const pauseRef = useRef<PauseState | null>(null);
  /** Bytes of audio passed to the uplink this recording: the clock. */
  const capturedBytesRef = useRef(0);
  /** True from the start of recording until it ends; events outside it are ignored. */
  const liveRef = useRef(false);
  /** Bumped whenever a recorder is let go, so its late events are ignored. */
  const recorderGenRef = useRef(0);
  const resumeToRef = useRef<ResumeTo>('recording');
  const pausingRef = useRef(false);
  const resumingRef = useRef(false);
  /** An interruption that arrived while resuming, to act on once that is done. */
  const pendingInterruptionRef = useRef<PauseReason | null>(null);
  /** The pause in progress (stopping the mic, draining, telling the server). */
  const pauseTaskRef = useRef<Promise<void> | null>(null);
  /** Bumped when the person acts, which stops the pause request being retried. */
  const pauseTokenRef = useRef(0);
  /** Ends the wait between pause request attempts early. */
  const wakePauseRetryRef = useRef<(() => void) | null>(null);
  /** The latest pause and restore handlers, for recorder callbacks made earlier. */
  const handlersRef = useRef<{
    interrupted: (reason: PauseReason) => void;
    restored: () => void;
  }>({ interrupted: () => {}, restored: () => {} });

  const setPhase = (next: Phase) => {
    phaseRef.current = next;
    setPhaseState(next);
  };

  const setPause = (next: PauseState | null) => {
    pauseRef.current = next;
    setPauseState(next);
  };

  const logEvent = useCallback(
    (text: string) => {
      if (!debug) return;
      setDebugLog((prev) => pushEvent(prev, { at: Date.now(), text }));
    },
    [debug],
  );

  /* ------------------------------------------------------------- home --- */

  const refreshMeetings = useCallback(async () => {
    try {
      setMeetings(await api.listMeetings());
    } catch {
      /* offline; the list is not critical */
    }
  }, []);

  // This month's AI spend. A nice-to-know, so any failure (the server answers
  // 503 when its spending record cannot be read) just hides the line.
  const refreshMonthUsage = useCallback(async () => {
    try {
      setMonthUsage(await api.usage());
    } catch {
      setMonthUsage(null);
    }
  }, []);

  useEffect(() => {
    if (view !== 'home') return;
    void refreshMeetings();
    void refreshMonthUsage();
  }, [view, refreshMeetings, refreshMonthUsage]);

  /* -------------------------------------------------------- recording --- */

  const createMeeting = async (input: CreateMeetingInput, file?: File) => {
    setBusy(true);
    setError(null);
    try {
      const created = await api.createMeeting(input);
      setMeta(created);
      if (file) {
        setSnapshot(null);
        setUploadOffer(null);
        setUploadFile(file);
        setView('upload');
        return;
      }
      setView('preflight');
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  /**
   * What every recorder in a meeting reports to, whether it was started at the
   * beginning or by Continue. `gen` ties its pause and level events to that
   * recorder: once it is let go, they are ignored. Its audio is not: a tail
   * passed on while it stops is still the meeting.
   */
  const recorderCallbacks = (uplink: Uplink, gen: number): RecorderCallbacks => {
    const current = () => recorderGenRef.current === gen && liveRef.current;
    return {
      onAudio: (pcm) => {
        uplink.send(pcm);
        capturedBytesRef.current += pcm.byteLength;
        // The clock is the audio captured, not wall time: a pause, or a call
        // holding the mic, is not in the recording.
        setElapsed(secondsFromBytes(capturedBytesRef.current));
        setPendingBytes(uplink.pendingBytes);
      },
      onLevel: (value) => {
        if (current()) setLevel(value);
      },
      onError: (err) => setError(err.message),
      onInterrupted: (reason) => {
        if (current()) handlersRef.current.interrupted(reason);
      },
      onRestored: () => {
        if (current()) handlersRef.current.restored();
      },
      // The recorder's own events (onEvent) already say hidden and visible.
      onVisibility: () => {},
      onEvent: logEvent,
    };
  };

  const beginRecording = async (deviceId?: string) => {
    if (!meta) return;
    setBusy(true);
    setError(null);

    try {
      // Ask for the mic before anything else. If this is going to fail -- no
      // permission, not a secure context -- it must fail here, while the
      // meeting has not started, not after everyone has been talking for
      // five minutes.
      const uplink = new Uplink(meta.id, {
        onLive: (line) => setLiveLines((prev) => [...prev, line]),
        onDigest: (block) => setDigest((prev) => [...prev, block]),
        // The server decides when the introductions have finished, so the chair
        // never has to press anything mid-roll-call. During a pause, the pause
        // now returns to the meeting rather than the roll call.
        onRollCallEnded: (namesHeard) => {
          setNamesHeard(namesHeard);
          if (phaseRef.current === 'paused') resumeToRef.current = 'recording';
          else setPhase('recording');
        },
        // The clock counts the audio captured here; the server's count lags
        // behind it, and following both made the timer flicker.
        onSecondsRecorded: () => {},
        onConnectionChange: setConnected,
        // Sent once per connection per limit, so a reconnect can repeat one.
        // Keep the strictest seen: the monthly limit says the most.
        onSpendLimit: (scope, message) =>
          setSpendLimit((prev) =>
            prev && SCOPE_RANK[prev.scope] >= SCOPE_RANK[scope] ? prev : { scope, message },
          ),
        onRefused: () => void recordingRefused(meta.id),
        onLiveGap: (start, end) => setLiveGaps((prev) => addGap(prev, { start, end })),
      });

      capturedBytesRef.current = 0;
      setElapsed(0);
      setPause(null);
      setContinued(null);
      setPauseGaps([]);
      setLiveGaps([]);
      setDebugLog([]);
      pendingInterruptionRef.current = null;

      const gen = ++recorderGenRef.current;
      const recorder = await startRecorder(recorderCallbacks(uplink, gen), deviceId);

      uplink.connect();
      uplinkRef.current = uplink;
      recorderRef.current = recorder;
      setDeviceLabel(recorder.deviceLabel);

      const guard = new ScreenLockGuard((held) => {
        if (wakeLockRef.current === guard) setWakeLockHeld(held);
      });
      wakeLockRef.current = guard;
      setWakeLockHeld(await guard.acquire());

      deviceIdRef.current = deviceId;
      await api.startMeeting(meta.id);
      setLiveLines([]);
      setDigest([]);
      setNamesHeard([]);
      setSpendLimit(null);
      setRecordingEnded(null);
      setPhase('roll_call');
      setView('recording');

      // From here interruptions pause. The mic may have been taken while the
      // meeting was being started.
      liveRef.current = true;
      const already = recorder.interruption();
      if (already) void pauseCapture(already);
    } catch (err) {
      liveRef.current = false;
      setError(micErrorMessage(err));
      await teardown();
    } finally {
      setBusy(false);
    }
  };

  // The backlog figure moves while nothing else does (a dropped connection).
  useEffect(() => {
    if (view !== 'recording' || recordingEnded) return;
    const id = window.setInterval(() => {
      setPendingBytes(uplinkRef.current?.pendingBytes ?? 0);
    }, 1000);
    return () => window.clearInterval(id);
  }, [view, recordingEnded]);

  // A meeting in progress must survive a stray back-swipe or tab close.
  useEffect(() => {
    if (view !== 'recording' || recordingEnded) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [view, recordingEnded]);

  /** Stop the recorder and let go of the mic. Its later events are ignored. */
  const releaseMic = async () => {
    const recorder = recorderRef.current;
    recorderRef.current = null;
    recorderGenRef.current++;
    setLevel(0);
    await recorder?.stop().catch(() => {});
  };

  /** Stop retrying the pause request: the person has acted. */
  const cancelPauseRequest = () => {
    pauseTokenRef.current++;
    wakePauseRetryRef.current?.();
  };

  /** Wait for the pause in progress, but never long: the person is waiting. */
  const settlePause = async () => {
    const task = pauseTaskRef.current;
    if (task) await Promise.race([task, delay(5_000)]);
  };

  /**
   * The server closed the audio connection for good: the meeting was stopped
   * elsewhere (another tab or phone), or cannot take audio at all. Recording
   * into it would capture nothing, so the microphone goes off, and the screen
   * says so with what the meeting is doing now.
   */
  const recordingRefused = async (id: string) => {
    liveRef.current = false;
    cancelPauseRequest();
    setRecordingEnded({ now: null });
    await releaseMic();
    // Already closed itself; dropping it stops anything sending to it.
    uplinkRef.current = null;
    await wakeLockRef.current?.release().catch(() => {});
    wakeLockRef.current = null;
    setLevel(0);
    setPendingBytes(0);
    const next = await loadSnapshot(id, true);
    setRecordingEnded({
      now: next
        ? `It now says: ${statusLabel(next.meta.status)}.`
        : 'The meeting could not be found.',
    });
  };

  const teardown = async () => {
    liveRef.current = false;
    cancelPauseRequest();
    await releaseMic();
    // Closing the uplink matters as much as stopping the mic. Left open it
    // reconnects forever, and a retry would leave the orphan still owning React
    // state -- dragging the timer backwards and fighting over the status pill.
    uplinkRef.current?.close();
    uplinkRef.current = null;
    await wakeLockRef.current?.release().catch(() => {});
    wakeLockRef.current = null;
  };

  const finishRollCall = async () => {
    if (!meta) return;
    setBusy(true);
    try {
      await api.rollCallDone(meta.id);
      if (phaseRef.current === 'roll_call') setPhase('recording');
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  /**
   * Tell the server the meeting is paused, and keep trying until it hears, or
   * until the person acts (Continue, Resume, End meeting). The request is safe
   * to repeat. A refusal (4xx) is not retried: the meeting is not in a state
   * that can pause, and saying so beats trying forever.
   */
  const tellServerPaused = async (id: string, reason: PauseReason) => {
    const token = ++pauseTokenRef.current;
    let wait = 1_000;
    for (;;) {
      logEvent(`pause request (${reason})`);
      try {
        await api.pauseMeeting(id, reason);
        if (token !== pauseTokenRef.current) {
          // Recording continued while this was in flight: the server must not
          // stay paused behind a screen that says recording.
          if (phaseRef.current !== 'paused') void api.resumeMeeting(id).catch(() => {});
          return;
        }
        logEvent('pause request ok');
        if (pauseRef.current?.retrying) setPause({ ...pauseRef.current, retrying: false });
        return;
      } catch (err) {
        if (token !== pauseTokenRef.current) return;
        if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 429) {
          logEvent(`pause request refused (${err.status})`);
          setError(`${message(err)} — recording has stopped, but the server was not told.`);
          return;
        }
        logEvent('pause request failed; trying again');
        if (pauseRef.current && !pauseRef.current.retrying) {
          setPause({ ...pauseRef.current, retrying: true });
        }
        await new Promise<void>((resolve) => {
          const timer = window.setTimeout(done, wait);
          function done() {
            window.clearTimeout(timer);
            wakePauseRetryRef.current = null;
            resolve();
          }
          wakePauseRetryRef.current = done;
        });
        if (token !== pauseTokenRef.current) return;
        wait = Math.min(10_000, wait * 2);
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
    const id = meta?.id;
    if (!id || !liveRef.current) return Promise.resolve();

    if (resumingRef.current) {
      // Act on it once the resume in progress has finished.
      pendingInterruptionRef.current = reason;
      return Promise.resolve();
    }

    if (phaseRef.current === 'paused' || pausingRef.current) {
      // Already paused. If the mic held for the cause to clear has now gone
      // for good, let it go, and say why the screen's advice changed.
      const current = pauseRef.current;
      if (!keepsMic(reason) && reason !== 'manual' && recorderRef.current) {
        logEvent(`while paused: ${reason}; releasing the mic`);
        void releaseMic();
        if (current && keepsMic(current.reason)) setPause({ ...current, reason });
      }
      return Promise.resolve();
    }

    pausingRef.current = true;
    const task = (async () => {
      const from: ResumeTo = phaseRef.current === 'roll_call' ? 'roll_call' : 'recording';
      resumeToRef.current = from;
      if (reason !== 'manual') navigator.vibrate?.(200);

      // The screen says paused at once, whatever the server says: showing
      // "recording" over a dead microphone is the one state the chair must
      // never be left in.
      const at = secondsFromBytes(capturedBytesRef.current);
      setPause({ reason, at, since: Date.now(), retrying: false });
      setPauseGaps((prev) => [...prev, { at, reason, pausedAt: new Date().toISOString(), resumeTo: from }]);
      setContinued(null);
      setPhase('paused');
      setLevel(0);

      if (!keepsMic(reason)) await releaseMic();
      // Let what was captured reach the server before it records where the
      // pause is.
      await uplinkRef.current?.drain(5_000);
      await tellServerPaused(id, reason);
    })().finally(() => {
      pausingRef.current = false;
      if (pauseTaskRef.current === task) pauseTaskRef.current = null;
    });
    pauseTaskRef.current = task;
    return task;
  };

  /**
   * Back from a pause to the phase it paused from. Continue recording first
   * tries the mic held through the interruption (one tap), then falls back to
   * a new recorder, which asks for the mic again. 'auto' is the cause having
   * cleared by itself: it only ever uses the held mic.
   */
  const resumeCapture = async (how: 'tap' | 'auto') => {
    const id = meta?.id;
    if (!id || resumingRef.current || phaseRef.current !== 'paused') return;
    resumingRef.current = true;
    pendingInterruptionRef.current = null;
    setBusy(true);
    if (how === 'tap') setError(null);
    logEvent(how === 'auto' ? 'continue: the cause cleared' : 'continue: tapped');

    cancelPauseRequest();
    await settlePause();
    const paused = pauseRef.current;
    if (!liveRef.current || phaseRef.current !== 'paused') {
      resumingRef.current = false;
      setBusy(false);
      return;
    }

    try {
      const uplink = uplinkRef.current;
      if (!uplink) throw new Error('Connection was lost. End the meeting and try again.');

      let recorder = recorderRef.current;
      if (recorder && !(await recorder.resumeContext())) {
        logEvent('the held mic cannot continue');
        if (how === 'auto') return;
        await releaseMic();
        recorder = null;
        // What the released recorder reported is no longer about this one.
        pendingInterruptionRef.current = null;
      }
      if (!recorder) {
        if (how === 'auto') return;
        // Never two capture graphs at once: they would interleave two PCM
        // streams into one socket and corrupt the recording. releaseMic() has
        // cleared any earlier one.
        const gen = ++recorderGenRef.current;
        recorder = await startRecorder(recorderCallbacks(uplink, gen), deviceIdRef.current);
        recorderRef.current = recorder;
        setDeviceLabel(recorder.deviceLabel);
      }

      logEvent('resume request');
      let resumedTo: ResumeTo = resumeToRef.current;
      try {
        const updated = await api.resumeMeeting(id);
        // The server's word on the phase wins: the roll call may have ended
        // while paused, and then the meeting resumes to recording.
        if (updated.status === 'roll_call' || updated.status === 'recording') {
          resumedTo = updated.status;
        }
      } catch (err) {
        // The microphone is live but the server does not know the meeting
        // resumed. Rather than leave it capturing behind a screen that says
        // nothing is being recorded, release it and stay honestly paused.
        logEvent('resume request failed');
        await releaseMic();
        throw err;
      }
      logEvent('resume request ok');

      const resumedAt = new Date().toISOString();
      setPauseGaps((prev) =>
        prev.map((gap, i) => (i === prev.length - 1 && !gap.resumedAt ? { ...gap, resumedAt } : gap)),
      );
      if (paused && paused.reason !== 'manual') setContinued(continuedText(Date.now() - paused.since));
      setPause(null);
      setPhase(resumedTo);

      // Something stopped capture again while it was being restored: acted on
      // below, once this resume is over.
      pendingInterruptionRef.current ??= recorder.interruption();
    } catch (err) {
      const name = (err as { name?: string })?.name;
      setError(
        name === 'NotReadableError' && paused && paused.reason !== 'manual'
          ? MIC_STILL_IN_USE
          : micErrorMessage(err),
      );
    } finally {
      resumingRef.current = false;
      setBusy(false);
      // An interruption during the resume: pause again, or, if still paused,
      // let go of a mic that has now gone for good.
      const again = pendingInterruptionRef.current;
      pendingInterruptionRef.current = null;
      if (again) void pauseCapture(again);
    }
  };

  /** D1: the cause cleared by itself and the context is running, so carry on. */
  const captureRestored = () => {
    const recorder = recorderRef.current;
    const paused = pauseRef.current;
    if (phaseRef.current !== 'paused' || !paused || !keepsMic(paused.reason) || !recorder) return;
    if (recorder.interruption() !== null || recorder.contextState() !== 'running') return;
    void resumeCapture('auto');
  };

  handlersRef.current = {
    interrupted: (reason) => void pauseCapture(reason),
    restored: captureRestored,
  };

  const stopRecording = async () => {
    if (!meta) return;
    setStopping(true);
    setError(null);
    try {
      // Nothing pauses or continues from here on.
      liveRef.current = false;
      cancelPauseRequest();
      await settlePause();
      // Stop the mic first so no new audio arrives, then let the backlog drain
      // before telling the server the meeting is over -- otherwise it starts
      // transcribing while the last minute is still in flight. The drain has
      // to come before the uplink is closed: teardown() closes it, and a
      // closed uplink drops its queue, which during a reconnect is up to five
      // minutes of the meeting. The server refuses audio once /stop has closed
      // the recording file, so the socket is closed, and its close answered,
      // before /stop is sent.
      await releaseMic();
      const uplink = uplinkRef.current;
      if (uplink) {
        await uplink.drain();
        await uplink.closeAndWait();
      }
      await teardown();

      await api.stopMeeting(meta.id);
      setPause(null);
      setView('review');
    } catch (err) {
      setError(message(err));
    } finally {
      setStopping(false);
    }
  };

  /* ----------------------------------------------------------- review --- */

  /**
   * `quiet` is for the background poll: a dropped request there is retried on
   * the next tick, and reporting it would leave a stale error on screen.
   */
  const loadSnapshot = useCallback(async (id: string, quiet = false) => {
    try {
      const next = await api.getMeeting(id);
      setSnapshot(next);
      setMeta(next.meta);
      return next;
    } catch (err) {
      if (!quiet) setError(message(err));
      return null;
    }
  }, []);

  // Poll while the server is working. Transcribing an hour of audio takes a
  // few minutes, and the phone cannot hold a request open that long.
  //
  // The status has to be a dependency. Polling stops at awaiting_speakers by
  // design, and confirming the names moves the server to drafting -- but none
  // of view, id or loadSnapshot change when that happens, so without this the
  // effect never re-runs, the loop stays dead, and the meeting sits on a
  // spinner forever while its minutes finish on the server. That is the happy
  // path of every meeting.
  useEffect(() => {
    if (view !== 'review' || !meta) return;

    let cancelled = false;
    const tick = async () => {
      if (cancelled) return;
      const next = await loadSnapshot(meta.id, true);
      const status = next?.meta.status;
      if (
        !cancelled &&
        status &&
        // 'uploaded' waits for the person to agree; nothing moves until then.
        !['complete', 'failed', 'awaiting_speakers', 'uploaded'].includes(status)
      ) {
        // An uploaded recording's live text arrives by this poll, so it runs faster.
        const replay = status === 'converting' || status === 'replaying';
        window.setTimeout(tick, replay ? 2000 : 3000);
      }
    };
    void tick();
    return () => {
      cancelled = true;
    };
  }, [view, meta?.id, snapshot?.meta.status, loadSnapshot]);

  // The confirm screen needs the offer. Straight after an upload it came with
  // the finish; after a reload, or a refused start, it is fetched again.
  const offerMeetingId = uploadOffer?.meta.id;
  useEffect(() => {
    if (view !== 'review' || snapshot?.meta.status !== 'uploaded') return;
    const id = snapshot.meta.id;
    if (offerMeetingId === id) return;
    let cancelled = false;
    void api.uploadOffer(id).then(
      (offer) => {
        if (!cancelled) setUploadOffer(offer);
      },
      (err: unknown) => {
        if (!cancelled) setError(message(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [view, snapshot?.meta.id, snapshot?.meta.status, offerMeetingId]);

  /**
   * Every byte is in and the server is converting the file. The poll takes it
   * from here: converting, then the confirm screen once it is `uploaded`.
   */
  const uploadFinished = async (next: MeetingMeta) => {
    setUploadFile(null);
    setUploadOffer(null);
    setMeta(next);
    setSnapshot(null);
    setError(null);
    setView('review');
    await loadSnapshot(next.id);
  };

  // The server sends an upload back to setup when it restarted before the
  // recording was ready (its error says so). The file has to be chosen again,
  // which is the upload screen's job.
  useEffect(() => {
    if (view !== 'review' || !snapshot) return;
    if (snapshot.meta.source === 'upload' && snapshot.meta.status === 'setup') {
      setError(null);
      setView('upload');
    }
  }, [view, snapshot]);

  const processUpload = async () => {
    if (!meta) return;
    setBusy(true);
    setError(null);
    try {
      await api.processUpload(meta.id);
      // The snapshot now says "converting", which restarts the polling loop.
      await loadSnapshot(meta.id);
    } catch (err) {
      setError(message(err));
      // A refusal for spending may have changed the offer: fetch it again.
      setUploadOffer(null);
      await loadSnapshot(meta.id, true);
    } finally {
      setBusy(false);
    }
  };

  const confirmSpeakers = async (speakers: SpeakerConfirmation[]) => {
    if (!meta) return;
    setBusy(true);
    setError(null);
    try {
      await api.confirmSpeakers(meta.id, speakers);
      await loadSnapshot(meta.id);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  const openMeeting = async (id: string) => {
    setError(null);
    setUploadFile(null);
    setUploadNotice(null);
    const next = await loadSnapshot(id);
    if (!next) return;
    // An upload that has not finished goes back to the upload, to carry on.
    setView(next.meta.source === 'upload' && next.meta.status === 'setup' ? 'upload' : 'review');
  };

  const retranscribe = async () => {
    if (!meta) return;
    // From a failure there is nothing to lose. From finished minutes there is:
    // the transcript, the speaker mapping and any names a human corrected all
    // get regenerated from the audio.
    // A failure that left a transcript behind has something to lose as well.
    const savedWork =
      meta.status !== 'failed' ||
      !['transcribing', 'converting'].includes(snapshot?.retry?.from ?? 'transcribing');
    if (
      savedWork &&
      !window.confirm(
        'Re-process the whole recording? The transcript, minutes and any corrected speaker names will be regenerated from scratch.',
      )
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.retranscribe(meta.id);
      // The snapshot now says "transcribing", which restarts the polling loop.
      await loadSnapshot(meta.id);
    } catch (err) {
      setError(message(err));
      // A 409 usually means another tab or the server got there first. Show
      // what the meeting is doing now, under the message.
      await loadSnapshot(meta.id, true);
    } finally {
      setBusy(false);
    }
  };

  /** Carry on a failed meeting from where it stopped, reusing the saved work. */
  const retry = async () => {
    if (!meta) return;
    setBusy(true);
    setError(null);
    try {
      await api.retry(meta.id);
      await loadSnapshot(meta.id);
    } catch (err) {
      // Converting again found the uploaded file gone: the server has put the
      // meeting back to setup, and the upload screen asks for the file.
      if (err instanceof ApiError && err.status === 409 && err.receivedBytes === 0) {
        setUploadNotice(err.message);
      } else {
        setError(message(err));
      }
      await loadSnapshot(meta.id, true);
    } finally {
      setBusy(false);
    }
  };

  /** Redraft from the saved transcript and names; the names a person corrected stay. */
  const redraft = async () => {
    if (!meta) return;
    setBusy(true);
    setError(null);
    try {
      await api.regenerate(meta.id);
      await loadSnapshot(meta.id);
    } catch (err) {
      setError(message(err));
      await loadSnapshot(meta.id, true);
    } finally {
      setBusy(false);
    }
  };

  const reset = () => {
    setMeta(null);
    setSnapshot(null);
    setUploadFile(null);
    setUploadOffer(null);
    setUploadNotice(null);
    setLiveLines([]);
    setDigest([]);
    setElapsed(0);
    setPhase('roll_call');
    setPause(null);
    setContinued(null);
    setPauseGaps([]);
    setLiveGaps([]);
    setDebugLog([]);
    setRecordingEnded(null);
    setError(null);
    setView('home');
  };

  /* ------------------------------------------------------------ render --- */

  return (
    <div className="app">
      {view === 'home' && (
        <Home
          meetings={meetings}
          monthUsage={monthUsage}
          error={error}
          onNew={() => {
            setError(null);
            setView('setup');
          }}
          onOpen={openMeeting}
        />
      )}

      {view === 'setup' && (
        <Setup onStart={createMeeting} onCancel={reset} busy={busy} error={error} />
      )}

      {view === 'upload' && meta && (
        <>
          <button className="back-link" onClick={reset}>
            ← All meetings
          </button>
          <Upload
            // A different meeting starts afresh, not part-way through another's upload.
            key={meta.id}
            meta={meta}
            initialFile={uploadFile}
            notice={uploadNotice}
            onFinished={uploadFinished}
            onLeave={reset}
          />
        </>
      )}

      {view === 'preflight' && meta && (
        <Preflight
          meta={meta}
          starting={busy}
          error={error}
          onStart={beginRecording}
          onBack={() => setView('setup')}
        />
      )}

      {view === 'recording' && meta && (
        <>
          {error && <div className="banner error">{error}</div>}
          <Recording
            meta={meta}
            phase={phase}
            elapsed={elapsed}
            level={level}
            connected={connected}
            liveLines={liveLines}
            digest={digest}
            namesHeard={namesHeard}
            pendingBytes={pendingBytes}
            deviceLabel={deviceLabel}
            wakeLockHeld={wakeLockHeld}
            wakeLockSupported={ScreenLockGuard.supported}
            spendLimit={spendLimit}
            ended={recordingEnded}
            onOpenMeeting={() => void openMeeting(meta.id)}
            onLeave={reset}
            busy={busy || stopping}
            pause={pauseNotice(pause)}
            continued={continued}
            onDismissContinued={() => setContinued(null)}
            pauseGaps={pauseGaps}
            liveGaps={liveGaps}
            debugLog={debug ? debugLog : null}
            onRollCallDone={finishRollCall}
            onPause={() => void pauseCapture('manual')}
            onResume={() => void resumeCapture('tap')}
            onStop={stopRecording}
          />
        </>
      )}

      {view === 'review' && (
        <Review
          snapshot={snapshot}
          uploadOffer={uploadOffer}
          busy={busy}
          error={error}
          onProcessUpload={processUpload}
          onConfirmSpeakers={confirmSpeakers}
          onRetry={retry}
          onRedraft={redraft}
          onRetranscribe={retranscribe}
          onNew={reset}
        />
      )}
    </div>
  );
}

/* ------------------------------------------------------------ subviews --- */

function Home({
  meetings,
  monthUsage,
  error,
  onNew,
  onOpen,
}: {
  meetings: MeetingMeta[];
  monthUsage: MonthUsage | null;
  error: string | null;
  onNew: () => void;
  onOpen: (id: string) => void;
}) {
  const needsAttention = meetings.filter(needsYou).length;

  return (
    <>
      <div>
        <p className="eyebrow">In-person · Cantonese &amp; English</p>
        <h1>Minutes</h1>
      </div>
      <p className="sub">
        Records the meeting, or takes a recording you already have, and drafts the
        formal minutes from it.
      </p>

      {error && <div className="banner error">{error}</div>}

      <button className="btn-primary" onClick={onNew}>
        Start a meeting
      </button>

      <div className="section">
        <h2>
          Past meetings
          {needsAttention > 0 && (
            <span className="badge medium" style={{ marginLeft: 8 }}>
              {needsAttention} need{needsAttention === 1 ? 's' : ''} you
            </span>
          )}
        </h2>

        {meetings.length === 0 ? (
          <p className="empty-state">
            No meetings yet.
            <br />
            Put the phone flat in the middle of the table before you start.
          </p>
        ) : (
          <div className="stack">
            {meetings.map((m) => (
              <button className="meeting-item" key={m.id} onClick={() => onOpen(m.id)}>
                <span>
                  <strong>{m.title}</strong>
                  <div className="meta">
                    {formatShortDate(m.date)}
                    {listSeconds(m) ? ` · ${Math.round(listSeconds(m) / 60)} min` : ''}
                    {m.source === 'upload' && <span className="source-tag">Uploaded</span>}
                  </div>
                </span>
                <span className={`badge ${needsYou(m) ? 'medium' : statusTone(m.status)}`}>
                  {listLabel(m)}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>

      {monthUsage && <p className="footer-note month-spend">{spendLine(monthUsage)}</p>}

      <p className="footer-note">
        Audio is processed by Gemini on Vertex AI in your own Google Cloud
        project, and deleted once the minutes are drafted.
      </p>
    </>
  );
}

interface ReviewProps {
  snapshot: MeetingSnapshot | null;
  uploadOffer: UploadOffer | null;
  busy: boolean;
  error: string | null;
  onProcessUpload: () => void;
  onConfirmSpeakers: (speakers: SpeakerConfirmation[]) => void;
  onRetry: () => void;
  onRedraft: () => void;
  onRetranscribe: () => void;
  onNew: () => void;
}

function Review(props: ReviewProps) {
  // The one piece of navigation every review state needs: a way back to the
  // list. Without it, opening an old meeting was a dead end -- the only exits
  // were buttons at the bottom of a long document, or none at all while the
  // pipeline was still working.
  return (
    <>
      <button className="back-link" onClick={props.onNew}>
        ← All meetings
      </button>
      {/* Whatever was just tried and refused -- including "already being
          processed" -- sits above whatever the meeting is doing now. */}
      {props.error && (
        <div className="banner error" role="alert">
          {props.error}
        </div>
      )}
      <ReviewBody {...props} />
    </>
  );
}

function ReviewBody({
  snapshot,
  uploadOffer,
  busy,
  onProcessUpload,
  onConfirmSpeakers,
  onRetry,
  onRedraft,
  onRetranscribe,
  onNew,
}: ReviewProps) {
  if (!snapshot) {
    return (
      <div className="center">
        <div className="spinner" />
        <p className="sub">Loading…</p>
      </div>
    );
  }

  const { meta, speakers, transcript, minutes, markdown } = snapshot;

  if (meta.status === 'uploaded') {
    return (
      <ConfirmUpload
        // A fresh tick box for each meeting.
        key={meta.id}
        meta={meta}
        offer={uploadOffer?.meta.id === meta.id ? uploadOffer : null}
        busy={busy}
        onProcess={onProcessUpload}
      />
    );
  }

  if (meta.status === 'converting' || meta.status === 'replaying') {
    return <Processing key={meta.id} snapshot={snapshot} />;
  }

  if (meta.status === 'failed') {
    const { retry } = snapshot;
    return (
      <>
        <div>
          <p className="eyebrow">{meta.title}</p>
          <h1>Something went wrong</h1>
        </div>
        <div className="banner error">{meta.error ?? 'Unknown error'}</div>
        <p className="sub">
          {/* Whether the uploaded file is still there is only known when Try
              again asks for it, so this is worded to be true either way. */}
          {retry?.from === 'converting'
            ? 'Try again converts the uploaded file again, if it is still on the server. If it is not, you will be asked to choose the same file again.'
            : retry && retry.from !== 'transcribing'
              ? 'The work done so far is saved, so this can carry on from where it stopped.'
              : retry || snapshot.audioAvailable
                ? 'The recording is still on the server, so nothing is lost — this can be retried.'
                : 'The recording is no longer available.'}
        </p>
        {retry && (
          <div className="stack">
            <button
              className="btn-primary"
              onClick={onRetry}
              // No room for the first call: it would only stop again at once.
              // Converting again is free (offered at $0), so no limit stops it.
              disabled={busy || (retry.from !== 'converting' && runBlocked(retry))}
            >
              {busy ? 'Starting…' : 'Try again'}
            </button>
            <p className="retry-note">
              {retryFromText(retry.from)}
              {retry.from !== 'converting' && ` ${runCostText(retry)}`}
            </p>
          </div>
        )}
        {snapshot.audioAvailable && (
          <button
            className={retry ? 'btn-ghost' : 'btn-primary'}
            onClick={onRetranscribe}
            disabled={busy}
          >
            {retry
              ? 'Re-process the recording from scratch'
              : busy
                ? 'Starting…'
                : 'Re-process the recording'}
          </button>
        )}
        <AiCost usage={snapshot.usage} />
      </>
    );
  }

  if (meta.status === 'awaiting_speakers') {
    return (
      <>
        <Speakers
          meetingId={meta.id}
          speakers={speakers}
          samples={snapshot.speakerSamples ?? null}
          expectedAttendees={meta.expectedAttendees}
          audioAvailable={snapshot.audioAvailable}
          source={meta.source ?? 'microphone'}
          busy={busy}
          onConfirm={onConfirmSpeakers}
        />
        {meta.liveLimit && <p className="hint">{liveLimitText(meta.liveLimit)}</p>}
        <AiCost usage={snapshot.usage} />
      </>
    );
  }

  if (meta.status === 'complete' && minutes && markdown) {
    return (
      <MinutesView
        meetingId={meta.id}
        audioAvailable={snapshot.audioAvailable}
        minutes={minutes}
        markdown={markdown}
        transcript={transcript}
        pauses={meta.pauses}
        durationSeconds={meta.durationSeconds}
        usage={snapshot.usage}
        redraftError={meta.error}
        failedStage={meta.failedStage}
        failedReason={meta.failedReason}
        redraft={snapshot.redraft ?? null}
        busy={busy}
        onRedraft={onRedraft}
        onRetranscribe={onRetranscribe}
        onNew={onNew}
      />
    );
  }

  return (
    <div className="center">
      <div className="spinner" />
      <div>
        <p className="eyebrow">{meta.title}</p>
        <h1>{statusLabel(meta.status)}</h1>
      </div>
      <p className="sub" style={{ textAlign: 'center' }}>
        {meta.progress ?? 'Working…'}
      </p>
      {meta.liveLimit && <div className="banner warn">{liveLimitText(meta.liveLimit)}</div>}
      <p className="hint" style={{ textAlign: 'center' }}>
        {meta.durationSeconds
          ? `${Math.round(meta.durationSeconds / 60)} minutes of audio. `
          : ''}
        Keep this screen open if you can — it holds the server awake. Locking
        the phone will not lose anything, but it may pause until you come back.
      </p>
      <AiCost usage={snapshot.usage} />
    </div>
  );
}

/* ------------------------------------------------------------- helpers --- */

/**
 * The server's figure is a true ceiling, retries included, so it is worded as
 * one. Zero means the limits leave nothing to spend.
 */
/** How much a spending-limit notice says: the monthly limit outranks the rest. */
const SCOPE_RANK: Record<SpendScope, number> = { live: 0, meeting: 1, day: 2, month: 3 };

/** "This month: $1.20 of $13.00 · Today: $0.40 of $5.00 (estimated)". */
function spendLine(usage: MonthUsage): string {
  const part = (label: string, spent: number, limit: number) =>
    limit > 0
      ? `${label}: ${usd(spent)} of ${usd(limit)}${spent >= limit ? ' (limit reached)' : ''}`
      : `${label}: AI switched off (limit $0)`;
  const month = part('This month', usage.usd, usage.limitUsd);
  // An older server sends no day.
  const day = usage.day ? ` · ${part('Today', usage.day.usd, usage.day.limitUsd)}` : '';
  return `${month}${day} (estimated)`;
}

function statusLabel(status: MeetingMeta['status']): string {
  switch (status) {
    case 'setup':
      return 'Not started';
    case 'roll_call':
      return 'Roll call';
    case 'recording':
      return 'Recording';
    case 'paused':
      return 'Paused';
    case 'uploaded':
      return 'Ready to process';
    case 'converting':
      return 'Converting';
    case 'replaying':
      return 'Reading through';
    case 'transcribing':
      return 'Transcribing';
    case 'identifying':
      return 'Identifying speakers';
    case 'awaiting_speakers':
      return 'Needs your review';
    case 'drafting':
      return 'Drafting minutes';
    case 'complete':
      return 'Done';
    case 'failed':
      return 'Failed';
  }
}

/** An upload that stopped part-way is not "Not started": it has a file to finish. */
function listLabel(m: MeetingMeta): string {
  if (m.source === 'upload' && m.status === 'setup') return 'Upload not finished';
  return statusLabel(m.status);
}

/** Meetings that are waiting on a person, not on the server. */
function needsYou(m: MeetingMeta): boolean {
  return (
    m.status === 'awaiting_speakers' ||
    m.status === 'uploaded' ||
    (m.source === 'upload' && m.status === 'setup')
  );
}

/** An uploaded meeting knows its length from the file before the audio is converted. */
function listSeconds(m: MeetingMeta): number {
  return m.durationSeconds || m.upload?.durationSeconds || 0;
}

function statusTone(status: MeetingMeta['status']): string {
  if (status === 'complete') return 'high';
  if (status === 'failed') return 'low';
  if (status === 'awaiting_speakers') return 'medium';
  return '';
}

function formatShortDate(iso: string): string {
  const d = new Date(`${iso}T00:00:00`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/** What the recording screen needs to know about the pause in force. */
function pauseNotice(pause: PauseState | null): PauseNotice | null {
  return pause ? { reason: pause.reason, retrying: pause.retrying } : null;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * getUserMedia failures are cryptic and each one has a completely different
 * fix, so translate them into the thing the user actually has to go and do.
 */
function micErrorMessage(err: unknown): string {
  const name = (err as { name?: string })?.name;
  if (name === 'NotAllowedError') {
    return 'Microphone access was denied. Allow it in your browser settings for this site, then try again.';
  }
  if (name === 'NotFoundError') {
    return 'No microphone was found.';
  }
  if (name === 'NotReadableError') {
    return 'The microphone is in use by another app. Close it and try again.';
  }
  if (!window.isSecureContext) {
    return 'The microphone only works over HTTPS. Open this app on its https:// address, not an IP address.';
  }
  return message(err);
}
