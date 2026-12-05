import { ThinkingLevel } from '@google/genai';
import { config } from '../config.js';
import { generateJson } from '../gemini.js';
import { identifySpeakersPrompt, SPEAKERS_SCHEMA } from '../prompts.js';
import type {
  SpeakerClip,
  SpeakerIdentification,
  SpeakerSample,
  TranscriptSegment,
} from '../types.js';

interface RawSpeakers {
  speakers: Array<Omit<SpeakerIdentification, 'segmentCount'>>;
}

/**
 * Map "Speaker 1" to a real person, using the roll-call at the start of the
 * meeting plus every time someone is addressed by name afterwards.
 *
 * This is text-only -- it reads the transcript, not the audio. No voiceprints are
 * computed or stored anywhere, which keeps the app clear of biometric data and
 * means it cannot recognise anyone in a future meeting. That limitation is
 * deliberate.
 */
export const IDENTIFY_MAX_OUTPUT_TOKENS = 16_384;

export async function identifySpeakers(
  transcript: TranscriptSegment[],
  expectedAttendees: string[],
  rollCallEndedAt?: number,
  meetingId?: string,
): Promise<SpeakerIdentification[]> {
  const counts = new Map<string, number>();
  for (const s of transcript) {
    counts.set(s.speaker, (counts.get(s.speaker) ?? 0) + 1);
  }
  if (counts.size === 0) return [];

  // The roll call is at the start, but names get used all the way through, so
  // send the opening in full plus a sample of the rest rather than truncating.
  // When the chair marked the end of the roll call we know exactly how much of
  // the opening matters; otherwise fall back to the first few minutes.
  const openingEnds = rollCallEndedAt ? rollCallEndedAt + 60 : 240;
  const opening = transcript.filter((s) => s.start <= openingEnds);
  const rest = transcript.filter((s) => s.start > openingEnds);
  const sampled = rest.length > 400 ? everyNth(rest, Math.ceil(rest.length / 400)) : rest;

  const result = await generateJson<RawSpeakers>({
    model: config.models.identify,
    label: 'identify-speakers',
    meetingId,
    parts: [
      {
        text: identifySpeakersPrompt({
          transcript: [...opening, ...sampled],
          expectedAttendees,
        }),
      },
    ],
    responseSchema: SPEAKERS_SCHEMA,
    // Matching names to voices is reasoning, so it gets some thinking. That
    // shares the cap with the JSON, hence the headroom.
    maxOutputTokens: IDENTIFY_MAX_OUTPUT_TOKENS,
    thinkingLevel: ThinkingLevel.LOW,
  });

  const byId = new Map(
    (result.speakers ?? []).map((s) => [s.speakerId, s] as const),
  );

  // Drive the output from the labels that actually appear in the transcript, so
  // a hallucinated extra speaker cannot get into the roster.
  return [...counts.entries()]
    .sort((a, b) => compareSpeakerLabel(a[0], b[0]))
    .map(([speakerId, segmentCount]) => {
      const found = byId.get(speakerId);
      // Model output goes into the minutes prompt too, so it gets the same
      // one-line rule as a name typed on the confirm screen.
      const name = oneLine(found?.name);
      return {
        speakerId,
        name: name.length > 0 ? name : null,
        role: oneLine(found?.role) || null,
        confidence: found?.confidence ?? 'low',
        evidence: found?.evidence ?? null,
        evidenceTime: found?.evidenceTime ?? null,
        segmentCount,
      };
    });
}

/**
 * A name or role as one line of plain text. Each is written into a line of
 * the minutes prompt (the roster, and every transcript line), so a line break
 * or control character in it could start what reads as a new instruction.
 * Used for names the model returns and names typed on the confirm screen.
 */
export function oneLine(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, ' ').trim();
}

/**
 * Rewrite the transcript so speakers carry names instead of labels.
 *
 * A label merged into another (diarization split one voice in two) takes the
 * name of the label it was merged into, or that label itself when it has no
 * name, so the minutes see one person. A voice marked as not a participant
 * keeps its description, or its label -- the roster tells the model what it is.
 */
export function applySpeakerNames(
  transcript: TranscriptSegment[],
  speakers: SpeakerIdentification[],
): TranscriptSegment[] {
  const byId = new Map(speakers.map((s) => [s.speakerId, s] as const));
  const targets = mergeTargets(speakers);
  const nameFor = (label: string): string => {
    const target = targets.get(label);
    const s = byId.get(target ?? label);
    return s?.name || target || label;
  };
  return transcript.map((s) => ({ ...s, speaker: nameFor(s.speaker) }));
}

