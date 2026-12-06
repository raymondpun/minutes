import express, { type Express } from 'express';
import fsp from 'node:fs/promises';
import { bytesPerSecond, config } from './config.js';
import * as convert from './convert.js';
import { liveReplayCeiling, priceRun } from './estimate.js';
import { HttpError, requireStatus, TooManyRuns, wrap } from './http-errors.js';
import * as gcs from './gcs.js';
import { REPLAY_LIVE_ATTEMPTS } from './gemini.js';
import { createLiveSession } from './live-session.js';
import { freeBytes } from './space.js';
import { ledger } from './spend.js';
import * as store from './store.js';
import { pcmDurationSeconds } from './wav.js';
import type { FailedStage, MeetingMeta, SpendBlock, SpendScope, UploadInfo } from './types.js';

/**
 * Using a recording made elsewhere instead of the microphone.
 *
 * The file arrives in pieces. Finish checks the container with ffprobe and
 * converts it with ffmpeg into the same audio.pcm the microphone writes -- in
 * the background, and free: no model is called. Only then is it priced, on the
 * length of the converted audio: a container's own idea of its length can be
 * missing (a webm recorded in a browser) or a guess a third of the truth (a VBR
 * mp3 without a Xing header). Once the person confirms, the live steps read the
 * audio through, so the live text and summaries exist as for a recorded
 * meeting, and the transcription a meeting gets after Stop follows.
 */

/** What these routes need from the pipeline in index.ts. */
export interface UploadDeps {
  startRun: (
    id: string,
    prepare: () => Promise<(() => Promise<void>) | undefined>,
    opts?: { free?: boolean },
  ) => Promise<void>;
  /** Fields every run a person starts sets. */
  userRun: () => Partial<MeetingMeta>;
  archive: (id: string) => Promise<void>;
  /** Refuses (409) while another instance's lease on the meeting is live. */
  notRunningElsewhere: (id: string) => Promise<void>;
  runTranscription: (id: string) => Promise<void>;
  recordFailure: (id: string, stage: FailedStage, err: unknown) => Promise<void>;
  /** Whether this process holds the meeting for a run (a conversion included). */
  runningHere: (id: string) => boolean;
  /** Do `work` holding the meeting's claim; undefined, without doing it, if it is already held. */
  whileHeld: <T>(id: string, work: () => Promise<T>) => Promise<T | undefined>;
  /** Whether a run's heartbeat says another instance is working on the meeting. */
  leaseHeld: (meta: MeetingMeta) => boolean;
}

/** What the sweep is told: the time it is now, and how old counts as abandoned. */
export interface SweepOptions {
  now?: number;
  hours?: number;
}

export interface Uploads {
  /**
   * Convert the uploaded file into audio.pcm and leave the meeting `uploaded`,
   * priced on what was converted. For finish, Try again and a resume. Never a
   * paid step, and never throws: a failure is recorded on the meeting.
   */
  convert: (id: string, found?: convert.Probe) => Promise<void>;
  /** Whether the uploaded file is still on this instance's disk. */
  sourceExists: (id: string) => Promise<boolean>;
  /** Back to setup with nothing received, saying why; the meeting can be uploaded to again. */
  startAgain: (id: string, why: string) => Promise<MeetingMeta>;
  /**
   * Clear the local files of uploads untouched for `hours` (UPLOAD_ABANDON_HOURS).
   * Resolves to what was removed, as `<id>/<file>`.
   */
  sweep: (options?: SweepOptions) => Promise<string[]>;
}

/** Try again on a conversion whose file is no longer here. */
export const UPLOAD_GONE =
  'The uploaded file is no longer on the server, so it cannot be converted. Choose the same file again to upload it.';

/**
 * The file kept until conversion, and the converted audio, are on this
 * instance's disk only. Cloud Run replaces instances (a deploy, scaling to
 * zero), and with them the disk; the meeting record survives in the bucket.
 */
export const LOST_ON_RESTART =
  'The server restarted before the recording was ready, and the file it had was lost with it. ' +
  'Choose the same file again to upload it.';

const NO_CONSENT = 'Confirm that everyone recorded agreed to it.';

const BLOCKED: Record<SpendBlock, string> = {
  month: 'The AI spending limit for this month leaves no room to process this recording.',
  day:
    'The AI spending limit for today (UTC) leaves no room to process this recording. ' +
    'It resets at 00:00 UTC.',
  meeting: 'The AI spending limit for a meeting leaves no room to process this recording.',
};

/**
 * ffprobe and ffmpeg one at a time on this server, separately from the run
 * slots (which are for paid work). Each can take a CPU and up to
 * FFMPEG_MEMORY_LIMIT_MB, and on Cloud Run the disk a conversion writes to is
 * memory too -- shared with any meeting being recorded.
 */
let conversionBusy = false;
const conversionWaiters: Array<() => void> = [];

/** How long finish waits for its turn to check a file before answering 503. */
const CHECK_WAIT_MS = 20_000;

const CONVERTER_BUSY =
  'Another recording is being converted on the server just now. Try again in a minute.';

/**
 * Wait for the turn to run ffprobe or ffmpeg, and resolve with the function
 * that gives it up. With `waitMs`, give up waiting after that long (503).
 */
