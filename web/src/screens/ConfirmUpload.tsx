import { useState } from 'react';
import { runBlocked, runCostText } from '../lib/spend';
import { formatDuration } from '../lib/upload';
import type { MeetingMeta, UploadOffer } from '../types';

interface Props {
  meta: MeetingMeta;
  /** Null while it loads after a reload. */
  offer: UploadOffer | null;
  busy: boolean;
  onProcess: () => void;
}

/**
 * The last stop before an uploaded recording costs anything: how long it is,
 * the most it can cost, and the consent a live meeting gets from the
 * announcement on the preflight screen.
 */
export default function ConfirmUpload({ meta, offer, busy, onProcess }: Props) {
  const [agreed, setAgreed] = useState(false);

  const upload = offer?.meta.upload ?? meta.upload;
  const length = formatDuration(upload?.durationSeconds ?? meta.durationSeconds ?? 0);
  const blocked = offer ? runBlocked(offer) : false;

  return (
    <>
      <div>
        <p className="eyebrow">{meta.title}</p>
        <h1>Ready to process</h1>
      </div>

      <div className="card">
        {upload?.fileName && <p className="upload-name">{upload.fileName}</p>}
        <p className="sub">{length ? `Length: ${length}` : 'The recording has been checked.'}</p>
        {offer ? (
          !blocked && <p className="retry-note">{runCostText(offer)}</p>
        ) : (
          <p className="hint">Working out the cost…</p>
        )}
      </div>

      {offer && blocked && (
        <div className="banner warn" role="status">
          {runCostText(offer)}
        </div>
      )}

      <div className="card">
        <label className="check">
          <input
            type="checkbox"
            checked={agreed}
            onChange={(e) => setAgreed(e.target.checked)}
          />
          Everyone in this recording agreed to it being recorded and turned into minutes.
        </label>
      </div>

      <div className="stack">
        <button
          className="btn-primary"
          onClick={onProcess}
          disabled={busy || !agreed || !offer || blocked}
        >
          {busy ? 'Starting…' : 'Process recording'}
        </button>
        <p className="hint">
          The app reads through the recording for live text and summaries, then writes the
          transcript and minutes. You can leave this screen and come back to it.
        </p>
      </div>
    </>
  );
}