/**
 * The roster the minutes step sees: merged labels removed, and each label
 * they were merged into credited with their contributions. A list nobody
 * merged comes back unchanged, so names confirmed before merging existed
 * draft exactly as they did.
 */
export function resolveSpeakers(speakers: SpeakerIdentification[]): SpeakerIdentification[] {
  const targets = mergeTargets(speakers);
  if (targets.size === 0) return speakers;
  const extra = new Map<string, number>();
  for (const s of speakers) {
    const target = targets.get(s.speakerId);
    if (target) extra.set(target, (extra.get(target) ?? 0) + count(s.segmentCount));
  }
  return speakers
    .filter((s) => !targets.has(s.speakerId))
    .map((s) => {
      const added = extra.get(s.speakerId);
      return added ? { ...s, segmentCount: count(s.segmentCount) + added } : s;
    });
}

/**
 * Merged label -> the unmerged label it ends at, for drafting. Saving flattens
 * chains, but speakers.json can be edited by hand, so a label in a circle is
 * ignored (counts as unmerged) rather than dropping a voice from the minutes.
 */
function mergeTargets(speakers: SpeakerIdentification[]): Map<string, string> {
  const links = mergeLinks(speakers);
  const targets = new Map<string, string>();
  for (const id of links.keys()) {
    const end = chainEnd(id, links);
    if (end !== null) targets.set(id, end);
  }
  return targets;
}

/**
 * Each label's `sameAs`, where it names another label of this list. One naming
 * an unknown label or itself (only a hand-edited file holds either) is left
 * out, so that label counts as unmerged and others can still merge into it.
 */
function mergeLinks(speakers: SpeakerIdentification[]): Map<string, string> {
  const known = new Set(speakers.map((s) => s.speakerId));
  const links = new Map<string, string>();
  for (const s of speakers) {
    if (typeof s.sameAs === 'string' && s.sameAs !== s.speakerId && known.has(s.sameAs)) {
      links.set(s.speakerId, s.sameAs);
    }
  }
  return links;
}

/** Follow `id`'s links to the unmerged label they end at; null for a circle. */
function chainEnd(id: string, links: ReadonlyMap<string, string>): string | null {
  const seen = new Set([id]);
  let at = links.get(id)!;
  while (links.has(at)) {
    if (seen.has(at)) return null;
    seen.add(at);
    at = links.get(at)!;
  }
  return at;
}

/** A merge the confirm route refuses; the route answers it with a 400. */
export class MergeRefused extends Error {}

/**
 * The label a confirmed speaker is said to be the same person as, or undefined
 * for none. It must name another speaker of this meeting exactly; it is only
 * ever compared, never used to build a path.
 */
export function mergeTarget(
  value: unknown,
  self: string,
  known: ReadonlySet<string>,
): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !known.has(value)) {
    throw new MergeRefused('A speaker can only be merged with another speaker of this meeting.');
  }
  if (value === self) throw new MergeRefused('A speaker cannot be merged with itself.');
  return value;
}

/**
 * Before saving: point every merged speaker straight at the unmerged one it
 * ends at (C->B, B->A saves C->A), so readers never follow a chain. A merged
 * speaker stands for its target: its name is cleared and it cannot also be a
 * non-participant. A circle has no speaker to end at and is refused. A saved
 * `sameAs` naming no speaker of the list (hand-edited) is dropped, and the
 * speaker keeps everything else, `notParticipant` included.
 */
export function flattenMerges(speakers: SpeakerIdentification[]): SpeakerIdentification[] {
  const links = mergeLinks(speakers);
  return speakers.map((s) => {
    const { sameAs: _sameAs, ...unmerged } = s;
    if (!links.has(s.speakerId)) return s.sameAs === undefined ? s : unmerged;
    const end = chainEnd(s.speakerId, links);
    if (end === null) throw new MergeRefused('Speakers cannot be merged in a circle.');
    const { notParticipant: _notParticipant, ...rest } = unmerged;
    return { ...rest, name: null, sameAs: end };
  });
}

function count(n: unknown): number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0;
}

/* ------------------------------------------------------ speaker samples --- */

const CLIPS_PER_SPEAKER = 4;
/** Long enough to recognise a voice, short enough to be one sentence. */
const CLIP_MIN_SECONDS = 2;
const CLIP_MAX_SECONDS = 20;
/**
 * The most later sentences one sentence is checked against for talking over.
 * A real sentence never has this many starting inside it, so this changes
 * nothing for a real transcript; it stops a damaged one (thousands of segments
 * all running to the end of the meeting) from making every poll of the
 * meeting quadratic.
 */