function conversionTurn(waitMs?: number): Promise<() => void> {
  return new Promise((resolve, reject) => {
    const grant = () => {
      conversionBusy = true;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        const next = conversionWaiters.shift();
        // Handed straight on, so a waiter cannot be overtaken.
        if (next) next();
        else conversionBusy = false;
      });
    };
    if (!conversionBusy) return grant();
    let timer: NodeJS.Timeout | undefined;
    const waiter = () => {
      clearTimeout(timer);
      grant();
    };
    conversionWaiters.push(waiter);
    if (waitMs !== undefined) {
      timer = setTimeout(() => {
        const at = conversionWaiters.indexOf(waiter);
        if (at !== -1) conversionWaiters.splice(at, 1);
        reject(new HttpError(503, CONVERTER_BUSY));
      }, waitMs);
    }
  });
}

/**
 * Refuse a step that would leave less than UPLOAD_MIN_FREE_BYTES free where
 * the meetings are kept. On Cloud Run that "disk" is the instance's memory, so
 * filling it would stop a meeting being recorded on the same instance.
 */
async function requireFreeSpace(neededBytes: number, message: string): Promise<void> {
  // In a container, also bounded by its memory: see space.ts.
  const free = await freeBytes(config.dataDir);
  if (free === null) {
    console.warn('[upload] could not tell the free space of the data folder; not checked');
    return;
  }
  if (free < neededBytes + config.upload.minFreeBytes) {
    console.warn(
      `[upload] refused a step needing ${neededBytes} bytes: ${free} free, ${config.upload.minFreeBytes} kept in reserve`,
    );
    throw new HttpError(507, message);
  }
}

const NO_ROOM_TO_UPLOAD =
  'The server does not have enough free space for the rest of this file just now. Try again later.';
const NO_ROOM_TO_CONVERT =
  'The server does not have enough free space to convert this recording just now. Try again later.';

/** What converting can write: the probed length as 16 kHz mono, or the most accepted if unknown. */
const conversionBytes = (found: convert.Probe) =>
  Math.ceil(found.durationSeconds ?? config.upload.maxSeconds) * bytesPerSecond;

/** At least this often while the live steps read through a recording. */
const PROGRESS_EVERY_MS = 10_000;

/** What the live steps read at a time: one second, as the web app sends it. */
const FRAME_BYTES = bytesPerSecond;

/**
 * Pieces of one upload, and finishing it, one at a time per meeting: two
 * requests with the same offset would otherwise both pass the offset check and
 * write over each other.
 */
const uploadQueues = new Map<string, Promise<unknown>>();

function oneAtATime<T>(id: string, work: () => Promise<T>): Promise<T> {
  const next = (uploadQueues.get(id) ?? Promise.resolve()).then(work, work);
  const settled = next.catch(() => {});
  uploadQueues.set(id, settled);
  void settled.then(() => {
    if (uploadQueues.get(id) === settled) uploadQueues.delete(id);
  });
  return next;
}

/** A whole number from the query string, or a 400. */
function wholeNumber(value: unknown, name: string): number {
  if (typeof value !== 'string' || !/^\d{1,16}$/.test(value)) {
    throw new HttpError(400, `${name} must be a whole number of bytes.`);
  }
  return Number(value);
}

/**
 * The file name as the browser reported it, for display only. Control and
 * direction-changing characters are removed so it cannot disguise itself on
 * screen.
 */
function displayName(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, '')
    .trim()
    .slice(0, 200);
}

function requireUploadSetup(meta: MeetingMeta, action: string): void {
  if (meta.source !== 'upload') {
    throw new HttpError(409, `Cannot ${action} a meeting that is not using a recording.`);
  }
  requireStatus(meta, action, ['setup']);
}

/**
 * The most processing the uploaded recording can cost, and whether a limit
 * stops it now -- on the converted audio's length, set when it became
 * `uploaded`.
 */
function priceUpload(meta: MeetingMeta) {
  const seconds = meta.upload?.durationSeconds ?? 0;
  return priceRun(
    meta,
    'transcribing',
    seconds,
    { transcript: null, speakers: [] },
    liveReplayCeiling(seconds, ledger().now()),
  );
}

/**
 * Whether the converted audio goes to the bucket before the person has
 * agreed to anything, so an `uploaded` meeting survives the instance.
 *
 * Not with RETAIN_AUDIO_DAYS=0. That promises the audio is deleted as soon as
 * the minutes exist, which the app does itself at drafting; deploy.sh sets no
 * lifecycle rule then, so a recording that is never processed would stay in
 * the bucket indefinitely. Without it a lost instance means uploading again.
 * With any other setting the object, named audio.wav, is under the bucket's
 * lifecycle rule like every recording, processed or not.
 */
const archiveBeforeConsent = () => gcs.enabled() && config.retainAudioDays !== 0;

/**
 * Back to setup with nothing received, where the web app asks for the same
 * file again, saying why. For a file or converted audio this server no
 * longer has. Whatever is left of the old recording goes: a new upload
 * replaces it.
 */
