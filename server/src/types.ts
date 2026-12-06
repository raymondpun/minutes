export type MeetingStatus =
  | 'setup'
  | 'roll_call'
  | 'recording'
  | 'paused'
  /** An uploaded file was received and checked; waiting for the user to confirm. */
  | 'uploaded'
  /** ffmpeg is turning the uploaded file into the microphone's format. */
  | 'converting'
  /** The live steps are running over the converted audio. */
  | 'replaying'
  | 'transcribing'
  | 'identifying'
  | 'awaiting_speakers'
  | 'drafting'
  | 'complete'
  | 'failed';

/** Why capture stopped. 'hidden' is a notice only and never a pause reason. */
export type InterruptionReason = 'ended' | 'muted' | 'suspended' | 'interrupted' | 'stalled';
export type PauseReason = 'manual' | InterruptionReason;

/**
 * One pause in a recording. Every field but `at` is optional, so meta.json
 * files from before reasons existed still load.
 */
export interface Pause {
  /** Recording-seconds where capture stopped. */
  at: number;
  /** Unused. */
  label?: string;
  /** Absent on old entries, which mean 'manual'. */
  reason?: PauseReason;
  /** ISO wall time of the pause. */
  pausedAt?: string;
  /** ISO wall time of the resume. Absent while paused, or if the meeting ended paused. */
  resumedAt?: string;
  /** The phase the resume returns to. Absent on old entries, which mean 'recording'. */
  resumeTo?: 'recording' | 'roll_call';
  /**
   * The id the phone gave this pause, so a late or repeated report of it is
   * recognised. Checked against a fixed pattern; never rendered, sent to the
   * model, or shown. Absent on old entries and from old clients.
   */
  id?: string;
  /**
   * The ids of other pauses merged into this entry (withPause), so a late or
   * repeated report of one of them is recognised too. At most 8, newest kept;
   * never rendered, sent to the model, or shown. Absent when there are none.
   */
  ids?: string[];
}

/** Where the audio came from: the phone's microphone, or a file someone uploaded. */
export type MeetingSource = 'microphone' | 'upload';

export interface UploadInfo {
  /** As the browser reported it. Display only: never used to build a path. Max 200 chars, control chars removed. */
  fileName: string;
  /** Declared by the first upload request. */
  totalBytes: number;
  receivedBytes: number;
  /** Set by finish, from ffprobe. */
  durationSeconds?: number;
  /** How far the live steps have got through the converted audio. */
  replayedSeconds?: number;
}

export interface MeetingMeta {
  id: string;
  /** e.g. "Board Meeting", "Finance Committee" -- drives the minutes heading. */
  title: string;
  /** e.g. "Board of Directors", "Management Committee". */
  body: string;
  location: string;
  /** ISO date of the meeting. */
  date: string;
  /** Local start time as HH:mm, captured when recording begins. */
  startedAt?: string;
  endedAt?: string;
  /**
   * Position in the recording, in seconds, where the roll call ended.
   *
   * The roll call is part of the same continuous recording -- it has to be, or
   * the voices captured during it could not be matched to the voices in the
   * meeting. Marking where it ends turns "look at roughly the first few
   * minutes" into "the introductions are between 0s and here", which is a much
   * stronger signal when mapping voices to names.
   */
  rollCallEndedAt?: number;
  /**
   * Where the recording was paused and resumed, in recording-seconds.
   *
   * Paused time does not exist in the audio, so a break compresses the
   * timeline. Keeping the marks lets the transcript show where the gap was
   * rather than silently splicing two conversations together.
   */
  pauses: Pause[];
  chair?: string;
  secretary?: string;
  /** Names known up front, e.g. from a calendar invite. Helps speaker mapping. */
  expectedAttendees: string[];
  apologies: string[];
  agenda: string[];
  status: MeetingStatus;
  /** Human-readable note about what the pipeline is doing right now. */
  progress?: string;
  error?: string;
  /**
   * Which stage the last failure happened in, so a retry can continue from there
   * with the work already saved. Cleared when a new run starts.
   */
  failedStage?: FailedStage;
  /**
   * How many times an interrupted run has been restarted without anyone asking.
   * Capped at one: a run that keeps getting interrupted would otherwise be paid
   * for on every cold start. Reset by any run a person starts.
   */
  autoResumes?: number;
  /**
   * Which run a person started that the fields above belong to. A new id with
   * each run, so an archive from an older run can be told apart and a count from
   * this run is never lowered.
   */
  runId?: string;
  /** Written every minute or so while a run is going, with the process running it. */
  heartbeatAt?: string;
  runOwner?: string;
  /** Why the last run stopped, when `error` is set. */
  failedReason?: FailedReason;
  durationSeconds?: number;
  createdAt: string;
  /** Absent on meetings from before uploads existed: treat as 'microphone'. */
  source?: MeetingSource;
  upload?: UploadInfo;
  /**
   * When someone confirmed that everyone recorded agreed to an uploaded
   * recording being processed. Nothing paid runs on an upload without it.
   */
  consentedAt?: string;
  /**
   * Set when live text stopped at a spending limit during a replay. Not a
   * failure: the transcript and minutes still run.
   */
  liveLimit?: SpendScope;
}

