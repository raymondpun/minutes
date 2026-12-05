import { ThinkingLevel } from '@google/genai';
import { config } from '../config.js';
import { generateJson } from '../gemini.js';
import { MINUTES_SCHEMA, minutesPrompt } from '../prompts.js';
import { resolveSpeakers } from './identify.js';
import type {
  MeetingMeta,
  Minutes,
  SpeakerIdentification,
  TranscriptSegment,
} from '../types.js';

export const MINUTES_MAX_OUTPUT_TOKENS = 65_536;

export async function draftMinutes(
  meta: MeetingMeta,
  transcript: TranscriptSegment[],
  speakers: SpeakerIdentification[],
): Promise<Minutes> {
  if (transcript.length === 0) {
    throw new Error('Cannot draft minutes: the transcript is empty.');
  }
  // Callers pass the resolved roster; resolving again changes nothing then,
  // and keeps a raw list from flagging a merged label as never identified.
  const roster = resolveSpeakers(speakers);

  const minutes = await generateJson<Minutes>({
    model: config.models.minutes,
    label: 'draft-minutes',
    meetingId: meta.id,
    parts: [{ text: minutesPrompt({ meta, transcript, speakers: roster }) }],
    responseSchema: MINUTES_SCHEMA,
    maxOutputTokens: MINUTES_MAX_OUTPUT_TOKENS,
    thinkingLevel: ThinkingLevel.MEDIUM,
  });

  return backfill(minutes, meta, roster);
}

/**
 * The model occasionally omits a nullable field or drops a header value it was
 * given. Fill those from meta rather than shipping a document with holes, and
 * make sure every unidentified speaker produces a review flag even if the model
 * forgot to raise one.
 *
 * `speakers` is the resolved roster (see resolveSpeakers). A voice marked as
 * not a participant was decided by a person, so it raises no flag, and it is
 * kept out of the attendance lists even when the model put it there.
 */
export function backfill(
  minutes: Minutes,
  meta: MeetingMeta,
  speakers: SpeakerIdentification[],
): Minutes {
  const flags = new Set(minutes.flaggedForReview ?? []);
  const participants = speakers.filter((s) => !s.notParticipant);

  for (const s of participants) {
    if (!s.name) {
      flags.add(
        `${s.speakerId} was never identified (${s.segmentCount} contributions). Add their name before sign-off.`,
      );
    } else if (s.confidence !== 'high') {
      // Medium means the model matched the name from a single mention rather
      // than hearing the person introduce themselves. That is good enough to
      // draft without stopping the user, but not good enough to attach to a
      // resolution unchallenged.
      flags.add(
        `Speaker name "${s.name}" was inferred with ${s.confidence} confidence${
          s.evidence ? ` from: "${s.evidence}"` : ''
        }. Verify before sign-off.`,
      );
    }
  }

  for (const item of minutes.items ?? []) {
    for (const action of item.actions ?? []) {
      if (action.owner === 'Unassigned' || !action.owner) {
        flags.add(`Item ${item.number}: action "${action.action}" has no named owner.`);
      }
      if (!action.dueDate) {
        flags.add(`Item ${item.number}: action "${action.action}" has no due date.`);
      }
    }
    for (const motion of item.motions ?? []) {
      if (motion.outcome === 'unclear') {
        flags.add(`Item ${item.number}: the outcome of motion "${motion.text}" was unclear.`);
      }
    }
  }

  // By exact name only, and never a name a participant also has: two people
  // can share a name, and dropping a member from the record is worse than
  // leaving a description in it.
  const participantNames = new Set(participants.map((s) => s.name).filter(Boolean));
  const notAttending = new Set(
    speakers
      .filter((s) => s.notParticipant && s.name && !participantNames.has(s.name))
      .map((s) => s.name!),
  );
  const attending = (names: string[]) => names.filter((n) => !notAttending.has(n));
  const present = Array.isArray(minutes.present) ? attending(minutes.present) : [];

  return {
    ...minutes,
    bodyName: minutes.bodyName || meta.body || meta.title,
    title: minutes.title || meta.title,
    date: minutes.date || meta.date,
    location: minutes.location || meta.location,
    startTime: minutes.startTime ?? meta.startedAt ?? null,
    endTime: minutes.endTime ?? meta.endedAt ?? null,
    chair: minutes.chair ?? meta.chair ?? null,
    secretary: minutes.secretary ?? meta.secretary ?? null,
    present: present.length ? present : participants.filter((s) => s.name).map((s) => s.name!),
    inAttendance: Array.isArray(minutes.inAttendance)
      ? attending(minutes.inAttendance)
      : (minutes.inAttendance ?? []),
    apologies: minutes.apologies?.length ? minutes.apologies : meta.apologies,
    items: minutes.items ?? [],
    flaggedForReview: [...flags],
    nextMeeting: minutes.nextMeeting ?? null,
    nextMeetingZh: minutes.nextMeetingZh ?? null,
  };
}