async function startAgain(id: string, why = LOST_ON_RESTART): Promise<MeetingMeta> {
  const meta = await store.readMeta(id);
  await store.deleteAudio(id);
  await gcs.deleteAudio(id).catch((err) => console.warn(`[upload] could not delete archived audio of ${id}:`, err));
  return store.patchMeta(id, {
    status: 'setup',
    progress: undefined,
    error: why,
    // A new file is a new recording to agree to.
    consentedAt: undefined,
    failedStage: undefined,
    failedReason: undefined,
    upload: meta.upload && {
      ...meta.upload,
      receivedBytes: 0,
      durationSeconds: undefined,
      replayedSeconds: undefined,
    },
  });
}

/** Said on a meeting whose abandoned upload the sweep cleared. */
export const abandonedUpload = (hours: number) =>
  `This upload was left unfinished for over ${hours} hours, so the part received was removed. ` +
  'Choose the same file again to upload it.';

/**
 * How long after a meeting's local record is written its archive can land:
 * archive() queues per meeting and retries for a few seconds, each attempt a
 * read and a guarded write of up to 15 seconds. An archived record written
 * later than this after the local one was written by someone else.
 */
const ARCHIVE_LAG_MS = 10 * 60_000;

/** Whether `file` was last written before `cutoff` (ms). A missing file is not. */
async function writtenBefore(file: string, cutoff: number): Promise<boolean> {
  try {
    return (await fsp.stat(file)).mtimeMs < cutoff;
  } catch {
    return false;
  }
}

/**
 * Whether `file` is gone. The removals in store do not all report a failure
 * (deleteAudio settles each one), so the sweep looks before it says it removed
 * anything. A file that cannot be looked at is not taken as gone.
 */
