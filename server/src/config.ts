import path from 'node:path';
import { loadEnv } from './env.js';

// Before anything below reads process.env.
loadEnv();

function required(name: string): string {
  const v = process.env[name];
  if (!v) {
    throw new Error(
      `Missing required env var ${name}. Copy .env.example to .env and fill it in.`,
    );
  }
  return v;
}

/**
 * Audio format used end to end. The browser downsamples whatever the mic gives
 * us to this, we stream raw PCM to the server, and the server wraps it in a WAV
 * header on the way to Gemini. 16 kHz mono is what speech models want anyway --
 * sending 48 kHz stereo would cost 6x the bytes for no accuracy gain.
 */
export const AUDIO = {
  sampleRate: 16_000,
  channels: 1,
  bytesPerSample: 2,
} as const;

export const bytesPerSecond =
  AUDIO.sampleRate * AUDIO.channels * AUDIO.bytesPerSample;

export const WAV_HEADER_BYTES = 44;

/**
 * 10 MB of audio becomes ~13.4 MB of base64, which leaves comfortable room for
 * the prompt inside a request limit of around 20 MB.
 */
const MAX_INLINE_AUDIO_BYTES = 10 * 1024 * 1024;

/**
 * Audio retention. `0` deletes as soon as the minutes exist; a number keeps it
 * that many days; `forever` (or any negative number) keeps it indefinitely.
 *
 * Storage is not the constraint -- 16 kHz mono is about 115 MB an hour, so a
 * hundred two-hour meetings is roughly fifty US cents a month, and pennies once
 * the lifecycle rules age them into colder classes. The reason to bound it is
 * that these are recordings of colleagues' voices, and "indefinitely" should be
 * a decision somebody made rather than a default nobody noticed.
 */
function parseRetention(raw: string | undefined): number {
  if (raw === undefined || raw === '') return 30;
  if (/^forever$|^never$|^indefinite/i.test(raw.trim())) return Number.POSITIVE_INFINITY;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 30;
  return n < 0 ? Number.POSITIVE_INFINITY : n;
}

/**
 * A spending limit in USD. Unset, blank or not a plain non-negative number means
 * the default -- a typo must not remove the limit. 0 is meaningful: no AI calls.
 */
export function parseSpendLimit(raw: string | undefined, fallback: number, name = 'limit'): number {
  const text = (raw ?? '').trim();
  if (text === '') return fallback;
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) {
    console.warn(`[config] ${name}="${raw}" is not an amount in USD; using ${fallback}`);
    return fallback;
  }
  return Number(text);
}

function nonNegativeNumber(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return raw !== undefined && raw.trim() !== '' && Number.isFinite(n) && n >= 0 ? n : fallback;
}

function positiveNumber(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return raw !== undefined && raw.trim() !== '' && Number.isFinite(n) && n > 0 ? n : fallback;
}