/** 'converting' is an uploaded file that could not be turned into audio. */
export type FailedStage = 'converting' | 'transcribing' | 'identifying' | 'drafting';

/** Where AI spending is attributed. Roll call and digest count as live. */
export type SpendStage = 'live' | 'rollcall' | 'digest' | 'transcribe' | 'identify' | 'minutes';

/** Which limit stopped a call. `live` is the half of a meeting's limit live text may use. */
export type SpendScope = 'live' | 'meeting' | 'day' | 'month';

/**
 * `interrupted`: the run was cut off more than once and was not restarted
 * again. `spend_limit`: a spending limit refused a call. `error`: anything else.
 */
export type FailedReason = 'interrupted' | 'spend_limit' | 'error';

/** Estimated AI cost of one meeting, in USD at Google's list prices. */
export interface MeetingUsage {
  usd: number;
  limitUsd: number;
  /** Part of it is a full reservation or a guessed price, not a measured cost. */
  assumed: boolean;
  calls: number;
  byStage: Array<{ stage: SpendStage; usd: number; calls: number }>;
}

/** Offered on a failed meeting: where a retry continues from, and the most it can cost. */
export interface RetryOffer {
  from: FailedStage;
  /**
   * The most the run can cost, capped by what the meeting and month limits
   * allow. Not by today's: a run started before midnight UTC carries on into
   * the next day's allowance.
   */
  maxUsd: number;
  /**
   * The limit that leaves no room for the first call right now, or null. While
   * it is set the run would stop at once, so it is not offered. 'day' clears at
   * 00:00 UTC.
   */
  blockedBy: SpendBlock | null;
}

/** Which limit leaves no room to start a run now. Checked month, day, meeting. */
export type SpendBlock = 'month' | 'day' | 'meeting';

/** Redrafting finished minutes again from the saved transcript and names. */
export type RedraftOffer = Omit<RetryOffer, 'from'>;

/** GET /api/usage */
export interface MonthUsage {
  /** UTC month, YYYY-MM. */
  month: string;
  usd: number;
  limitUsd: number;
  /** Today, UTC. */
  day: { date: string; usd: number; limitUsd: number };
}

/** One line of the verbatim transcript. Cantonese stays in 口語. */
export interface TranscriptSegment {
  /** Seconds from start of recording. */
  start: number;
  end: number;
  /** "Speaker 1" etc. before identification, a real name after. */
  speaker: string;
  /** Verbatim. Written Cantonese where Cantonese was spoken, Latin script for English. */
  text: string;
  /** Rough language mix, for debugging transcription quality. */
  language?: 'yue' | 'en' | 'mixed' | 'other';
}

export interface SpeakerIdentification {
  /** The diarization label, e.g. "Speaker 1". */
  speakerId: string;
  /** Best guess at the real name, or null if never introduced. */
  name: string | null;
  /** Role or title if stated, e.g. "Finance Director". */
  role?: string | null;
  confidence: 'high' | 'medium' | 'low';
  /** Verbatim words that justified the mapping, so you can check it. */
  evidence?: string | null;
  evidenceTime?: number | null;
  /** How much this speaker talked -- helps you spot a mis-split speaker. */
  segmentCount: number;
  /**
   * Set by the person confirming: this label is the same person as `sameAs`
   * (another speakerId). Diarization sometimes splits one voice in two. Always
   * points at a speaker that is not itself merged -- chains are flattened on
   * save. Absent on unmerged speakers and on lists saved before merging existed.
   */
  sameAs?: string;
  /**
   * Set by the person confirming: this voice is not a member of the meeting (a
   * video, a waiter, a passer-by). Its `name`, if any, is a description such as
   * "Video clip". Absent = participant. Never set together with `sameAs`.
   */
  notParticipant?: true;
}

