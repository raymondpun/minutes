import { useState } from 'react';
import AiCost from '../components/AiCost';
import LiveFeed, { type FeedTab } from '../components/LiveFeed';
import { liveLimitText } from '../lib/spend';
import { formatDuration } from '../lib/upload';
import type { MeetingSnapshot } from '../types';

/** Converting comes before consent: nothing is spent, and no live text exists yet. */
function Converting({ snapshot }: Props) {
  const { meta } = snapshot;
  return (
    <div className="recording">
      <div>
        <p className="eyebrow">{meta.title} · uploaded recording</p>
        <h1>Converting the recording</h1>
      </div>

      <div className="card">
        {/* No value: the bar shows work going on, not how far. */}
        <progress className="progress" aria-label="Converting the recording" />
        <p className="progress-text">
          {moreThan(meta.progress, 'Converting the recording') ?? 'Getting the file ready…'}
        </p>
      </div>

      <p className="hint">
        This costs nothing. When it is ready you will see the length and the most it can cost,
        and be asked to confirm before anything is processed. Keep this screen open if you can:
        it keeps the server awake.
      </p>
    </div>
  );
}

interface Props {
  /** Polled every 2 s by the parent while the status is converting or replaying. */
  snapshot: MeetingSnapshot;
}

/**
 * An uploaded recording being converted, then read through for live text and
 * summaries. When the status moves on, the parent shows the usual screens.
 */
export default function Processing({ snapshot }: Props) {
  return snapshot.meta.status === 'converting' ? (
    <Converting snapshot={snapshot} />
  ) : (
    <Replaying snapshot={snapshot} />
  );
}

function Replaying({ snapshot }: Props) {
  const { meta, live, digest } = snapshot;
  const [tab, setTab] = useState<FeedTab>('summary');
  const [query, setQuery] = useState('');

  const duration = meta.upload?.durationSeconds ?? meta.durationSeconds ?? 0;
  const replayed = Math.min(duration, Math.max(0, meta.upload?.replayedSeconds ?? 0));

  return (
    <div className="recording">
      <div>
        <p className="eyebrow">{meta.title} · uploaded recording</p>
        <h1>Reading through the recording</h1>
      </div>

      <div className="card">
        {/* Without a length, the bar shows work going on, not how far. */}
        {duration <= 0 ? (
          <progress className="progress" aria-label="Reading through the recording" />
        ) : (
          <progress
            className="progress"
            value={replayed}
            max={duration}
            aria-label="Progress through the recording"
          />
        )}
        <p className="progress-text">
          {moreThan(meta.progress, 'Reading through the recording') ??
            (duration > 0
              ? `${formatDuration(replayed) || '0 min'} of ${formatDuration(duration)}`
              : 'Starting…')}
        </p>
      </div>

      {meta.liveLimit && <div className="banner warn">{liveLimitText(meta.liveLimit)}</div>}

      <LiveFeed
        liveLines={live}
        digest={digest}
        tab={tab}
        onTabChange={setTab}
        query={query}
        onQueryChange={setQuery}
        summaryEmpty="A summary of each topic appears here as the recording is read through."
        transcriptEmpty="Live text appears here as the recording is read through."
      />

      <p className="hint">
        After this, the transcript and minutes are written. You can leave this screen and come
        back to it.
      </p>

      <AiCost usage={snapshot.usage} />
    </div>
  );
}

/** The server's progress line, unless it only repeats the heading above it. */
function moreThan(progress: string | undefined, heading: string): string | undefined {
  return progress && progress !== heading ? progress : undefined;
}
