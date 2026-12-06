import { useEffect, useMemo, useRef, useState } from 'react';
import LiveFeed, { GapLine, type FeedTab } from '../components/LiveFeed';
import { feedGapRows, interleave, type Gap, type PauseEntry } from '../lib/gaps';
import { logTime, pauseHeadline, savedUpToText, type DebugEntry } from '../lib/pauses';
import { formatElapsed } from '../lib/time';
import type { DigestBlock, LiveLine, MeetingMeta, PauseReason, SpendScope } from '../types';

export type Phase = 'roll_call' | 'recording' | 'paused';

/** The strictest spending limit live text has hit during this recording. */
export interface SpendLimitNotice {
  scope: SpendScope;
  message: string;
}

/** The pause in force. */
export interface PauseNotice {
  reason: PauseReason;
  /** The server has not been told yet, and is being asked again. */
  retrying: boolean;
}

/** The server stopped taking audio for this meeting. */
export interface RecordingEnded {
  /** What the meeting is doing now, once reloaded; null while that loads. */
  now: string | null;
}

interface Props {
  meta: MeetingMeta;
  phase: Phase;
  elapsed: number;
  level: number;
  connected: boolean;
  liveLines: LiveLine[];
  digest: DigestBlock[];
  namesHeard: string[];
  pendingBytes: number;
  deviceLabel: string;
  wakeLockHeld: boolean;
  wakeLockSupported: boolean;
  spendLimit: SpendLimitNotice | null;
  ended: RecordingEnded | null;
  busy: boolean;
  /** Set while paused. */
  pause: PauseNotice | null;
  /** "Recording continued…" after an automatic pause; null when there is none. */
  continued: string | null;
  onDismissContinued: () => void;
  /** This recording's pauses, shown as gap lines in the live feed. */
  pauseGaps: PauseEntry[];
  /** Merged stretches with no live text. */
  liveGaps: Gap[];
  /** The ?debug=1 event log; null when it is off. */
  debugLog: DebugEntry[] | null;
  onRollCallDone: () => void;
  onPause: () => void;
  onResume: () => void;
  onStop: () => void;
  onOpenMeeting: () => void;
  /** Back to the list. Offered only once recording has ended. */
  onLeave: () => void;
}

const BARS = 32;