/* ------------------------------------------------------- chinese fixtures --- */

/**
 * The outcome enum is model output; its Chinese is not. A fixed mapping keeps
 * the one line a committee actually argues about -- did it pass -- from ever
 * being mistranslated. Shared with the DOCX renderer.
 */
export function outcomeZh(outcome: Minutes['items'][number]['motions'][number]['outcome']): string {
  switch (outcome) {
    case 'carried':
      return '獲得通過';
    case 'carried unanimously':
      return '一致通過';
    case 'defeated':
      return '被否決';
    case 'withdrawn':
      return '撤回';
    case 'deferred':
      return '押後';
    case 'unclear':
      return '結果不明';
  }
}

/** e.g. 4票贊成、1票反對、2票棄權 -- empty string when no count was taken. */
export function votesZh(motion: {
  votesFor: number | null;
  votesAgainst: number | null;
  abstentions: number | null;
}): string {
  const parts = [
    motion.votesFor != null ? `${motion.votesFor}票贊成` : null,
    motion.votesAgainst != null ? `${motion.votesAgainst}票反對` : null,
    motion.abstentions != null ? `${motion.abstentions}票棄權` : null,
  ].filter(Boolean);
  return parts.length ? `（${parts.join('、')}）` : '';
}

/** The prompt says not to lead with 議決, but the model sometimes does anyway. */
export function stripResolvedZh(text: string): string {
  return text.replace(/^\s*議決[:：]?\s*/, '');
}

/* -------------------------------------------------------------- rendering --- */