async function gone(file: string): Promise<boolean> {
  try {
    await fsp.stat(file);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

let latestSweep: Uploads['sweep'] | undefined;

/** The sweep of the server started last in this process: for tests to call directly. */
export function sweepAbandonedUploads(options?: SweepOptions): Promise<string[]> {
  if (!latestSweep) return Promise.reject(new Error('No server has registered the upload routes'));
  return latestSweep(options);
}

const minutes = (seconds: number) => Math.floor(seconds / 60);
const ofMinutes = (seconds: number) => Math.max(1, Math.ceil(seconds / 60));

export function registerUploadRoutes(app: Express, deps: UploadDeps): Uploads {
  const sourceExists = async (id: string) => (await store.uploadSize(id)) > 0;

  /**
   * Whether a piece of `length` bytes at `offset` of a file of `total` bytes
   * would be taken now: the meeting, its status and source, the size, where
   * the server has got to, and the free space. Throws the answer if not.
   */
  async function checkPiece(id: string, offset: number, total: number, length: number, fileName: string) {
    const meta = await store.readMeta(id);
    requireUploadSetup(meta, 'upload a file to');
    if (total < 1) throw new HttpError(413, 'The file is empty.');
    if (total > config.upload.maxBytes) {
      throw new HttpError(
        413,
        `The file is larger than ${Math.floor(config.upload.maxBytes / 1_000_000)} MB, the most the app takes.`,
      );
    }
    const upload: UploadInfo = meta.upload ?? { fileName, totalBytes: total, receivedBytes: 0 };
    if (upload.totalBytes !== total) {
      throw new HttpError(
        409,
        'A different file is already being uploaded to this meeting. Choose the same file, or start a new meeting.',
      );
    }
    // The file on disk is what counts: after a restart it may be shorter
    // than the record says, or gone.
    const have = Math.min(upload.receivedBytes, await store.uploadSize(id));
    if (offset !== have) {
      if (have !== upload.receivedBytes) {
        await store.patchMeta(id, { upload: { ...upload, receivedBytes: have } });
      }
      throw new HttpError(409, `The server has ${have} bytes of this file; continue from there.`, {
        receivedBytes: have,
      });
    }
    if (length > config.upload.chunkBytes) throw new HttpError(413, 'This piece is larger than 8 MiB.');
    if (offset + length > total) throw new HttpError(413, 'This piece goes past the end of the file.');
    await requireFreeSpace(total - offset, NO_ROOM_TO_UPLOAD);
    return upload;
  }

  /**
   * One piece of the file. The first fixes its size and name; each after must
   * start where the last ended, which is also how a client resumes: a 409 says
   * where that is.
   *
   * Checked twice: from the headers before the body is read, so a piece that
   * would be refused is never taken into memory, and again with the body under
   * the meeting's lock, since another piece may have landed meanwhile.
   */
  app.put(
    '/api/meetings/:id/upload',
    (req, res, next) =>
      wrap(async (rq, rs) => {
        try {
          const offset = wholeNumber(rq.query.offset, 'offset');
          const total = wholeNumber(rq.query.total, 'total');
          const declared = rq.headers['content-length'];
          if (declared === undefined) {
            throw new HttpError(411, 'Send each piece with its Content-Length.');
          }
          if (!/^\d{1,16}$/.test(declared)) throw new HttpError(400, 'Content-Length must be a whole number.');
          await checkPiece(rq.params.id!, offset, total, Number(declared), displayName(rq.query.name));
        } catch (err) {
          // The body is still on its way and will not be read.
          rs.setHeader('Connection', 'close');
          throw err;
        }
        next();
      })(req, res),
    // On this route only: everywhere else a large body is refused.
    express.raw({ type: 'application/octet-stream', limit: config.upload.chunkBytes }),
    wrap(async (req, res) => {
      const id = req.params.id!;
      const offset = wholeNumber(req.query.offset, 'offset');
      const total = wholeNumber(req.query.total, 'total');
      let body: Buffer;
      if (Buffer.isBuffer(req.body)) body = req.body;
      else if (Number(req.headers['content-length'] ?? 0) === 0) body = Buffer.alloc(0);
      else throw new HttpError(415, 'Send the file as application/octet-stream.');
      const fileName = displayName(req.query.name);

      await oneAtATime(id, async () => {
        const upload = await checkPiece(id, offset, total, body.length, fileName);
        await store.writeUploadPiece(id, offset, body);
        const updated: UploadInfo = { ...upload, receivedBytes: offset + body.length };
        await store.patchMeta(id, { upload: updated });
        res.json({ receivedBytes: updated.receivedBytes, totalBytes: updated.totalBytes });
      });
    }),
  );

  /**
   * All of it is here: check the container, then convert it in the background
   * and answer 202 at once. The meeting is `converting` until the audio is
   * ready and priced, then `uploaded`; the web app polls it.
   *
   * Under the meeting's claim, so a second finish or a resume cannot convert
   * it at the same time, but without a run slot: nothing here is paid for.
   */
  app.post(
    '/api/meetings/:id/upload/finish',
    wrap(async (req, res) => {
      const id = req.params.id!;
      await oneAtATime(id, () =>
        deps.startRun(
          id,
          async () => {
            const meta = await store.readMeta(id);
            requireUploadSetup(meta, 'finish the upload of');
            const upload = meta.upload;
            const onDisk = await store.uploadSize(id);
            if (!upload || upload.totalBytes <= 0 || upload.receivedBytes !== upload.totalBytes || onDisk !== upload.totalBytes) {
              const have = Math.min(upload?.receivedBytes ?? 0, onDisk);
              throw new HttpError(409, 'The whole file has not arrived yet.', { receivedBytes: have });
            }

            const release = await conversionTurn(CHECK_WAIT_MS);
            let found: convert.Probe;
            try {
              found = await checked(() => convert.probe(store.uploadPath(id)));
            } finally {
              release();
            }
            await requireFreeSpace(conversionBytes(found), NO_ROOM_TO_CONVERT);
            const updated = await store.patchMeta(id, {
              ...deps.userRun(),
              status: 'converting',
              progress: 'Converting the recording',
              consentedAt: undefined,
              upload: { ...upload, durationSeconds: undefined, replayedSeconds: undefined },
            });
            // In the bucket from here on, so that an instance lost while
            // converting leaves a meeting the next one finds and explains,
            // rather than one that has vanished.
            await deps.archive(id);
            res.status(202).json(updated);
            return () => convertToUploaded(id, found);
          },
          { free: true },
        ),
      );
    }),
  );

  /** The confirm screen, and again after a page reload. */
  app.get(
    '/api/meetings/:id/upload/offer',
    wrap(async (req, res) => {
      const meta = await store.readMeta(req.params.id!);
      requireStatus(meta, 'price the recording of', ['uploaded']);
      res.json({ meta, ...(await priceUpload(meta)) });
    }),
  );

  /** Confirmed, with the room's consent: read through the live steps, then transcribe. */
  app.post(
    '/api/meetings/:id/upload/process',
    wrap(async (req, res) => {
      if (req.body?.consent !== true) throw new HttpError(400, NO_CONSENT);
      const id = req.params.id!;
      // A conversion writes `uploaded` and then still holds the meeting while
      // it removes the uploaded file and archives the record -- several bucket
      // writes. The confirm screen appears on `uploaded`, so a quick tap lands
      // in that window; wait for the conversion to let go rather than answer
      // "busy" to a meeting that says it is ready.
      if ((await store.readMeta(id)).status === 'uploaded') {
        for (let waited = 0; deps.runningHere(id) && waited < CONVERSION_SETTLE_MS; waited += 100) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      try {
        await deps.startRun(id, async () => {
          const meta = await store.readMeta(id);
          requireStatus(meta, 'process the recording of', ['uploaded']);
          // This copy says `uploaded`; another instance may already have
          // taken the recording on from there.
          // This one first: an unreadable bucket is a 503 (try again), which
          // notRunningElsewhere would report as a 409 (busy).
          await notProcessedElsewhere(id);
          await deps.notRunningElsewhere(id);
          // If Cloud Run has replaced the instance since conversion, the local
          // audio is gone. The bucket's copy is fetched by the run; without
          // one, back to setup, where the same file can be chosen again,
          // rather than a paid run that fails at its first step.
          if ((await store.pcmSize(id)) === 0 && !(await archivedAudio(id))) {
            await startAgain(id);
            await deps.archive(id);
            throw new HttpError(409, LOST_ON_RESTART, { receivedBytes: 0 });
          }
          // What was priced is what will be processed: the audio must still be
          // the length the offer was made on.
          const priced = await audioMatchesOffer(id, meta);
          if (priced !== true) {
            const seconds = priced.actualSeconds;
            const updated = await store.patchMeta(id, {
              durationSeconds: seconds,
              upload: meta.upload && { ...meta.upload, durationSeconds: seconds },
            });
            throw new HttpError(409, LENGTH_CHANGED, { meta: updated, ...(await priceUpload(updated)) });
          }
          const { blockedBy } = await priceUpload(meta);
          if (blockedBy) throw new HttpError(409, BLOCKED[blockedBy]);
          // Nothing else writes this meeting's audio now: a websocket opened
          // on it by mistake must not append to the converted file.
          await store.closePcm(id);
          // Left only if the instance stopped between `uploaded` and deleting it.
          await store.deleteUpload(id);
          const updated = await store.patchMeta(id, {
            ...deps.userRun(),
            status: 'replaying',
            progress: 'Reading through the recording',
            consentedAt: new Date().toISOString(),
            liveLimit: undefined,
          });
          // Archived before the long job, as Stop does: an instance lost from
          // here on leaves a status the next one resumes from.
          await deps.archive(id);
          res.json(updated);
          return () => replayThenTranscribe(id);
        });
      } catch (err) {
        // The cap on runs at once, which for this request is a 429: nothing is
        // wrong with the meeting, try again shortly.
        if (err instanceof TooManyRuns) throw new HttpError(429, err.message);
        throw err;
      }
    }),
  );

  /**
   * ffmpeg into audio.pcm; the real length, from the audio, priced as
   * `uploaded`; and only then is the uploaded file deleted, so that there is
   * no moment when neither is complete.
   */
  async function convertToUploaded(id: string, given?: convert.Probe): Promise<void> {
    let release: (() => void) | undefined;
    try {
      await store.setStatus(
        id,
        'converting',
        conversionBusy ? 'Waiting for another recording to finish converting' : 'Converting the recording',
      );
      release = await conversionTurn();
      await store.patchMeta(id, { progress: 'Converting the recording' });
      await store.closePcm(id);
      // Left by a conversion this process was killed in the middle of.
      await store.removeStaleTemps(id);
      if ((await store.uploadSize(id)) === 0) {
        // Only a restart loses it: nothing to try again, so not a failure.
        console.warn(`[upload] ${id} was converting, but its file is gone; back to setup`);
        await startAgain(id);
        await deps.archive(id);
        return;
      }

      const src = store.uploadPath(id);
      const found = given ?? (await convert.probe(src));
      // Again here: it may have waited, or be a Try again or a resume.
      await requireFreeSpace(conversionBytes(found), NO_ROOM_TO_CONVERT);
      let lastWrite = 0;
      await convert.toPcm(src, found, store.pcmPath(id), (seconds) => {
        if (Date.now() - lastWrite < 2_000) return;
        lastWrite = Date.now();
        void store
          .patchMeta(id, {
            progress:
              found.durationSeconds === undefined
                ? `Converting the recording: ${minutes(seconds)} min so far`
                : `Converting the recording: ${minutes(seconds)} of ${ofMinutes(found.durationSeconds)} min`,
          })
          .catch(() => {});
      });
      // ffmpeg is done: the next conversion need not wait for the upload to
      // the bucket below, which is network time, not CPU or memory.
      release();

      const bytes = await store.pcmSize(id);
      if (archiveBeforeConsent()) {
        // Before `uploaded`, so an uploaded meeting always has a copy that
        // outlives this instance. Replaced, never reused: an object there is
        // from an earlier file. A failure here is not the recording's fault;
        // the meeting still works on this instance.
        await store.patchMeta(id, { progress: 'Saving the recording' });
        await gcs
          .uploadAudioFromFile(id, store.pcmPath(id), bytes)
          .catch((err) => console.warn(`[upload] could not archive the converted audio of ${id}:`, err));
      }

      const seconds = pcmDurationSeconds(bytes);
      const meta = await store.readMeta(id);
      await store.patchMeta(id, {
        status: 'uploaded',
        progress: undefined,
        durationSeconds: seconds,
        upload: meta.upload && { ...meta.upload, durationSeconds: seconds, replayedSeconds: undefined },
      });
      await store.deleteUpload(id);
      await deps.archive(id);
    } catch (err) {
      if (!(err instanceof convert.UnsupportedRecording) && !(err instanceof HttpError)) {
        console.error(`[upload] converting ${id} failed:`, err);
      }
      await deps.recordFailure(id, 'converting', forThePerson(err));
    } finally {
      // On any way out before that. Giving it up twice is harmless.
      release?.();
    }
  }

  async function replayThenTranscribe(id: string): Promise<void> {
    try {
      if ((await store.pcmSize(id)) === 0) {
        // Converted on an instance that has gone; the bucket has the audio.
        await store.patchMeta(id, { progress: 'Fetching the recording' });
        await gcs.downloadAudioToFile(id, store.pcmPath(id));
      } else if (gcs.enabled() && !archiveBeforeConsent()) {
        // RETAIN_AUDIO_DAYS=0: nothing went to the bucket before consent.
        // Now there is consent, and an instance lost during the replay must
        // still leave a recording to transcribe. Drafting deletes it, as it
        // does every recording with that setting.
        await store.patchMeta(id, { progress: 'Saving the recording' });
        await gcs
          .uploadAudioFromFile(id, store.pcmPath(id), await store.pcmSize(id))
          .catch((err) => console.warn(`[upload] could not archive the audio of ${id}:`, err));
      }
      if ((await replayLive(id)) === 'deleted') {
        console.warn(`[upload] ${id} was deleted while it was being read through; stopped`);
        return;
      }
    } catch (err) {
      // Live text is a convenience; the transcript is made from the file, or
      // from the bucket's copy if fetching it is what failed.
      console.error(`[upload] reading ${id} through the live steps failed; transcribing anyway:`, err);
    }
    try {
      await store.patchMeta(id, { status: 'transcribing', progress: 'Preparing recording' });
      await deps.archive(id);
    } catch (err) {
      await deps.recordFailure(id, 'transcribing', err);
      return;
    }
    await deps.runTranscription(id);
  }

  /**
   * An upload's large files are on this instance's disk -- on Cloud Run, its
   * memory. One abandoned part way (the person walked away, or started a new
   * meeting for the same file) reaches the server as nothing at all, so there
   * is no moment to clean up at; nor does one converted and never confirmed.
   * This sweep finds them by age instead: the file, and the meeting's record,
   * both untouched for `hours`.
   *
   * Only ever an uploaded recording's meeting, in `setup`, `failed` at
   * converting, or `uploaded`: never one being recorded, converted or
   * processed, here or elsewhere, nor one deleted. Each is decided again under
   * its upload queue and its claim, so a piece, a finish or a confirm cannot
   * land in the middle.
   */
  async function sweep({ now = Date.now(), hours = config.uploadAbandonHours }: SweepOptions = {}) {
    const removed: string[] = [];
    if (!(hours > 0)) return removed;
    for (const seen of await store.listMeetings()) {
      if (seen.source !== 'upload' || !['setup', 'failed', 'uploaded'].includes(seen.status)) continue;
      // Pieces arriving, or a finish being taken: in use, not abandoned.
      if (uploadQueues.has(seen.id)) continue;
      try {
        const files = await oneAtATime(seen.id, () =>
          deps.whileHeld(seen.id, () => sweepOne(seen.id, now, hours)),
        );
        removed.push(...(files ?? []));
      } catch (err) {
        // One meeting's failure does not stop the rest.
        console.warn(`[sweep] could not clear the abandoned upload of ${seen.id}:`, err);
      }
    }
    return removed;
  }

  async function sweepOne(id: string, now: number, hours: number): Promise<string[]> {
    const cutoff = now - hours * 3_600_000;
    // Again: the list can be minutes old by the time this meeting's turn comes.
    const meta = await store.readMeta(id);
    if (meta.source !== 'upload' || store.deletedOrDeleting(id) || deps.leaseHeld(meta)) return [];
    if (!(await writtenBefore(store.metaPath(id), cutoff))) return [];

    if (meta.status === 'setup' || (meta.status === 'failed' && meta.failedStage === 'converting')) {
      if (!(await writtenBefore(store.uploadPath(id), cutoff))) return [];
      // startAgain removes the bucket's recording and the archive below
      // replaces its record: only if no other instance has moved on since.
      if (!(await archivedCopyAllows(id, meta, { required: false }))) return [];
      // upload.src goes with the rest of the old recording.
      await startAgain(id, abandonedUpload(hours));
      await deps.archive(id);
      if (!(await gone(store.uploadPath(id)))) {
        // Back at setup all the same; a later sweep tries the file again.
        console.warn(`[sweep] could not remove the abandoned upload of ${id}; it is still here`);
        return [];
      }
      console.log(`[sweep] removed the abandoned upload of ${id}`);
      return [`${id}/upload.src`];
    }

    if (meta.status === 'uploaded') {
      // The converted audio, waiting for a confirm that never came. Only
      // removed on the strength of the bucket's copy being the same audio,
      // and staying there: processing then fetches it from there.
      if (!gcs.enabled() || !(await writtenBefore(store.pcmPath(id), cutoff))) return [];
      if (!(await archivedCopyAllows(id, meta, { required: true }))) return [];
      // Asked once, for both checks below.
      let archived: gcs.AudioObject | null;
      try {
        archived = await gcs.audioObject(id);
      } catch (err) {
        console.warn(`[sweep] could not read the archived audio of ${id}; keeping it here:`, err);
        return [];
      }
      if (!archived) return [];
      // The lifecycle rule removes the bucket's copy RETAIN_AUDIO_DAYS after
      // it was written. If that comes before the next sweep could look again,
      // this one is about to be the only copy. Checked first: it costs
      // nothing, where the comparison reads the whole file.
      if (!(gcs.audioExpiresAt(archived) > now + hours * 3_600_000)) {
        console.log(`[sweep] keeping the local audio of ${id}: the bucket's copy may expire before long`);
        return [];
      }
      const bytes = await store.pcmSize(id);
      const same = await gcs
        .audioMatchesFile(id, store.pcmPath(id), bytes, { strict: true, object: archived })
        .catch((err) => {
          console.warn(`[sweep] could not compare the archived audio of ${id}; keeping it here:`, err);
          return false;
        });
      if (!same) return [];
      await store.deletePcm(id);
      if (!(await gone(store.pcmPath(id)))) {
        console.warn(`[sweep] could not remove the local audio of ${id}; it is still here`);
        return [];
      }
      console.log(`[sweep] removed the local audio of ${id}, unconfirmed for over ${hours} hours; the bucket has it`);
      return [`${id}/audio.pcm`];
    }
    return [];
  }

  /**
   * Whether the bucket's record of the meeting lets the sweep act on this
   * instance's copy, which is never fetched again once on disk: another
   * instance may have taken the meeting on since, and the leases this copy
   * holds say nothing of that. Without a bucket there is no other copy.
   *
   * The archived record must be absent (unless `required`), or agree with this
   * copy -- the same status, stage, run and consent -- with no lease held
   * elsewhere, and not written after this copy. This instance's own archive
   * of it lands a little after the local write; ARCHIVE_LAG_MS allows for
   * that. Throws if the bucket cannot say; the sweep then leaves the meeting.
   */
  async function archivedCopyAllows(
    id: string,
    mine: MeetingMeta,
    { required }: { required: boolean },
  ): Promise<boolean> {
    if (!gcs.enabled()) return true;
    const stored = await gcs.readVersioned(`meetings/${id}/meta.json`);
    if (!stored) return !required;
    const theirs = JSON.parse(stored.text) as MeetingMeta;
    const agrees =
      theirs.status === mine.status &&
      theirs.failedStage === mine.failedStage &&
      theirs.runId === mine.runId &&
      Boolean(theirs.consentedAt) === Boolean(mine.consentedAt);
    if (!agrees || deps.leaseHeld(theirs)) return false;
    // An object without an update time is taken as newer: nothing says not.
    const archivedAt = Date.parse(stored.updated ?? '');
    const writtenHere = (await fsp.stat(store.metaPath(id))).mtimeMs;
    return archivedAt <= writtenHere + ARCHIVE_LAG_MS;
  }

  latestSweep = sweep;
  return { convert: convertToUploaded, sourceExists, startAgain, sweep };
}

/** Statuses that only come after someone confirmed the recording. */
const PAST_UPLOADED: ReadonlySet<MeetingMeta['status']> = new Set([
  'replaying',
  'transcribing',
  'identifying',
  'awaiting_speakers',
  'drafting',
  'complete',
]);

/**
 * Refuse when the bucket's copy of the meeting has moved past `uploaded` --
 * processed, or being processed, by another instance -- and bring this copy
 * up to it, since a copy already on disk is never fetched again.
 */
async function notProcessedElsewhere(id: string): Promise<void> {
  if (!gcs.enabled()) return;
  let theirs: MeetingMeta | null;
  try {
    const stored = await gcs.readVersioned(`meetings/${id}/meta.json`);
    theirs = stored ? (JSON.parse(stored.text) as MeetingMeta) : null;
  } catch (err) {
    console.warn(`[upload] could not read the archived record of ${id}:`, err);
    throw new HttpError(503, 'Could not check whether this recording is already being processed. Try again in a moment.');
  }
  if (!theirs) return;
  const moved =
    PAST_UPLOADED.has(theirs.status) ||
    (theirs.status === 'failed' && theirs.failedStage !== 'converting') ||
    Boolean(theirs.consentedAt);
  if (!moved) return;
  await store.replaceMeta({ ...theirs, id });
  throw new HttpError(409, 'This recording has already been confirmed and processed elsewhere. Reload the meeting.');
}

/** Longest a confirm waits for a finishing conversion to let go of the meeting. */
const CONVERSION_SETTLE_MS = 15_000;

const LENGTH_CHANGED =
  'The recording is not the length it was priced on. Check the new price, then confirm again.';

/**
 * Whether the audio to be processed -- here, or in the bucket when this
 * instance has none -- is the length the offer priced, to the sample.
 */
async function audioMatchesOffer(
  id: string,
  meta: MeetingMeta,
): Promise<true | { actualSeconds: number }> {
  const local = await store.pcmSize(id);
  let actualSeconds: number;
  if (local > 0) actualSeconds = pcmDurationSeconds(local);
  else {
    try {
      actualSeconds = await gcs.audioSeconds(id);
    } catch (err) {
      // The bucket did not answer: not the recording's fault, and not a 500.
      console.warn(`[upload] could not read the length of the archived audio of ${id}:`, err);
      throw new HttpError(503, 'The saved recording could not be read just now. Try again in a moment.');
    }
  }
  const priced = meta.upload?.durationSeconds ?? 0;
  // A sample either way for rounding.
  return Math.abs(actualSeconds - priced) * bytesPerSecond <= 2 ? true : { actualSeconds };
}

/**
 * Whether the bucket holds this meeting's audio. A check that fails is not a
 * no: that would send the meeting back to setup and delete a recording that
 * is there.
 */
async function archivedAudio(id: string): Promise<boolean> {
  if (!gcs.enabled()) return false;
  try {
    return await gcs.audioExists(id);
  } catch (err) {
    console.warn(`[upload] could not check the archived audio of ${id}:`, err);
    throw new HttpError(503, 'The saved recording could not be checked just now. Try again in a moment.');
  }
}

/**
 * What a failed conversion says on the meeting: the reason when it is the
 * file's, the not-installed message, or a plain sentence -- never ffmpeg's own
 * output, which names paths.
 */
function forThePerson(err: unknown): Error {
  if (err instanceof convert.UnsupportedRecording || err instanceof convert.FfmpegMissing) return err;
  // Refused because the meeting was being deleted: recordFailure says so, or
  // says nothing if the delete went through.
  if (err instanceof store.MeetingDeleted) return err;
  if (err instanceof convert.RecordingTooLong) return new Error(convert.tooLongMessage());
  // Written for the person already: no free space.
  if (err instanceof HttpError) return new Error(err.message);
  return new Error('The recording could not be converted. Try again, or upload it in another format.');
}

/** Map what ffprobe throws onto answers for the person who uploaded the file. */
async function checked<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof convert.FfmpegMissing) throw new HttpError(503, convert.FFMPEG_MISSING);
    if (err instanceof convert.UnsupportedRecording) throw new HttpError(422, err.message);
    // Anything else names paths or programs: logged here, not sent.
    console.error('[upload] could not check a file:', err);
    throw new HttpError(500, 'The file could not be checked just now. Try again.');
  }
}

