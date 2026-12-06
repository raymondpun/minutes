export type MeetingStatus =
  | 'setup'
  | 'roll_call'
  | 'recording'
  | 'paused'
  /** File received and checked, waiting for the user to confirm. */
  | 'uploaded'
  /** The uploaded file is being converted to the microphone's format. */
  | 'converting'
  /** The live steps are running over the converted audio. */
  | 'replaying'
  | 'transcribing'
  | 'identifying'
  | 'awaiting_speakers'
  | 'drafting'
  | 'complete'
  | 'failed';

export type MeetingSource = 'microphone' | 'upload';

/** Why capture stopped. 'hidden' is a notice only (D2) and never a pause reason. */
export type InterruptionReason = 'ended' | 'muted' | 'suspended' | 'interrupted' | 'stalled';
export type PauseReason = 'manual' | InterruptionReason;

/**
 * One pause in `MeetingMeta.pauses`. Every field but `at` is optional, so
 * meta.json files from before they existed still load: `{ at }` alone is a
 * manual pause that returns to recording.
 */
export interface Pause {
  /** Recording-seconds where capture stopped. */
  at: number;
  /** Unused. */
  label?: string;
  /** Absent on old entries: treat as 'manual'. */
  reason?: PauseReason;
  /** ISO wall time of the pause. */
  pausedAt?: string;
  /** ISO wall time of the resume; absent while paused, or if the meeting ended paused. */
  resumedAt?: string;
  /** The phase to return to. */
  resumeTo?: 'recording' | 'roll_call';
  /**
   * The id the phone gave this pause, so a retry or a late report of it is
   * recognised. Never shown.
   */
  id?: string;
  /** The ids of other pauses the server merged into this entry. Never shown. */
  ids?: string[];
}

export interface UploadInfo {
  /** As the browser reported it. Display only. */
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
  title: string;
  body: string;
  location: string;
  date: string;
  startedAt?: string;
  endedAt?: string;
  /** Position in the recording, in seconds, where the roll call ended. */
  rollCallEndedAt?: number;
  /** Where recording was paused. */
  pauses: Pause[];
  chair?: string;
  secretary?: string;
  expectedAttendees: string[];
  apologies: string[];
  agenda: string[];
  status: MeetingStatus;
  progress?: string;
  error?: string;
  /** Which stage the last failure happened in. Cleared when a new run starts. */
  failedStage?: FailedStage;
  /** How many times an interrupted run was restarted without anyone asking. */
  autoResumes?: number;
  /** The run these fields belong to; new with each run a person starts. */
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
  /** When someone confirmed that everyone recorded agreed to an uploaded recording being processed. */
  consentedAt?: string;
  /** Set when live text stopped at a spending limit during a replay. Transcript and minutes still run. */
  liveLimit?: SpendScope;
}

export type FailedStage = 'converting' | 'transcribing' | 'identifying' | 'drafting';

/** Where AI spending is attributed. Roll call and digest count as live. */
export type SpendStage = 'live' | 'rollcall' | 'digest' | 'transcribe' | 'identify' | 'minutes';

/** Which limit stopped a call. `live` is the half of a meeting's limit live text may use. */
export type SpendScope = 'live' | 'meeting' | 'day' | 'month';

/** Why the last run stopped, when `error` is set. */
export type FailedReason = 'interrupted' | 'spend_limit' | 'error';

/** Estimated AI cost of one meeting, in USD at Google's list prices. */
export interface MeetingUsage {
  usd: number;
  limitUsd: number;
  /** Part of it is a full reservation or a guessed price, not a measured cost. */
  assumed: boolean;
  calls: number;
  /** Only the stages that ran. */
  byStage: Array<{ stage: SpendStage; usd: number; calls: number }>;
}

/**
 * Offered on a failed meeting: where a retry continues from, and the most it
 * can cost (a true ceiling, retries included). Null unless the meeting failed,
 * and null when transcription is needed but the recording is gone.
 */
export interface RetryOffer {
  from: FailedStage;
  /** Capped by the meeting and month limits; not by today's, which resets mid-run. */
  maxUsd: number;
  /** The limit that leaves no room to start now, or null. 'day' clears at 00:00 UTC. */
  blockedBy: SpendBlock | null;
}

/** Which limit leaves no room to start a run now. */
export type SpendBlock = 'month' | 'day' | 'meeting';

