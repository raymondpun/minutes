import { useState } from 'react';
import type { CreateMeetingInput } from '../lib/api';
import { AUDIO_ACCEPT, formatMb } from '../lib/upload';

type Mode = 'record' | 'upload';

interface Props {
  /** `file` is set when the meeting comes from a recording rather than the microphone. */
  onStart: (input: CreateMeetingInput, file?: File) => void;
  onCancel: () => void;
  busy: boolean;
  error?: string | null;
}

/**
 * Filled in while people are sitting down. Everything is optional except the
 * title -- a form that blocks you from recording is a form that makes you miss
 * the first five minutes.
 */
export default function Setup({ onStart, onCancel, busy, error }: Props) {
  const [mode, setMode] = useState<Mode>('record');
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [location, setLocation] = useState('');
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));
  const [chair, setChair] = useState('');
  const [attendees, setAttendees] = useState('');
  const [apologies, setApologies] = useState('');
  const [agenda, setAgenda] = useState('');

  const uploading = mode === 'upload';
  const emptyFile = file !== null && file.size === 0;
  const canStart = !busy && (!uploading || (file !== null && !emptyFile));

  const submit = () => {
    if (!canStart) return;
    const input: CreateMeetingInput = {
      title: title.trim() || 'Meeting',
      body: body.trim(),
      location: location.trim(),
      date,
      chair: chair.trim() || undefined,
      expectedAttendees: splitLines(attendees),
      apologies: splitLines(apologies),
      agenda: splitLines(agenda),
    };
    if (uploading && file) onStart({ ...input, source: 'upload' }, file);
    else onStart(input);
  };

  return (
    <>
      <div>
        <p className="eyebrow">Before you start</p>
        <h1>New meeting</h1>
      </div>
      <p className="sub">
        {uploading
          ? 'Only the title and the recording are required.'
          : 'Only the title is required. You can start recording and fix the rest later.'}
      </p>

      <div className="tabs" role="radiogroup" aria-label="Where the audio comes from">
        <ModeButton mode="record" current={mode} onChoose={setMode}>
          Record now
        </ModeButton>
        <ModeButton mode="upload" current={mode} onChoose={setMode}>
          Use a recording
        </ModeButton>
      </div>

      {uploading && (
        <div className="card">
          <div className="field">
            <label htmlFor="recording-file">Recording</label>
            <input
              id="recording-file"
              type="file"
              accept={AUDIO_ACCEPT}
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              aria-describedby="recording-file-hint"
            />
            <p className="hint" id="recording-file-hint" aria-live="polite">
              {emptyFile
                ? 'This file is empty. Choose another.'
                : file
                  ? `${file.name} · ${formatMb(file.size)}`
                  : 'An audio file from a phone or recorder: M4A, MP3, WAV, AAC, OGG, WebM or FLAC.'}
            </p>
          </div>
        </div>
      )}

      <div className="card">
        <div className="field">
          <label htmlFor="title">Meeting title</label>
          <input
            id="title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Q3 Board Meeting"
            autoComplete="off"
          />
        </div>

        <div className="field">
          <label htmlFor="body">Body</label>
          <input
            id="body"
            value={body}
            onChange={(e) => setBody(e.target.value)}
            placeholder="Board of Directors"
            autoComplete="off"
          />
          <p className="hint">Appears as the heading of the minutes.</p>
        </div>

        <div className="row">
          <div className="field">
            <label htmlFor="date">Date</label>
            <input
              id="date"
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="chair">Chair</label>
            <input
              id="chair"
              value={chair}
              onChange={(e) => setChair(e.target.value)}
              placeholder="Optional"
              autoComplete="off"
            />
          </div>
        </div>

        <div className="field">
          <label htmlFor="location">Location</label>
          <input
            id="location"
            value={location}
            onChange={(e) => setLocation(e.target.value)}
            placeholder="Boardroom, 28/F"
            autoComplete="off"
          />
        </div>
      </div>

      <div className="card">
        <div className="field">
          <label htmlFor="attendees">Expected attendees</label>
          <textarea
            id="attendees"
            value={attendees}
            onChange={(e) => setAttendees(e.target.value)}
            placeholder={'Raymond Pun\nCheryl Lau\n陳大文'}
          />
          <p className="hint">
            One per line. The biggest accuracy win available: with a name list,
            matching voices to people becomes a matching problem instead of a
            guessing one, and the spelling in the minutes comes out right.
          </p>
        </div>

        <div className="field">
          <label htmlFor="apologies">Apologies for absence</label>
          <textarea
            id="apologies"
            value={apologies}
            onChange={(e) => setApologies(e.target.value)}
            placeholder="One per line"
          />
        </div>
      </div>

      <div className="card">
        <div className="field">
          <label htmlFor="agenda">Agenda</label>
          <textarea
            id="agenda"
            value={agenda}
            onChange={(e) => setAgenda(e.target.value)}
            placeholder={'Apologies\nMinutes of the previous meeting\nQ3 financials\nAOB'}
            style={{ minHeight: 116 }}
          />
          <p className="hint">
            One item per line. The minutes are structured around this, with extra
            items added for anything raised off-agenda.
          </p>
        </div>
      </div>

      {error && (
        <div className="banner error" role="alert">
          {error}
        </div>
      )}

      <div className="stack">
        <button className="btn-primary" onClick={submit} disabled={!canStart}>
          {busy
            ? 'Starting…'
            : !uploading
              ? 'Continue'
              : file
                ? 'Upload recording'
                : 'Choose a recording first'}
        </button>
        <button className="btn-ghost" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      </div>
    </>
  );
}

function ModeButton({
  mode,
  current,
  onChoose,
  children,
}: {
  mode: Mode;
  current: Mode;
  onChoose: (mode: Mode) => void;
  children: string;
}) {
  const on = mode === current;
  return (
    <button
      type="button"
      role="radio"
      aria-checked={on}
      className={on ? 'tab on' : 'tab'}
      onClick={() => onChoose(mode)}
    >
      {children}
    </button>
  );
}

function splitLines(value: string): string[] {
  return value
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}
