import { useEffect, useRef, useState } from 'react';
import LiveFeed, { type FeedTab } from '../components/LiveFeed';
import { formatElapsed } from '../lib/time';
import type { DigestBlock, LiveLine, MeetingMeta, SpendScope } from '../types';

export type Phase = 'roll_call' | 'recording' | 'paused';

/** The strictest spending limit live text has hit during this recording. */
export interface SpendLimitNotice {
  scope: SpendScope;
  message: string;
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

  useEffect(() => {
    setHistory((prev) => [...prev.slice(1), phase === 'paused' ? 0 : level]);
  }, [level, phase]);

  // The roll call feed follows along unless someone has scrolled back up.
  useEffect(() => {
    const el = feedRef.current;
    if (el && pinnedToBottom.current) el.scrollTop = el.scrollHeight;
  }, [liveLines]);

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

        <Notices spendLimit={spendLimit} />

        <div className="live-feed" ref={feedRef} onScroll={onScroll}>
          {liveLines.length === 0 ? (
            <p className="feed-empty">
              Listening. Introductions will appear here within about twenty
              seconds — use that to check the far end of the table is being
              picked up before the meeting starts.
            </p>
          ) : (
            liveLines.map((line, i) => (
              <p className="live-line" key={`${line.start}-${i}`}>
                <span className="live-time">{formatElapsed(line.start)}</span>
                {line.text}
              </p>
            ))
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

        <button className="btn-ghost" onClick={onRollCallDone} disabled={busy}>
          Skip ahead — we’re done introducing
        </button>
        <p className="footer-note">
          This moves on by itself once the introductions stop, so you can leave
          the phone alone. Recording is already running and nothing said now is
          lost — anyone arriving late can still say their name aloud.
        </p>
      </div>
    );
  }

  /* -------------------------------------------------------------- paused -- */

  if (phase === 'paused') {
    return (
      <div className="recording">
        <div className="timer-block">
          <div className="timer">{formatElapsed(elapsed)}</div>
          <div className="timer-label">{meta.title}</div>
        </div>

        <Notices spendLimit={spendLimit} />

        <div className="paused-state">
          <span className="paused-mark">Paused</span>
          <p className="sub" style={{ textAlign: 'center' }}>
            The microphone is off and nothing is being recorded or transcribed.
            The room can see the phone is no longer listening.
          </p>
          <p className="hint" style={{ textAlign: 'center' }}>
            {formatElapsed(elapsed)} captured so far. Time spent paused does not
            appear in the recording.
          </p>
        </div>

        <div className="controls">
          <button className="btn-primary" onClick={onResume} disabled={busy}>
            {busy ? 'Resuming…' : 'Resume'}
          </button>
        </div>
        <button className="btn-ghost" onClick={onStop} disabled={busy}>
          End meeting & draft minutes
        </button>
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

      <Notices spendLimit={spendLimit} />

      <LiveFeed
        liveLines={liveLines}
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
function Notices({ spendLimit }: { spendLimit: SpendLimitNotice | null }) {
  return (
    <div className="notices" role="status" aria-live="polite">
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

function formatBacklog(bytes: number): string {
  // 16 kHz mono 16-bit = 32 kB per second.
  const seconds = Math.round(bytes / 32_000);
  return seconds >= 60 ? `${Math.round(seconds / 60)}m` : `${seconds}s`;
}