/** POST /upload/finish and GET /upload/offer: what processing an upload can cost. */
export interface UploadOffer {
  meta: MeetingMeta;
  maxUsd: number;
  blockedBy: SpendBlock | null;
}

/** Redrafting finished minutes from the saved transcript and names. */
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

export interface TranscriptSegment {
  start: number;
  end: number;
  speaker: string;
  text: string;
  language?: 'yue' | 'en' | 'mixed' | 'other';
}

export interface SpeakerIdentification {
  speakerId: string;
  name: string | null;
  role?: string | null;
  confidence: 'high' | 'medium' | 'low';
  evidence?: string | null;
  evidenceTime?: number | null;
  segmentCount: number;
  /**
   * Set by the person confirming: this label is the same person as `sameAs`
   * (another speakerId). Always points at a speaker that is not itself merged.
   * Absent on unmerged speakers and on lists saved before merging existed.
   */
  sameAs?: string;
  /**
   * Set by the person confirming: this voice is not a member of the meeting (a
   * video, a waiter, a passer-by). Its `name`, if any, is a description.
   * Never set together with `sameAs`.
   */
  notParticipant?: true;
}

/** One speaker's entry in PUT /api/meetings/:id/speakers. */
export interface SpeakerConfirmation {
  speakerId: string;
  /** Empty clears the name. Ignored (cleared) on a merged speaker. */
  name: string;
  /** Null keeps the saved role. */
  role: string | null;
  sameAs: string | null;
  notParticipant: boolean;
}

/** One sentence a speaker said, to play back on the confirm screen. */
export interface SpeakerClip {
  /** Seconds from the start; also the `at` passed to /clip. */
  start: number;
  end: number;
  /** The sentence's verbatim text. */
  text: string;
}

/** Worked out by the server from the transcript; only sent at awaiting_speakers. */
export interface SpeakerSample {
  speakerId: string;
  /** Total seconds this label spoke, never negative. */
  talkSeconds: number;
  /** Up to 4, in time order. */
  clips: SpeakerClip[];
}

export interface LiveLine {
  start: number;
  end: number;
  text: string;
}

/**
 * A rolling summary block produced every few minutes during the meeting. This
 * is what makes an hour-old discussion reviewable in the room — a dozen
 * timestamped topics can be scanned, an hour of raw transcript cannot.
 */
export interface DigestBlock {
  start: number;
  end: number;
  heading: string;
  bullets: string[];
  /** Provisional — heard mid-discussion, before the outcome was known. */
  decisions: string[];
  continuesPrevious: boolean;
}

export interface Evidence {
  time: number;
  quote: string;
}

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
  outcome:
    | 'carried'
    | 'carried unanimously'
    | 'defeated'
    | 'withdrawn'
    | 'deferred'
    | 'unclear';
  votesFor: number | null;
  votesAgainst: number | null;
  abstentions: number | null;
  evidence: Evidence | null;
  confidence: 'high' | 'medium' | 'low';
}

export interface MinuteItem {
  number: string;
  heading: string;
  headingZh?: string | null;
  discussion: string;
  discussionZh?: string | null;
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
  flaggedForReview: string[];
  nextMeeting: string | null;
  nextMeetingZh?: string | null;
}

export interface MeetingSnapshot {
  meta: MeetingMeta;
  transcript: TranscriptSegment[];
  speakers: SpeakerIdentification[];
  /** An array while the meeting is at awaiting_speakers, else null. */
  speakerSamples?: SpeakerSample[] | null;
  minutes: Minutes | null;
  markdown: string | null;
  live: LiveLine[];
  digest: DigestBlock[];
  audioSeconds: number;
  audioAvailable: boolean;
  usage: MeetingUsage;
  retry: RetryOffer | null;
  /** Offered on complete meetings that have a saved transcript. */
  redraft?: RedraftOffer | null;
}

/** Server -> client over the websocket during recording. */
export type ServerEvent =
  | { type: 'ready'; meetingId: string }
  | { type: 'live'; start: number; end: number; text: string }
  | { type: 'digest'; block: DigestBlock }
  | { type: 'roll_call_ended'; at: number; namesHeard: string[] }
  | { type: 'chunk_ack'; index: number; seconds: number }
  | { type: 'error'; message: string }
  /** Sent once per connection per scope. Recording carries on regardless. */
  | { type: 'spend_limit'; scope: SpendScope; message: string }
  /** Recording-seconds with no live text: its chunk failed or was dropped. */
  | { type: 'live_gap'; start: number; end: number };