const MAX_OVERLAP_CHECKS = 200;

interface Timed {
  start: number;
  end: number;
  speaker: string;
  text: string;
  /** Another label talks during some of it, so the clip is not one voice. */
  overlaps: boolean;
}

/**
 * Per diarization label: how long it talked and a few of its sentences to play,
 * so the person confirming names can hear each voice rather than guess from a
 * label. Worked out from the transcript text alone -- no voiceprints. The
 * transcript is read from disk and may be damaged, so anything malformed is
 * skipped and a transcript that is not a list gives [] rather than an error.
 */
export function speakerSamples(transcript: unknown): SpeakerSample[] {
  if (!Array.isArray(transcript)) return [];
  const labels = new Set<string>();
  const timed: Timed[] = [];
  for (const raw of transcript as unknown[]) {
    if (!raw || typeof raw !== 'object') continue;
    const { speaker, start, end, text } = raw as Record<string, unknown>;
    if (typeof speaker !== 'string' || !speaker) continue;
    labels.add(speaker);
    if (typeof start !== 'number' || typeof end !== 'number') continue;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) continue;
    timed.push({ start, end, speaker, text: typeof text === 'string' ? text : '', overlaps: false });
  }

  timed.sort((a, b) => a.start - b.start);
  markOverlaps(timed);

  // One pass, in time order, rather than one pass of the whole transcript per label.
  const byLabel = new Map<string, Timed[]>([...labels].map((l) => [l, []]));
  for (const s of timed) byLabel.get(s.speaker)!.push(s);

  return [...labels].sort(compareSpeakerLabel).map((speakerId) => {
    const own = byLabel.get(speakerId)!;
    const talkSeconds = own.reduce((n, s) => n + (s.end - s.start), 0);
    return { speakerId, talkSeconds, clips: pickClips(own) };
  });
}

/**
 * Sweep segments already sorted by start; a pair overlaps when they share more
 * than an instant.
 */
function markOverlaps(byStart: Timed[]): void {
  for (let i = 0; i < byStart.length; i++) {
    const a = byStart[i]!;
    const last = Math.min(byStart.length, i + 1 + MAX_OVERLAP_CHECKS);
    for (let j = i + 1; j < last && byStart[j]!.start < a.end; j++) {
      const b = byStart[j]!;
      if (b.speaker !== a.speaker && Math.min(a.end, b.end) > Math.max(a.start, b.start)) {
        a.overlaps = true;
        b.overlaps = true;
      }
    }
  }
}

/**
 * Up to four clips, best first: a clean sentence of a useful length, then a
 * clean one of any length, then a useful length talked over, then anything.
 * Within each tier they are spread across the meeting -- a voice heard at the
 * start and the end is easier to tell apart than four sentences in a row from
 * the roll call. Returned in time order.
 */
function pickClips(own: Timed[]): SpeakerClip[] {
  const goodLength = (s: Timed) =>
    s.end - s.start >= CLIP_MIN_SECONDS && s.end - s.start <= CLIP_MAX_SECONDS;
  const tiers = [
    own.filter((s) => goodLength(s) && !s.overlaps),
    own.filter((s) => !goodLength(s) && !s.overlaps),
    own.filter((s) => goodLength(s) && s.overlaps),
    own.filter((s) => !goodLength(s) && s.overlaps),
  ];
  const picked: Timed[] = [];
  for (const tier of tiers) {
    const room = CLIPS_PER_SPEAKER - picked.length;
    if (room <= 0) break;
    picked.push(...spread(tier, room));
  }
  return picked
    .sort((a, b) => a.start - b.start)
    .map(({ start, end, text }) => ({ start, end, text }));
}

/** `k` items from evenly spaced positions of `items` (all of them if fewer). */
function spread<T>(items: T[], k: number): T[] {
  if (items.length <= k) return items;
  return Array.from({ length: k }, (_, i) => items[Math.floor(((i + 0.5) * items.length) / k)]!);
}

function everyNth<T>(items: T[], n: number): T[] {
  return items.filter((_, i) => i % n === 0);
}

function compareSpeakerLabel(a: string, b: string): number {
  const na = Number(a.match(/\d+/)?.[0] ?? NaN);
  const nb = Number(b.match(/\d+/)?.[0] ?? NaN);
  if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb;
  return a.localeCompare(b);
}