export default function Recording({
  meta,
  phase,
  elapsed,
  level,
  connected,
  liveLines,
  digest,
  namesHeard,
  pendingBytes,
  deviceLabel,
  wakeLockHeld,
  wakeLockSupported,
  spendLimit,
  ended,
  busy,
  pause,
  continued,
  onDismissContinued,
  pauseGaps,
  liveGaps,
  debugLog,
  onRollCallDone,
  onPause,
  onResume,
  onStop,
  onOpenMeeting,
  onLeave,
}: Props) {
  const feedRef = useRef<HTMLDivElement>(null);
  const pinnedToBottom = useRef(true);
  const [history, setHistory] = useState<number[]>(() => new Array(BARS).fill(0));
  // Held here, not in the feed, so a pause does not reset the tab or search.
  const [tab, setTab] = useState<FeedTab>('summary');
  const [query, setQuery] = useState('');

  const gaps = useMemo(() => feedGapRows(pauseGaps, liveGaps), [pauseGaps, liveGaps]);
  const rollCallRows = useMemo(
    () => interleave(liveLines, (line) => line.start, gaps),
    [liveLines, gaps],
  );

  useEffect(() => {
    setHistory((prev) => [...prev.slice(1), phase === 'paused' ? 0 : level]);
  }, [level, phase]);

  // The roll call feed follows along unless someone has scrolled back up.
  useEffect(() => {
    const el = feedRef.current;
    if (el && pinnedToBottom.current) el.scrollTop = el.scrollHeight;
  }, [rollCallRows]);

  const onScroll = () => {
    const el = feedRef.current;
    if (!el) return;
    pinnedToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
  };

  const quiet = phase !== 'paused' && elapsed > 25 && history.every((v) => v < 0.02);

  /* --------------------------------------------------------------- ended -- */

  if (ended) {
    return (
      <div className="recording">
        <div className="timer-block">
          <div className="timer">{formatElapsed(elapsed)}</div>
          <div className="timer-label">{meta.title}</div>
        </div>

        <div className="paused-state" role="alert">
          <span className="paused-mark">Not recording</span>
          <p className="sub" style={{ textAlign: 'center' }}>
            This meeting is no longer recording, so the microphone has been turned off. It
            may have been ended on another phone or in another tab.
          </p>
          <p className="hint" style={{ textAlign: 'center' }}>
            {ended.now ?? 'Checking the meeting…'}
          </p>
        </div>

        <div className="stack">
          <button className="btn-primary" onClick={onOpenMeeting} disabled={ended.now === null}>
            Open the meeting
          </button>
          <button className="btn-ghost" onClick={onLeave}>
            All meetings
          </button>
        </div>
      </div>
    );
  }

  /* ------------------------------------------------------------ roll call - */

  if (phase === 'roll_call') {
    return (
      <div className="recording">
        <div>
          <p className="eyebrow">Step 1 · roll call · recording has started</p>
          <h1>Ask everyone to say their name</h1>
        </div>
        <p className="sub">
          Go round the table. One sentence each — “我係 Raymond, Finance” is
          plenty. This is how the minutes know who said what, and anyone who
          skips it will appear as an unidentified attendee.
        </p>

        <Meter history={history} level={level} quiet={quiet} note={deviceLabel} />

        <Notices spendLimit={spendLimit} continued={continued} onDismiss={onDismissContinued} />

        <div className="live-feed" ref={feedRef} onScroll={onScroll}>
          {rollCallRows.length === 0 ? (
            <p className="feed-empty">
              Listening. Introductions will appear here within about twenty
              seconds — use that to check the far end of the table is being
              picked up before the meeting starts.
            </p>
          ) : (
            rollCallRows.map((row) =>
              row.kind === 'gap' ? (
                <GapLine row={row.gap} key={row.gap.key} />
              ) : (
                <p className="live-line" key={`${row.item.start}-${row.index}`}>
                  <span className="live-time">{formatElapsed(row.item.start)}</span>
                  {row.item.text}
                </p>
              ),
            )
          )}
        </div>

        {namesHeard.length > 0 && (
          <div className="rollcall-voices">
            {namesHeard.map((name, i) => (
              <div className="voice-chip" key={`${name}-${i}`}>
                <span className="n">{i + 1}</span>
                {name}
              </div>
            ))}
          </div>
        )}

        <div className="controls">
          <button className="btn-secondary" onClick={onPause} disabled={busy}>
            Pause
          </button>
        </div>
        <button className="btn-ghost" onClick={onRollCallDone} disabled={busy}>
          Skip ahead — we’re done introducing
        </button>
        <p className="footer-note">
          This moves on by itself once the introductions stop, so you can leave
          the phone alone. Recording is already running and nothing said now is
          lost — anyone arriving late can still say their name aloud.
        </p>
        <DebugLog log={debugLog} />
      </div>
    );
  }

  /* -------------------------------------------------------------- paused -- */

  if (phase === 'paused') {
    // The Pause button's own wording, or why recording paused by itself.
    const headline = pause ? pauseHeadline(pause.reason) : null;
    return (
      <div className="recording">
        <div className="timer-block">
          <div className="timer">{formatElapsed(elapsed)}</div>
          <div className="timer-label">{meta.title}</div>
        </div>

        <Notices spendLimit={spendLimit} continued={null} onDismiss={onDismissContinued} />

        <div className="paused-state" role="alert">
          <span className="paused-mark">Paused</span>
          {headline ? (
            <>
              <p className="paused-headline">{headline}</p>
              <p className="sub" style={{ textAlign: 'center' }}>
                {savedUpToText(elapsed)}
              </p>
            </>
          ) : (
            <>
              <p className="sub" style={{ textAlign: 'center' }}>
                The microphone is off and nothing is being recorded or transcribed.
                The room can see the phone is no longer listening.
              </p>
              <p className="hint" style={{ textAlign: 'center' }}>
                {formatElapsed(elapsed)} captured so far. Time spent paused does not
                appear in the recording.
              </p>
            </>
          )}
          {pause?.retrying && (
            <p className="hint" style={{ textAlign: 'center' }}>
              The server has not been told about the pause yet. Trying again…
            </p>
          )}
        </div>

        <div className="controls">
          <button className="btn-primary" onClick={onResume} disabled={busy}>
            {busy ? 'Resuming…' : headline ? 'Continue recording' : 'Resume'}
          </button>
        </div>
        <button className="btn-ghost" onClick={onStop} disabled={busy}>
          End meeting & draft minutes
        </button>
        <DebugLog log={debugLog} />
      </div>
    );
  }

  /* ----------------------------------------------------------- recording -- */

  return (
    <div className="recording">
      <div className="timer-block">
        <div className="timer">{formatElapsed(elapsed)}</div>
        <div className="timer-label">
          <span className="rec-dot" aria-hidden />
          {meta.title}
        </div>
      </div>

      <Meter history={history} level={level} quiet={quiet} note={deviceLabel} />

      <div className="status-strip">
        <span className={`pill ${connected ? 'good' : 'warn'}`}>
          {connected ? 'Uploading' : 'Reconnecting'}
        </span>
        {pendingBytes > 64_000 && (
          <span className="pill warn">{formatBacklog(pendingBytes)} buffered</span>
        )}
        {!wakeLockHeld && <span className="pill warn">Screen may sleep</span>}
      </div>

      {!wakeLockHeld && (
        <div className="banner warn">
          {wakeLockSupported
            ? 'Could not keep the screen awake.'
            : 'This browser cannot keep the screen awake.'}{' '}
          Turn off auto-lock — <strong>if the phone locks, recording stops.</strong>
        </div>
      )}

      {!connected && (
        <div className="banner warn">
          Connection lost. Audio is buffering and will upload when it returns —
          keep recording.
        </div>
      )}

      <Notices spendLimit={spendLimit} continued={continued} onDismiss={onDismissContinued} />

      <LiveFeed
        liveLines={liveLines}
        gaps={gaps}
        digest={digest}
        tab={tab}
        onTabChange={setTab}
        query={query}
        onQueryChange={setQuery}
        summaryEmpty="A summary of each topic appears here every few minutes, so you can look back at what was covered without reading the whole transcript."
        transcriptEmpty="The raw transcript appears here as the meeting runs."
      />

      <div className="controls">
        <button className="btn-secondary" onClick={onPause} disabled={busy}>
          Pause
        </button>
        <button className="btn-primary" onClick={onStop} disabled={busy}>
          {busy ? 'Finishing…' : 'End meeting'}
        </button>
      </div>
      <DebugLog log={debugLog} />
    </div>
  );
}