export function renderMarkdown(minutes: Minutes): string {
  const out: string[] = [];
  const p = (s = '') => out.push(s);

  p(`# ${minutes.bodyName}`);
  p();
  p(`## Minutes of the ${minutes.title}`);
  p();
  p(`**Date:** ${formatDate(minutes.date)}  `);
  if (minutes.startTime) {
    p(
      `**Time:** ${minutes.startTime}${minutes.endTime ? ` – ${minutes.endTime}` : ''}  `,
    );
  }
  p(`**Location:** ${minutes.location || 'Not recorded'}  `);
  if (minutes.chair) p(`**Chair:** ${minutes.chair}  `);
  if (minutes.secretary) p(`**Secretary:** ${minutes.secretary}  `);
  p();

  p(`**Present:** ${list(minutes.present)}`);
  p();
  if (minutes.inAttendance?.length) {
    p(`**In attendance:** ${list(minutes.inAttendance)}`);
    p();
  }
  if (minutes.apologies?.length) {
    p(`**Apologies for absence:** ${list(minutes.apologies)}`);
    p();
  }

  p('---');
  p();

  for (const item of minutes.items) {
    p(`### ${item.number}. ${item.heading}${item.headingZh ? ` / ${item.headingZh}` : ''}`);
    p();
    if (item.discussion) {
      p(item.discussion);
      p();
    }
    if (item.discussionZh) {
      p(item.discussionZh);
      p();
    }

    for (const motion of item.motions ?? []) {
      const parts: string[] = [];
      if (motion.proposedBy) parts.push(`proposed by ${motion.proposedBy}`);
      if (motion.secondedBy) parts.push(`seconded by ${motion.secondedBy}`);
      p(`> **Motion:** ${motion.text}`);
      if (motion.textZh) p(`> **動議：** ${motion.textZh}`);
      if (parts.length) p(`> *${capitalise(parts.join(', '))}.*`);
      const votes = [
        motion.votesFor != null ? `${motion.votesFor} for` : null,
        motion.votesAgainst != null ? `${motion.votesAgainst} against` : null,
        motion.abstentions != null ? `${motion.abstentions} abstaining` : null,
      ].filter(Boolean);
      p(
        `> **Outcome:** ${capitalise(motion.outcome)}${votes.length ? ` (${votes.join(', ')})` : ''} / ${outcomeZh(motion.outcome)}${votesZh(motion)}${flag(motion.confidence)}`,
      );
      if (motion.evidence) p(`> ${cite(motion.evidence.time, motion.evidence.quote)}`);
      p();
    }

    (item.resolutions ?? []).forEach((resolution, i) => {
      p(`**RESOLVED THAT** ${stripResolved(resolution)}`);
      const zh = item.resolutionsZh?.[i];
      if (zh) p(`**議決** ${stripResolvedZh(zh)}`);
      p();
    });

    if (item.actions?.length) {
      p('| Action 行動 | Owner 負責人 | By when 期限 |');
      p('| --- | --- | --- |');
      for (const a of item.actions) {
        const action = `${escapeCell(a.action)}${a.actionZh ? `<br>${escapeCell(a.actionZh)}` : ''}`;
        p(`| ${action}${flag(a.confidence)} | ${escapeCell(a.owner)} | ${escapeCell(a.dueDate ?? '—')} |`);
      }
      p();
    }

    const cites = [
      ...(item.evidence ?? []),
      ...(item.actions ?? []).map((a) => a.evidence).filter(Boolean),
    ].filter(Boolean) as Array<{ time: number; quote: string }>;
    if (cites.length) {
      p('<details><summary>Source — what was actually said</summary>');
      p();
      for (const e of cites) p(`- ${cite(e.time, e.quote)}`);
      p();
      p('</details>');
      p();
    }
  }

  if (minutes.nextMeeting) {
    p(`### Date of next meeting / 下次會議日期`);
    p();
    p(minutes.nextMeeting);
    p();
    if (minutes.nextMeetingZh) {
      p(minutes.nextMeetingZh);
      p();
    }
  }

  if (minutes.flaggedForReview?.length) {
    p('---');
    p();
    p('## ⚠️ To verify before sign-off');
    p();
    p(
      '_These minutes were drafted from an audio recording by an automated system. ' +
        'The following points could not be established with confidence and must be ' +
        'checked by the secretary before the minutes are tabled._',
    );
    p();
    for (const f of minutes.flaggedForReview) p(`- [ ] ${f}`);
    p();
  }

  p('---');
  p();
  p(
    `_Drafted automatically from the meeting recording on ${new Date().toISOString().slice(0, 10)}. ` +
      'Quotations are verbatim in the language spoken; the body of the minutes is a translation. ' +
      'Not a signed record until approved._',
  );
  p();

  return out.join('\n');
}

function cite(time: number, quote: string): string {
  return `\`[${timestamp(time)}]\` “${quote}”`;
}

function timestamp(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const mm = m.toString().padStart(2, '0');
  const ss = s.toString().padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function flag(confidence: 'high' | 'medium' | 'low'): string {
  return confidence === 'low' ? ' **[TO VERIFY]**' : '';
}

function stripResolved(text: string): string {
  return text.replace(/^\s*resolved\s+that\s+/i, '');
}

function list(names: string[]): string {
  return names.length ? names.join(', ') : 'Not recorded';
}

function capitalise(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function escapeCell(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

function formatDate(iso: string): string {
  const d = new Date(`${iso}T00:00:00`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}
