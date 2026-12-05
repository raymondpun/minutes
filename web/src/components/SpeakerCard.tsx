import { useId } from 'react';
import ClipButton from './ClipButton';
import type { SpeakerClip, SpeakerIdentification } from '../types';

/** What the person has decided about one label so far. */
export interface Draft {
  speakerId: string;
  /** Kept while merged, so Undo brings it back; not sent for a merged label. */
  name: string;
  sameAs: string | null;
  /** Kept while merged, like the name. */
  notParticipant: boolean;
}

interface Props {
  meetingId: string;
  draft: Draft;
  /** What the AI said about this label; missing only if the props disagree. */
  guess: SpeakerIdentification | undefined;
  clips: SpeakerClip[];
  /** This label's talk time plus that of labels merged into it; null when unknown. */
  talkSeconds: number | null;
  segmentCount: number;
  /** Labels merged into this one. */
  mergedHere: string[];
  /** The speaker this one is merged into, when merged. */
  target: Draft | undefined;
  /** Speakers this one can be merged into: unmerged, not itself. */
  mergeOptions: Draft[];
  /** Other unmerged participants, whose names count as taken. */
  others: Draft[];
  expectedAttendees: string[];
  playable: boolean;
  onChange: (patch: Partial<Draft>) => void;
}

/** One speaker on the confirm screen, or one line when merged into another. */
export default function SpeakerCard({
  meetingId,
  draft,
  guess,
  clips,
  talkSeconds,
  segmentCount,
  mergedHere,
  target,
  mergeOptions,
  others,
  expectedAttendees,
  playable,
  onChange,
}: Props) {
  const selectId = useId();
  const id = draft.speakerId;

  if (target) {
    return (
      <div className="speaker-card merged">
        <div className="speaker-head">
          <span className="speaker-id">{id}</span>
          <span className="merged-note">
            Same person as {target.speakerId}
            {target.name.trim() ? ` (${target.name.trim()})` : ''}
            {' · '}
            <button
              type="button"
              className="btn-link"
              onClick={() => onChange({ sameAs: null })}
              aria-label={`Undo: ${id} is not the same person as ${target.speakerId}`}
            >
              Undo
            </button>
          </span>
        </div>
        <ClipList clips={clips} meetingId={meetingId} playable={playable} speakerId={id} />
      </div>
    );
  }

  const taken = new Set(others.map((o) => normalise(o.name)).filter(Boolean));
  const mine = normalise(draft.name);
  const facts = [
    talkSeconds != null ? `${formatTalk(talkSeconds)} talking` : null,
    `${segmentCount} contribution${segmentCount === 1 ? '' : 's'}`,
    mergedHere.length ? `also ${mergedHere.join(', ')}` : null,
  ].filter(Boolean);

  return (
    <div className={`speaker-card${draft.notParticipant ? ' not-participant' : ''}`}>
      <div className="speaker-head">
        <span className="speaker-id">{id}</span>
        {draft.notParticipant ? (
          <span className="badge">not a participant</span>
        ) : (
          guess && (
            <span className={`badge ${guess.confidence}`}>
              {guess.name ? guess.confidence : 'not identified'}
            </span>
          )
        )}
      </div>

      <p className="hint">{facts.join(' · ')}</p>

      <ClipList clips={clips} meetingId={meetingId} playable={playable} speakerId={id} />

      {guess?.name && (
        <p className="hint">
          Guessed: {guess.name}
          {guess.role ? `, ${guess.role}` : ''}
        </p>
      )}
      {guess?.evidence ? (
        <p className="evidence">
          {guess.evidenceTime != null && (
            <ClipButton
              meetingId={meetingId}
              at={guess.evidenceTime}
              playable={playable}
              subject={`the evidence for ${id}`}
            />
          )}
          “{guess.evidence}”
        </p>
      ) : (
        <p className="hint">Never said their own name and was never addressed by name.</p>
      )}

      <input
        value={draft.name}
        onChange={(e) => onChange({ name: e.target.value })}
        placeholder={draft.notParticipant ? 'What was it? (optional)' : 'Name'}
        list={
          !draft.notParticipant && expectedAttendees.length ? 'expected-attendees' : undefined
        }
        autoComplete="off"
        autoCapitalize={draft.notParticipant ? 'sentences' : 'words'}
        aria-label={
          draft.notParticipant ? `What ${id} was (optional)` : `Name for ${id}`
        }
      />

      {!draft.notParticipant && expectedAttendees.length > 0 && (
        <div className="attendee-chips" role="group" aria-label={`Expected attendees for ${id}`}>
          {expectedAttendees.map((name) => {
            const pressed = mine !== '' && normalise(name) === mine;
            // Dimmed, not disabled: the other card may be the wrong one, and
            // one person split across two labels is fixed by merging, not by
            // being unable to type the same name twice.
            const usedElsewhere = !pressed && taken.has(normalise(name));
            return (
              <button
                type="button"
                key={name}
                className={`attendee-chip${usedElsewhere ? ' used' : ''}`}
                aria-pressed={pressed}
                aria-label={usedElsewhere ? `${name}, already given to another speaker` : name}
                onClick={() => onChange({ name: pressed ? '' : name })}
              >
                {name}
              </button>
            );
          })}
        </div>
      )}

      <div className="speaker-controls">
        {mergeOptions.length > 0 && (
          <div className="speaker-merge">
            <label htmlFor={selectId}>Same person as…</label>
            <select
              id={selectId}
              // An action, not a field: choosing merges, and the card then
              // collapses to "Same person as…" with Undo, so it never shows a value.
              value=""
              onChange={(e) => e.target.value && onChange({ sameAs: e.target.value })}
            >
              <option value="">No one else — a separate voice</option>
              {mergeOptions.map((o) => (
                <option value={o.speakerId} key={o.speakerId}>
                  {o.speakerId}
                  {o.name.trim() ? ` — ${o.name.trim()}` : ''}
                </option>
              ))}
            </select>
          </div>
        )}
        <button
          type="button"
          className="toggle"
          aria-pressed={draft.notParticipant}
          onClick={() => onChange({ notParticipant: !draft.notParticipant })}
        >
          Not a participant
        </button>
      </div>
    </div>
  );
}

function ClipList({
  clips,
  meetingId,
  playable,
  speakerId,
}: {
  clips: SpeakerClip[];
  meetingId: string;
  playable: boolean;
  speakerId: string;
}) {
  if (!clips.length) return null;
  return (
    <ul className="clip-list" aria-label={`What ${speakerId} said`}>
      {clips.map((clip, i) => (
        <li key={`${clip.start}-${clip.end}-${i}`}>
          <ClipButton meetingId={meetingId} at={clip.start} playable={playable} subject={speakerId} />
          <span className="clip-text">{truncate(clip.text, 90)}</span>
        </li>
      ))}
    </ul>
  );
}

function normalise(name: string): string {
  return name.trim().toLowerCase();
}

/** "45 s", "2 min 30 s", "3 min". */
function formatTalk(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  if (total < 60) return `${total} s`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  return s ? `${m} min ${s} s` : `${m} min`;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max).trimEnd()}…`;
}