const LIMIT_TEXT: Record<SpendScope, string> = {
  month: 'The monthly AI spending limit has been reached.',
  day:
    'Today’s AI spending limit has been reached. It resets at midnight UTC, and the ' +
    'transcript and minutes may have to wait until then.',
  meeting: 'This meeting’s AI spending limit has been reached.',
  live:
    'Live text has used its share of this meeting’s AI spending limit. The rest is kept ' +
    'for the transcript and minutes.',
};

/**
 * A spending limit only stops the live text. The chair's first worry is the
 * recording, so the notice says up front that it is still running.
 */
function Notices({
  spendLimit,
  continued,
  onDismiss,
}: {
  spendLimit: SpendLimitNotice | null;
  continued: string | null;
  onDismiss: () => void;
}) {
  return (
    <div className="notices" role="status" aria-live="polite">
      {continued && (
        <div className="banner warn notice-row">
          <span>{continued}</span>
          <button className="notice-dismiss" onClick={onDismiss} aria-label="Dismiss this notice">
            OK
          </button>
        </div>
      )}
      {spendLimit && (
        <div className="banner warn">
          <strong>Live text has paused. Recording continues.</strong>{' '}
          {LIMIT_TEXT[spendLimit.scope]}
        </div>
      )}
    </div>
  );
}

function Meter({
  history,
  level,
  quiet,
  note,
}: {
  history: number[];
  level: number;
  quiet: boolean;
  note: string;
}) {
  return (
    <div>
      <div className="vu" role="img" aria-label={`Input level ${Math.round(level * 100)}%`}>
        {history.map((value, i) => (
          <div
            key={i}
            className={`vu-bar${value > 0.55 ? ' hot' : value > 0.03 ? ' on' : ''}`}
            style={{ height: `${Math.max(4, Math.round(value * 48))}px` }}
          />
        ))}
      </div>
      <div className={`meter-note${quiet ? ' bad' : ''}`}>
        {quiet ? 'Hearing almost nothing — check the mic is not covered' : note}
      </div>
    </div>
  );
}

/**
 * ?debug=1: the recorder's last events with their times, for checking on a
 * phone what a call or a locked screen actually did. Event names and times
 * only.
 */
function DebugLog({ log }: { log: DebugEntry[] | null }) {
  if (!log) return null;
  return (
    <section className="debug-log" aria-label="Recorder events">
      <h2>Recorder events (newest first)</h2>
      {log.length === 0 ? (
        <p>None yet.</p>
      ) : (
        <ol>
          {[...log].reverse().map((entry, i) => (
            <li key={`${entry.at}-${i}`}>
              <time>{logTime(entry.at)}</time> {entry.text}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function formatBacklog(bytes: number): string {
  // 16 kHz mono 16-bit = 32 kB per second.
  const seconds = Math.round(bytes / 32_000);
  return seconds >= 60 ? `${Math.round(seconds / 60)}m` : `${seconds}s`;
}
