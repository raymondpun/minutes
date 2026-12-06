import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { AUDIO_ACCEPT, finishUpload, formatMb, sendFile } from '../lib/upload';
import { ScreenLockGuard } from '../lib/wakeLock';
import type { MeetingMeta } from '../types';

interface Props {
  meta: MeetingMeta;
  /** The file chosen on the setup screen. Null after a reload: it is asked for again. */
  initialFile: File | null;
  /** Why the file is being asked for again, when the meeting's own error does not say. */
  notice?: string | null;
  /** Finish was accepted: the meeting as the server now has it, normally `converting`. */
  onFinished: (meta: MeetingMeta) => void;
  /** Back to the list. A part-sent upload carries on when the meeting is opened again. */
  onLeave: () => void;
}

type Phase =
  /** No file in hand: a reload, or a meeting opened from the list. */
  | 'needFile'
  | 'sending'
  /** The upload stopped after its retries; the file is still in hand. */
  | 'stopped'
  /** Every byte is in and the server is checking the file. */
  | 'checking'
  /** The server would not take the file as it is. */
  | 'rejected';

/**
 * Sends an uploaded recording in pieces, then has the server check it. The
 * server keeps what it has received, so a reload or a dropped connection only
 * costs choosing the same file again.
 */
export default function Upload({ meta, initialFile, notice, onFinished, onLeave }: Props) {
  const known = meta.upload;
  const allIn = Boolean(known && known.totalBytes > 0 && known.receivedBytes >= known.totalBytes);

  const [file, setFile] = useState<File | null>(initialFile);
  const [phase, setPhase] = useState<Phase>(
    allIn ? 'checking' : initialFile ? 'sending' : 'needFile',
  );
  const [sent, setSent] = useState(known?.receivedBytes ?? 0);
  // A meeting sent back to setup says why on itself: the server restarted
  // before the recording was ready, and the file has to be chosen again.
  const [error, setError] = useState<string | null>(meta.error ?? notice ?? null);
  const [deleting, setDeleting] = useState(false);
  /** Bumped to run the current phase again (Try again). */
  const [attempt, setAttempt] = useState(0);

  const sentRef = useRef(sent);
  const fileRef = useRef(file);
  fileRef.current = file;
  const onFinishedRef = useRef(onFinished);
  onFinishedRef.current = onFinished;

  const total = known?.totalBytes || file?.size || 0;

  // Send the file. Starts from the last known position; if the server is
  // somewhere else, its 409 says where, and sendFile carries on from there.
  useEffect(() => {
    if (phase !== 'sending' || !file) return;
    const controller = new AbortController();
    const release = holdScreenAwake();

    void sendFile(meta.id, file, {
      from: sentRef.current,
      signal: controller.signal,
      onProgress: (bytes) => {
        sentRef.current = bytes;
        setSent(bytes);
      },
    })
      .then(() => {
        if (!controller.signal.aborted) setPhase('checking');
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setError(message(err));
        setPhase('stopped');
      })
      .finally(release);

    return () => {
      controller.abort();
      release();
    };
  }, [phase, file, attempt, meta.id]);

  useEffect(() => {
    if (phase !== 'checking') return;
    let cancelled = false;
    void finishUpload(meta.id).then(
      (next) => {
        if (!cancelled) onFinishedRef.current(next);
      },
      (err: unknown) => {
        if (cancelled) return;
        // The server is missing part of the file: send the rest, or ask for
        // the file again if it is not in hand.
        if (err instanceof ApiError && err.status === 409 && err.receivedBytes !== undefined) {
          sentRef.current = err.receivedBytes;
          setSent(err.receivedBytes);
          setPhase(fileRef.current ? 'sending' : 'needFile');
          return;
        }
        setError(message(err));
        setPhase('rejected');
      },
    );
    return () => {
      cancelled = true;
    };
  }, [phase, attempt, meta.id]);

  // Leaving mid-upload is recoverable, but only by finding the file again.
  useEffect(() => {
    if (phase !== 'sending') return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [phase]);

  const chooseFile = (picked: File | null) => {
    if (!picked) return;
    if (picked.size === 0) {
      setError('This file is empty. Choose another.');
      return;
    }
    // A different file of the same size would be spliced onto the first one
    // without anyone noticing. Size is the only check the browser allows.
    if (known && known.totalBytes > 0 && picked.size !== known.totalBytes) {
      setError(
        `That is a different file: it is ${formatMb(picked.size)}, and the one being uploaded is ${formatMb(known.totalBytes)}${known.fileName ? ` (${known.fileName})` : ''}.`,
      );
      return;
    }
    setError(null);
    setFile(picked);
    setPhase('sending');
  };

  const tryAgain = () => {
    setError(null);
    setPhase(phase === 'rejected' ? 'checking' : 'sending');
    setAttempt((n) => n + 1);
  };

  const remove = async () => {
    if (!window.confirm('Delete this meeting and the part of the recording already sent?')) return;
    setDeleting(true);
    try {
      await api.deleteMeeting(meta.id);
      onLeave();
    } catch (err) {
      // 404 means the meeting exists nowhere: it was already deleted, for
      // example from another tab. That is the outcome asked for, so leave.
      if (err instanceof ApiError && err.status === 404) {
        onLeave();
        return;
      }
      setError(message(err));
      setDeleting(false);
    }
  };

  const fileName = file?.name || known?.fileName || '';
  const percent = total > 0 ? Math.min(100, Math.floor((sent / total) * 100)) : 0;

  return (
    <>
      <div>
        <p className="eyebrow">{meta.title}</p>
        <h1>{heading(phase)}</h1>
      </div>

      {phase === 'needFile' ? (
        <div className="card">
          <div className="field">
            <label htmlFor="resume-file">Recording</label>
            <p className="sub">
              {known && known.receivedBytes > 0
                ? `${formatMb(known.receivedBytes)} of ${formatMb(known.totalBytes)} was sent before the upload stopped. Choose the same file again to carry on.`
                : known && known.totalBytes > 0
                  ? 'Choose the same file again to upload it.'
                  : 'Choose the recording to upload.'}
            </p>
            <input
              id="resume-file"
              type="file"
              accept={AUDIO_ACCEPT}
              onChange={(e) => chooseFile(e.target.files?.[0] ?? null)}
            />
            {known?.fileName && <p className="hint">It was called {known.fileName}.</p>}
          </div>
        </div>
      ) : phase === 'checking' ? (
        <div className="center">
          <div className="spinner" />
          <p className="sub">Checking the recording…</p>
        </div>
      ) : (
        <div className="card">
          {fileName && <p className="upload-name">{fileName}</p>}
          <progress
            className="progress"
            value={sent}
            max={total || 1}
            aria-label="Upload progress"
          />
          <p className="progress-text">
            {formatMb(sent)} of {formatMb(total)} · {percent}%
          </p>
        </div>
      )}

      {error && (
        <div className="banner error" role="alert">
          {error}
        </div>
      )}

      {phase === 'sending' && (
        <p className="hint">
          Keep this screen open until the upload finishes. If it stops, open the meeting again
          from the list and choose the same file to carry on.
        </p>
      )}

      {phase === 'stopped' && (
        <p className="hint">What was sent is kept, so Try again carries on from where it stopped.</p>
      )}

      {phase === 'rejected' && (
        <p className="hint">
          If this app cannot read the file, delete this meeting and start again with another
          recording.
        </p>
      )}

      <div className="stack">
        {(phase === 'stopped' || phase === 'rejected') && (
          <button className="btn-primary" onClick={tryAgain} disabled={deleting}>
            {phase === 'rejected' ? 'Check again' : 'Try again'}
          </button>
        )}
        <button className="btn-ghost" onClick={onLeave} disabled={deleting}>
          {phase === 'sending' ? 'Stop and finish later' : 'Back to all meetings'}
        </button>
        {(phase === 'rejected' || phase === 'needFile' || phase === 'stopped') && (
          <button className="btn-link" onClick={remove} disabled={deleting}>
            {deleting ? 'Deleting…' : 'Delete this meeting'}
          </button>
        )}
      </div>
    </>
  );
}

function heading(phase: Phase): string {
  switch (phase) {
    case 'needFile':
      return 'Choose the recording';
    case 'sending':
      return 'Uploading the recording';
    case 'stopped':
      return 'The upload stopped';
    case 'checking':
      return 'Checking the recording';
    case 'rejected':
      return 'The recording was not accepted';
  }
}

/**
 * A phone that locks mid-upload stops sending. Hold the screen on where the
 * browser allows; the returned function lets go, and is safe to call twice.
 */
function holdScreenAwake(): () => void {
  const guard = new ScreenLockGuard();
  const acquiring = guard.acquire();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    // Release only once the request has settled, or a late grant would hold
    // the screen on after the upload ended.
    void acquiring.finally(() => guard.release());
  };
}

function message(err: unknown): string {
  if (err instanceof TypeError) return 'The connection dropped.';
  return err instanceof Error ? err.message : String(err);
}