export const config = {
  port: Number(process.env.PORT ?? 8080),

  projectId: required('GOOGLE_CLOUD_PROJECT'),
  /**
   * Where Vertex serves the model from -- not where this container runs.
   *
   * Both default models are served on the global endpoint, so this defaults to
   * "global" while the service and the recordings stay in whichever region you
   * deployed to. The consequence is worth being explicit about: inference may
   * happen outside that region. That was accepted deliberately. If it stops
   * being acceptable, both models are also listed on the "us" and "eu"
   * multi-region endpoints -- untested here, so run the preflight check first.
   */
  location: process.env.GOOGLE_CLOUD_LOCATION ?? 'global',

  models: {
    live: process.env.MODEL_LIVE || 'gemini-3.5-flash-lite',
    /** Also used by the roll-call check. */
    digest: process.env.MODEL_DIGEST || 'gemini-3.5-flash-lite',
    transcribe: process.env.MODEL_TRANSCRIBE || 'gemini-3.5-flash-lite',
    identify: process.env.MODEL_IDENTIFY || 'gemini-3.8-flash',
    minutes: process.env.MODEL_MINUTES || 'gemini-3.8-flash',
  },

  gcsBucket: process.env.GCS_BUCKET || undefined,

  /**
   * How long to keep the recording after the minutes are drafted.
   *
   * 0 deletes it immediately, which is the strongest privacy posture and lets
   * you tell the room the recording does not survive. Anything higher keeps it
   * so a disputed minute can be settled by listening to what was actually said
   * -- the quotes already carry timestamps, so this turns the evidence layer
   * from "trust the translation" into "play the eight seconds".
   *
   * Bounded on purpose. Voice recordings of colleagues accumulating forever is
   * a records-retention decision nobody consciously made; a month is long
   * enough to settle an argument about last week's meeting.
   */
  retainAudioDays: parseRetention(process.env.RETAIN_AUDIO_DAYS),

  dataDir: path.resolve(process.env.DATA_DIR ?? './data'),

  corsOrigins: (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),

  /**
   * Ceiling on audio sent inline in a request.
   *
   * Inline data is base64 encoded, so this becomes ~4/3 this size on the wire,
   * and the prompt rides along with it. Vertex rejects the whole request past
   * its limit, so the binary cap has to leave room for both.
   */
  maxInlineAudioBytes: MAX_INLINE_AUDIO_BYTES,

  /**
   * Segment length for the fallback path when no GCS bucket is configured.
   *
   * DERIVED, not chosen. This was hardcoded at 8 minutes, which produces a
   * 15.4 MB WAV -- 19.5 MB once base64 encoded, and over the inline cap this
   * same config file declares. Every meeting longer than one segment would
   * have failed, in the default no-bucket setup, on a request the code had
   * already been told was too big.
   *
   * Shorter segments mean more seams and slightly more speaker-label drift.
   * The real fix is a GCS bucket, which sends up to an hour in one request
   * (see transcribePieceSeconds below).
   */
  segmentSeconds: Math.floor((MAX_INLINE_AUDIO_BYTES - WAV_HEADER_BYTES) / bytesPerSecond),

  /** Overlap between segments so a sentence split across the seam survives. */
  segmentOverlapSeconds: 10,

  /**
   * Longest piece of a recording transcribed in one request when it goes by
   * reference through the bucket. Not a request-size limit but an output one:
   * the transcript comes back as one JSON reply capped at 65,536 tokens, and a
   * real recording used about 12.6 tokens a second of continuous speech, so a
   * single reply runs out somewhere between 1.5 and 2.3 hours. An hour leaves
   * room for faster speech. Longer recordings go in pieces of at most this
   * length, overlapping like the segments above. At least a minute.
   */
  transcribePieceSeconds: Math.max(
    60,
    Math.floor(positiveNumber(process.env.TRANSCRIBE_PIECE_SECONDS, 3_600)),
  ),

  /**
   * The live pass batches audio before transcribing it, and the batch size
   * ramps.
   *
   * Short chunks at the start because the first job is confirming the mic hears
   * everyone, and you want to know that within seconds, not a minute. Longer
   * chunks afterwards because the second job is scrollback -- being able to
   * check at 01:30 what was said at 00:30 -- and for that, fewer larger blocks
   * read better than a hundred fragments.
   *
   * It is also most of the cost. Every chunk re-sends the same language rules,
   * so at 20s the prompt overhead is nearly half the input tokens. Tripling the
   * chunk length past the mic-check window cuts the live pass by about a third
   * and loses nothing.
   */
  live: {
    initialChunkSeconds: Number(process.env.LIVE_INITIAL_CHUNK_SECONDS ?? 20),
    steadyChunkSeconds: Number(process.env.LIVE_STEADY_CHUNK_SECONDS ?? 60),
    rampAfterSeconds: Number(process.env.LIVE_RAMP_AFTER_SECONDS ?? 180),
  },

  /**
   * How often to fold the live transcript into a summary block. Five minutes is
   * long enough for a topic to have a shape and short enough that the block
   * boundaries roughly track the agenda.
   */
  digestIntervalSeconds: Number(process.env.DIGEST_INTERVAL_SECONDS ?? 300),

  /**
   * Ceilings on estimated AI spend, in USD at list price. Environment only: no
   * request can raise them. The defaults are about GBP 3 a meeting and GBP 10 a
   * month.
   */
  spend: {
    meetingUsd: parseSpendLimit(
      process.env.SPEND_LIMIT_MEETING_USD,
      3.9,
      'SPEND_LIMIT_MEETING_USD',
    ),
    monthUsd: parseSpendLimit(process.env.SPEND_LIMIT_MONTH_USD, 13, 'SPEND_LIMIT_MONTH_USD'),
    /** Per UTC day, so one bad day cannot use up the month. */
    dayUsd: parseSpendLimit(process.env.SPEND_LIMIT_DAY_USD, 5, 'SPEND_LIMIT_DAY_USD'),
  },

  /**
   * Post-meeting runs. A run that is going writes a heartbeat into meta.json
   * and archives it; another instance treats the run as abandoned only once the
   * heartbeat is older than `staleSeconds`. A deploy starts a new revision while
   * the old one may still be mid-run, and status alone cannot tell "running
   * over there" from "died over there".
   */
  run: {
    heartbeatSeconds: positiveNumber(process.env.RUN_HEARTBEAT_SECONDS, 60),
    staleSeconds: positiveNumber(process.env.RUN_STALE_SECONDS, 300),
    /**
     * Transcriptions and drafts at once in this process. Each holds a large
     * buffer and a long model call; a third waits or is turned away.
     */
    maxConcurrent: 2,
  },

  rollCall: {
    /** Give up waiting for introductions to end and start the meeting anyway. */
    maxSeconds: Number(process.env.ROLL_CALL_MAX_SECONDS ?? 240),
  },

  /**
   * Using a recording instead of the microphone. The file is sent in pieces
   * small enough to retry on a phone connection, kept on this instance's disk
   * until ffmpeg has turned it into the microphone's format, then deleted.
   */
  upload: {
    /** Largest file accepted. 500 MB is a three hour video call at a high bitrate. */
    maxBytes: Math.floor(positiveNumber(process.env.UPLOAD_MAX_BYTES, 500_000_000)),
    /** Longest recording accepted, which also bounds what it can cost. */
    maxSeconds: positiveNumber(process.env.UPLOAD_MAX_SECONDS, 14_400),
    /**
     * Free space kept back where the meetings are stored: an upload piece or a
     * conversion that would leave less is refused (507). On Cloud Run that
     * space is the instance's memory, shared with any meeting being recorded;
     * the default is about four hours of a live meeting's audio.
     */
    minFreeBytes: Math.floor(nonNegativeNumber(process.env.UPLOAD_MIN_FREE_BYTES, 500_000_000)),
    /** One upload request. Fixed: the web app sends pieces of exactly this size. */
    chunkBytes: 8 * 1024 * 1024,
    ffmpegPath: process.env.FFMPEG_PATH || 'ffmpeg',
    /**
     * Address space ffmpeg and ffprobe may use, through prlimit, so a file
     * built to make a decoder allocate gigabytes is stopped rather than taking
     * the instance -- and the live meetings on it -- down. Converting audio
     * needs well under this. 0 turns the cap off: a node script standing in
     * for ffmpeg in tests needs more than this to start.
     */
    memoryLimitBytes: Math.floor(nonNegativeNumber(process.env.FFMPEG_MEMORY_LIMIT_MB, 1024) * 1024 * 1024),
    ffprobePath: process.env.FFPROBE_PATH || 'ffprobe',
  },

  /**
   * Hours an upload may sit untouched before the sweep clears its files. 0 =
   * never. An upload abandoned part way, or converted and never confirmed,
   * otherwise holds hundreds of megabytes of the instance's disk -- on Cloud
   * Run, its memory -- for as long as the instance lives. Unreadable or
   * negative means the default.
   */
  uploadAbandonHours: nonNegativeNumber(process.env.UPLOAD_ABANDON_HOURS, 24),
} as const;

export type Config = typeof config;

/**
 * How much audio to batch before sending it off for a live transcription,
 * given how long the meeting has been running.
 */
export function liveChunkBytes(elapsedSeconds: number): number {
  const { initialChunkSeconds, steadyChunkSeconds, rampAfterSeconds } = config.live;
  const seconds =
    elapsedSeconds < rampAfterSeconds ? initialChunkSeconds : steadyChunkSeconds;
  return seconds * bytesPerSecond;
}
