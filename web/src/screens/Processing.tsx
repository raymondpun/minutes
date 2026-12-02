import { useState } from 'react';
import AiCost from '../components/AiCost';
import LiveFeed, { type FeedTab } from '../components/LiveFeed';
import { liveLimitText } from '../lib/spend';
import { formatDuration } from '../lib/upload';
import type { MeetingSnapshot } from '../types';

interface Props {
  /** Polled every 2 s by the parent while the status is converting or replaying. */
  snapshot: MeetingSnapshot;
}

/**
 * An uploaded recording being converted, then read through for live text and
 * summaries. When the status moves on, the parent shows the usual screens.
 */
export default function Processing({ snapshot }: Props) {
  const { meta, live, digest } = snapshot;
  const [tab, setTab] = useState<FeedTab>('summary');
  const [query, setQuery] = useState('');

  const converting = meta.status === 'converting';
  const duration = meta.upload?.durationSeconds ?? meta.durationSeconds ?? 0;
  const replayed = Math.min(duration, Math.max(0, meta.upload?.replayedSeconds ?? 0));

  return (
    <div className="recording">
      <div>
        <p className="eyebrow">{meta.title} · uploaded recording</p>
        <h1>{converting ? 'Converting the recording' : 'Reading through the recording'}</h1>
      </div>

      <div className="card">
        {/* No value while converting: the bar shows work going on, not how far. */}
        {converting || duration <= 0 ? (
          <progress className="progress" aria-label="Converting the recording" />
        ) : (
          <progress
            className="progress"
            value={replayed}
            max={duration}
            aria-label="Progress through the recording"
          />
        )}
        <p className="progress-text">
          {meta.progress ??
            (converting
              ? 'Getting the file ready…'
              : `${formatDuration(replayed) || '0 min'} of ${formatDuration(duration)}`)}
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
