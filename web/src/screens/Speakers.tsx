import { useId, useState } from 'react';
import SpeakerCard, { type Draft } from '../components/SpeakerCard';
import type {
  MeetingSource,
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
