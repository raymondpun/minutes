import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { gapsInTail, interleave, type GapRow } from '../lib/gaps';
import { formatElapsed } from '../lib/time';
import type { DigestBlock, LiveLine } from '../types';

/** No live text, or no recording, for a stretch: one line in the feed. */
export function GapLine({ row }: { row: GapRow }) {
  return (
    <p className="feed-gap">
      <span className="live-time">{formatElapsed(row.at)}</span>
      {row.text}
    </p>
  );
}

const NO_GAPS: GapRow[] = [];

export type FeedTab = 'summary' | 'transcript';

interface Props {
  liveLines: LiveLine[];
  /** Pauses and stretches with no live text, shown between the lines. */
  gaps?: GapRow[];
  digest: DigestBlock[];
  /** Held by the parent so it survives the feed being unmounted (a pause). */
  tab: FeedTab;
  onTabChange: (tab: FeedTab) => void;
  query: string;
  onQueryChange: (query: string) => void;
  /** Shown in the summary tab before the first block arrives. */
  summaryEmpty: string;
  /** Shown in the transcript tab before the first line arrives. */
  transcriptEmpty: string;
}

/**
 * The summary blocks and live text, in two tabs, with search over the text.
 * Used while recording and while an uploaded recording is read through.
 */
function LiveFeed({
  liveLines,
  gaps = NO_GAPS,
  digest,
  tab,
  onTabChange,
  query,
  onQueryChange,
  summaryEmpty,
  transcriptEmpty,
}: Props) {
  const feedRef = useRef<HTMLDivElement>(null);
  const pinnedToBottom = useRef(true);
  const [atBottom, setAtBottom] = useState(true);

  const searching = query.trim().length > 0;

  const visibleLines = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return liveLines;
    return liveLines.filter((l) => l.text.toLowerCase().includes(q));
  }, [liveLines, query]);

  // Reconciling a two hour transcript on every re-render is sustained
  // main-thread work on the same thread feeding the audio worklet. Only the
  // recent tail is mounted; a search still looks at every line, and the whole
  // transcript is safe on the server either way.
  const TAIL = 250;
  const truncated = !searching && visibleLines.length > TAIL;
  const rendered = useMemo(
    () => (truncated ? visibleLines.slice(-TAIL) : visibleLines),
    [truncated, visibleLines],
  );

  // Gap lines sit between the lines, but not in search results: they say
  // nothing that matches. In the tail, only the gaps that go within it,
  // including one just above its first line.
  const shownGaps = useMemo(() => {
    if (searching) return NO_GAPS;
    return truncated
      ? gapsInTail(visibleLines, visibleLines.length - TAIL, (line) => line.start, gaps)
      : gaps;
  }, [searching, truncated, visibleLines, gaps]);

  const lineElements = useMemo(
    () =>
      interleave(rendered, (line) => line.start, shownGaps).map((row) =>
        row.kind === 'gap' ? (
          <GapLine row={row.gap} key={row.gap.key} />
        ) : (
          <p className="live-line" key={`${row.item.start}-${row.index}`}>
            <span className="live-time">{formatElapsed(row.item.start)}</span>
            {searching ? highlight(row.item.text, query.trim()) : row.item.text}
          </p>
        ),
      ),
    [rendered, shownGaps, searching, query],
  );

  // Follow along, but never while the chair is reading back through it. Being
  // yanked to the bottom mid-sentence is exactly when this feature fails.
  useEffect(() => {
    const el = feedRef.current;
    if (el && pinnedToBottom.current && !searching) el.scrollTop = el.scrollHeight;
  }, [visibleLines, shownGaps, digest, searching, tab]);

  const onScroll = () => {
    const el = feedRef.current;
    if (!el) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    pinnedToBottom.current = bottom;
    setAtBottom(bottom);
  };

  const backToLive = () => {
    onQueryChange('');
    pinnedToBottom.current = true;
    requestAnimationFrame(() => {
      const el = feedRef.current;
      if (el) el.scrollTop = el.scrollHeight;
      setAtBottom(true);
    });
  };

  const rewound = searching || !atBottom;

  return (
    <>
      <div className="tabs" role="tablist">
        <button
          role="tab"
          aria-selected={tab === 'summary'}
          className={tab === 'summary' ? 'tab on' : 'tab'}
          onClick={() => onTabChange('summary')}
        >
          Summary{digest.length > 0 && ` (${digest.length})`}
        </button>
        <button
          role="tab"
          aria-selected={tab === 'transcript'}
          className={tab === 'transcript' ? 'tab on' : 'tab'}
          onClick={() => onTabChange('transcript')}
        >
          Transcript
        </button>
      </div>

      {tab === 'transcript' && liveLines.length > 2 && (
        <div className="feed-search">
          <input
            type="search"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder="Search what has been said…"
            aria-label="Search the live transcript"
          />
          {searching && (
            <span className="feed-count">
              {visibleLines.length} {visibleLines.length === 1 ? 'match' : 'matches'}
            </span>
          )}
        </div>
      )}

      <div className="feed-wrap">
        <div className="live-feed" ref={feedRef} onScroll={onScroll}>
          {tab === 'summary' ? (
            digest.length === 0 ? (
              <p className="feed-empty">{summaryEmpty}</p>
            ) : (
              digest.map((block, i) => <Block block={block} key={`${block.start}-${i}`} />)
            )
          ) : visibleLines.length === 0 && shownGaps.length === 0 ? (
            <p className="feed-empty">
              {searching ? `Nothing matching “${query.trim()}” yet.` : transcriptEmpty}
            </p>
          ) : (
            <>
              {truncated && (
                <p className="feed-truncated">
                  Showing the last {TAIL} lines. Search to reach anything earlier.
                </p>
              )}
              {lineElements}
            </>
          )}
        </div>

        {rewound &&
          (tab === 'summary' ? digest.length > 0 : liveLines.length + gaps.length > 0) && (
          <button className="back-to-live" onClick={backToLive}>
            ↓ Back to live
          </button>
        )}
      </div>
    </>
  );
}

// The recording screen re-renders ten times a second for the level meter. None
// of that touches the feed, so skip it.
export default memo(LiveFeed);

function Block({ block }: { block: DigestBlock }) {
  return (
    <section className="digest-block">
      <header className="digest-head">
        <span className="digest-time">
          {formatElapsed(block.start)}–{formatElapsed(block.end)}
        </span>
        <h3 className="digest-heading">
          {block.continuesPrevious && <span className="digest-cont">↳ </span>}
          {block.heading}
        </h3>
      </header>
      <ul className="digest-bullets">
        {block.bullets.map((b, i) => (
          <li key={i}>{b}</li>
        ))}
      </ul>
      {block.decisions.length > 0 && (
        <div className="digest-decisions">
          <span className="digest-decisions-label">Sounded decided</span>
          <ul>
            {block.decisions.map((d, i) => (
              <li key={i}>{d}</li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

/** Mark the matched span so a hit is findable inside a long block of text. */
function highlight(text: string, query: string) {
  const index = text.toLowerCase().indexOf(query.toLowerCase());
  if (index === -1) return text;
  return (
    <>
      {text.slice(0, index)}
      <mark>{text.slice(index, index + query.length)}</mark>
      {text.slice(index + query.length)}
    </>
  );
}