/** One sentence a speaker said, to play back on the confirm screen. */
export interface SpeakerClip {
  /** Seconds from the start; also the `at` passed to /clip. */
  start: number;
  end: number;
  /** The sentence's verbatim text. */
  text: string;
}

/** Worked out from transcript.json on each GET; never stored. */
export interface SpeakerSample {
  speakerId: string;
  /** Sum of (end - start) of this label's own segments, in seconds, never negative. */
  talkSeconds: number;
  /** Up to 4, in time order. */
  clips: SpeakerClip[];
}

/** Every substantive claim in the minutes points back at the recording. */
export interface Evidence {
  /** Seconds from start, so you can jump to it in the audio. */
  time: number;
  /** Verbatim quote in the language actually spoken. */
  quote: string;
}

/**
 * The minutes are bilingual: every drafted part carries a parallel rendering
 * in formal written Chinese (書面語, Traditional characters as used in Hong
 * Kong) -- a translation of the drafted English, never a transcription of the
 * colloquial Cantonese actually spoken. The Zh fields are optional because
 * minutes drafted before this existed still have to render.
 */
export interface ActionItem {
  owner: string;
  action: string;
  actionZh?: string | null;
  dueDate: string | null;
  evidence: Evidence | null;
  confidence: 'high' | 'medium' | 'low';
}

export interface Motion {
  text: string;
  textZh?: string | null;
  proposedBy: string | null;
  secondedBy: string | null;
  outcome: 'carried' | 'carried unanimously' | 'defeated' | 'withdrawn' | 'deferred' | 'unclear';
  votesFor: number | null;
  votesAgainst: number | null;
  abstentions: number | null;
  evidence: Evidence | null;
  confidence: 'high' | 'medium' | 'low';
}

export interface MinuteItem {
  /** e.g. "4" or "4.2". */
  number: string;
  heading: string;
  headingZh?: string | null;
  /** Formal English prose. Past tense, third person, no direct address. */
  discussion: string;
  discussionZh?: string | null;
  /** RESOLVED THAT ... statements. */
  resolutions: string[];
  /** Parallel to resolutions, index for index. */
  resolutionsZh?: string[];
  motions: Motion[];
  actions: ActionItem[];
  evidence: Evidence[];
}

export interface Minutes {
  bodyName: string;
  title: string;
  date: string;
  startTime: string | null;
  endTime: string | null;
  location: string;
  chair: string | null;
  secretary: string | null;
  present: string[];
  inAttendance: string[];
  apologies: string[];
  items: MinuteItem[];
  /** Things the model could not resolve and a human must check before sign-off. */
  flaggedForReview: string[];
  nextMeeting: string | null;
  nextMeetingZh?: string | null;
}

/**
 * A rolling summary block, produced every few minutes while the meeting runs.
 *
 * This is what makes the meeting reviewable in the room. Scrolling an hour of
 * raw transcript to remember what was discussed does not work -- you have to
 * already know what you are looking for. A dozen timestamped topic blocks can
 * actually be scanned.
 *
 * Deliberately kept out of the final minutes pipeline: these are mid-meeting
 * impressions formed without knowing how the discussion ends, and the minutes
 * are drafted independently from the complete transcript.
 */
export interface DigestBlock {
  start: number;
  end: number;
  heading: string;
  bullets: string[];
  /** Provisional. Anything that sounded like a decision, subject to change. */
  decisions: string[];
  /** True when this continues the topic of the previous block. */
  continuesPrevious: boolean;
}

/** Server -> client over the websocket during recording. */
export type ServerEvent =
  | { type: 'ready'; meetingId: string }
  | { type: 'live'; start: number; end: number; text: string }
  /** Recording-seconds that will have no live text: the call failed, or a newer chunk replaced it. */
  | { type: 'live_gap'; start: number; end: number }
  | { type: 'digest'; block: DigestBlock }
  | { type: 'roll_call_ended'; at: number; namesHeard: string[] }
  | { type: 'chunk_ack'; index: number; seconds: number }
  | { type: 'error'; message: string }
  /** Sent once per connection per scope. Recording carries on regardless. */
  | { type: 'spend_limit'; scope: SpendScope; message: string };
