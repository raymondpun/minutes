import { useId, useState } from 'react';
import ClipButton from '../components/ClipButton';
import type {
  MeetingSource,
  SpeakerClip,
  SpeakerConfirmation,
  SpeakerIdentification,
  SpeakerSample,
} from '../types';

interface Props {
  meetingId: string;
  speakers: SpeakerIdentification[];
  /** Talk time and a few sentences per label; null when the server sent none. */
  samples: SpeakerSample[] | null;
  expectedAttendees: string[];
  /** False once the recording is deleted: clips show their text without a play button. */
  audioAvailable: boolean;
  source: MeetingSource;
  busy: boolean;
  onConfirm: (speakers: SpeakerConfirmation[]) => void;
}

/** What the person has decided about one label so far. */
interface Draft {
  speakerId: string;
  /** Kept while merged, so Undo brings it back; not sent for a merged label. */
  name: string;
  sameAs: string | null;
  /** Kept while merged, like the name. */
  notParticipant: boolean;
}

/**
 * The one human checkpoint in the pipeline.
 *
 * A name attached to the wrong resolution is the worst thing this app can
 * produce -- wrong with confidence, in a document of record. Ten seconds of
 * checking removes that whole class of error, so it is not skippable. The clips
 * are there because a label is only a guess at a voice: hearing it is how one
 * voice split in two, or a video playing in the room, gets caught.
 */
export default function Speakers({
  meetingId,
  speakers,
  samples,
  expectedAttendees,
  audioAvailable,
  source,
  busy,
  onConfirm,
}: Props) {
  const [drafts, setDrafts] = useState<Draft[]>(() =>
    flatten(
      speakers.map((s) => ({
        speakerId: s.speakerId,
        name: s.sameAs ? '' : (s.name ?? ''),
        sameAs: s.sameAs ?? null,
        notParticipant: s.notParticipant === true,
      })),
    ),
  );

  const change = (speakerId: string, patch: Partial<Draft>) => {
    setDrafts((prev) =>
      flatten(prev.map((d) => (d.speakerId === speakerId ? { ...d, ...patch } : d))),
    );
  };

  const original = new Map(speakers.map((s) => [s.speakerId, s]));
  const sampleOf = new Map((samples ?? []).map((s) => [s.speakerId, s]));
  const unmerged = drafts.filter((d) => !d.sameAs);
  const unnamed = unmerged.filter((d) => !d.notParticipant && !d.name.trim()).length;
  const noParticipants = unmerged.length > 0 && unmerged.every((d) => d.notParticipant);
  const confirmHintId = useId();

  const confirm = () => {
    onConfirm(
      drafts.map((d) => ({
        speakerId: d.speakerId,
        name: d.sameAs ? '' : d.name.trim(),
        role: original.get(d.speakerId)?.role ?? null,
        sameAs: d.sameAs,
        notParticipant: d.sameAs ? false : d.notParticipant,
      })),
    );
  };

  return (
    <>
      <div>
        <p className="eyebrow">Step 1 of 2 · before drafting</p>
        <h1>Who was speaking?</h1>
      </div>
      <p className="sub">
        {source === 'upload'
          ? 'Listen to each voice and check the names. There was no roll call, so these are guesses from what was said. '
          : 'Matched from the introductions at the start. '}
        Correct anything wrong — these names go straight into the minutes.
      </p>
      {speakers.length > 1 && (
        <p className="hint">
          One person heard as two speakers? Use “Same person as”. A video, a
          waiter or a passer-by: mark it “Not a participant”.
        </p>
      )}

      {unnamed > 0 && (
        <div className="banner warn">
          {unnamed === 1 ? '1 speaker was' : `${unnamed} speakers were`} never
          identified. Leave blank if you do not know — they will appear as “an
          unidentified attendee” and be flagged, which is safer than a guess.
        </div>
      )}

      <div className="stack">
        {drafts.map((draft) => {
          const mergedHere = drafts
            .filter((d) => d.sameAs === draft.speakerId)
            .map((d) => d.speakerId);
          const group = [draft.speakerId, ...mergedHere]
            .map((id) => sampleOf.get(id))
            .filter((s): s is SpeakerSample => s !== undefined);
          return (
            <SpeakerCard
              key={draft.speakerId}
              meetingId={meetingId}
              draft={draft}
              guess={original.get(draft.speakerId)}
              clips={sampleOf.get(draft.speakerId)?.clips ?? []}
              talkSeconds={
                group.length ? group.reduce((sum, s) => sum + s.talkSeconds, 0) : null
              }
              segmentCount={[draft.speakerId, ...mergedHere].reduce(
                (sum, id) => sum + (original.get(id)?.segmentCount ?? 0),
                0,
              )}
              mergedHere={mergedHere}
              target={draft.sameAs ? drafts.find((d) => d.speakerId === draft.sameAs) : undefined}
              mergeOptions={unmerged.filter((d) => d.speakerId !== draft.speakerId)}
              others={unmerged.filter(
                (d) => d.speakerId !== draft.speakerId && !d.notParticipant,
              )}
              expectedAttendees={expectedAttendees}
              playable={audioAvailable}
              onChange={(patch) => change(draft.speakerId, patch)}
            />
          );
        })}
      </div>

      {expectedAttendees.length > 0 && (
        <datalist id="expected-attendees">
          {expectedAttendees.map((name) => (
            <option value={name} key={name} />
          ))}
        </datalist>
      )}

      {noParticipants && (
        <p className="hint" id={confirmHintId}>
          At least one voice has to be a participant in the meeting.
        </p>
      )}
      <button
        className="btn-primary"
        onClick={confirm}
        disabled={busy || noParticipants}
        aria-describedby={noParticipants ? confirmHintId : undefined}
      >
        {busy ? 'Drafting…' : 'Draft the minutes'}
      </button>
    </>
  );
}

interface CardProps {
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

function SpeakerCard({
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
}: CardProps) {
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
      {clips.map((clip) => (
        <li key={`${clip.start}-${clip.end}`}>
          <ClipButton meetingId={meetingId} at={clip.start} playable={playable} subject={speakerId} />
          <span className="clip-text">{truncate(clip.text, 90)}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Point every merged label straight at the unmerged speaker its chain ends at,
 * so the screen never shows "same as a speaker who is the same as another".
 * A merge into an unknown label or round a circle is dropped.
 */
function flatten(drafts: Draft[]): Draft[] {
  const byId = new Map(drafts.map((d) => [d.speakerId, d]));
  return drafts.map((d) => {
    if (!d.sameAs) return d;
    const seen = new Set([d.speakerId]);
    let at = d.sameAs;
    for (;;) {
      const next = byId.get(at);
      if (!next || seen.has(at)) return { ...d, sameAs: null };
      if (!next.sameAs) break;
      seen.add(at);
      at = next.sameAs;
    }
    return at === d.sameAs ? d : { ...d, sameAs: at };
  });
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