/**
 * Feed audio.pcm through the live steps a second at a time, as the web app
 * sends it, so the chunks are the sizes a live meeting's are. Each chunk waits
 * for the one before to be transcribed: a recording read faster than the model
 * answers would only queue calls. No roll call: introductions in a recording
 * made elsewhere were not marked by anyone.
 */
async function replayLive(id: string): Promise<'done' | 'deleted'> {
  const meta = await store.readMeta(id);
  const totalBytes = await store.pcmSize(id);
  const duration = pcmDurationSeconds(totalBytes);
  const upload: UploadInfo = meta.upload ?? { fileName: '', totalBytes: 0, receivedBytes: 0 };

  let limit: SpendScope | undefined;
  const live = createLiveSession({
    meetingId: id,
    send: () => {},
    rollCall: false,
    // The replay waits for each chunk, so it can afford every retry; the
    // ceiling it was priced at counts them (liveReplayCeiling).
    liveAttempts: REPLAY_LIVE_ATTEMPTS,
    onLimit: (err) => {
      if (limit !== undefined) return;
      limit = err.scope;
      // At once, so the screen can say so while the rest of the replay is
      // skipped, not only when the transcript starts.
      void store
        .patchMeta(id, { liveLimit: err.scope })
        .catch((e) => console.warn(`[upload] could not record the live limit for ${id}:`, e));
    },
  });

  let replayed = 0;
  let written = -1;
  let lastWrite = 0;
  const writeProgress = async () => {
    if (replayed === written && Date.now() - lastWrite < PROGRESS_EVERY_MS) return;
    written = replayed;
    lastWrite = Date.now();
    await store
      .patchMeta(id, {
        upload: { ...upload, replayedSeconds: replayed },
        progress: `Reading through the recording: ${minutes(replayed)} of ${ofMinutes(duration)} min`,
      })
      .catch((err) => console.warn(`[upload] progress for ${id} not saved:`, err));
  };

  await store.patchMeta(id, {
    status: 'replaying',
    upload: { ...upload, replayedSeconds: 0 },
    progress: `Reading through the recording: 0 of ${ofMinutes(duration)} min`,
  });
  written = 0;
  lastWrite = Date.now();
  // A single model call can take longer than the interval, retries included.
  const timer = setInterval(() => void writeProgress(), PROGRESS_EVERY_MS);
  timer.unref();

  /** Set when the meeting is deleted meanwhile: nothing more is paid for. */
  let deleted = false;
  const handle = await fsp.open(store.pcmPath(id), 'r');
  try {
    let offset = 0;
    while (offset < totalBytes && limit === undefined && !deleted) {
      // A frame at a time from a buffer of thirty, so a long recording is never
      // held in memory.
      const block = Buffer.alloc(Math.min(FRAME_BYTES * 30, totalBytes - offset));
      const { bytesRead } = await handle.read(block, 0, block.length, offset);
      if (bytesRead === 0) break;
      for (let at = 0; at < bytesRead && limit === undefined && !deleted; at += FRAME_BYTES) {
        const frame = block.subarray(at, Math.min(at + FRAME_BYTES, bytesRead));
        offset += frame.length;
        const before = live.chunkIndex;
        live.hold(frame);
        const seconds = pcmDurationSeconds(offset);
        live.reached(seconds, { final: offset >= totalBytes });
        if (live.chunkIndex === before) continue;
        await live.idle();
        // Before the next chunk is queued, the only point a paid call starts.
        if (!(await store.meetingExists(id))) {
          deleted = true;
          break;
        }
        replayed = seconds;
        await writeProgress();
      }
    }
    if (limit === undefined && !deleted) {
      // The last stretch, as a meeting's websocket does when it closes.
      await live.flushDigest(duration);
      replayed = duration;
    } else {
      // Stopped early: nothing more of the live steps is wanted, and the call
      // out is not to be retried.
      live.close();
    }
    // Nothing of the live steps may still be writing once transcription starts.
    await live.idle();
  } finally {
    clearInterval(timer);
    await handle.close();
  }
  if (deleted) return 'deleted';

  // A limit is not a failure: the transcript and minutes have their own share.
  await store.patchMeta(id, {
    upload: { ...upload, replayedSeconds: replayed },
    ...(limit !== undefined ? { liveLimit: limit } : {}),
  });
  return 'done';
}
