import express, { type Express } from 'express';
import fsp from 'node:fs/promises';
import { bytesPerSecond, config } from './config.js';
import * as convert from './convert.js';
import { liveReplayCeiling, priceRun } from './estimate.js';
import { HttpError, requireStatus, TooManyRuns, wrap } from './http-errors.js';
import { createLiveSession } from './live-session.js';
import { ledger } from './spend.js';
import * as store from './store.js';
import { pcmDurationSeconds } from './wav.js';
import type { FailedStage, MeetingMeta, SpendBlock, SpendScope, UploadInfo } from './types.js';

/**
 * Using a recording made elsewhere instead of the microphone.
 *
 * The file arrives in pieces, is checked with ffprobe, priced, and waits for
 * the person to confirm. Then one run converts it with ffmpeg into the same
 * audio.pcm the microphone writes, reads it through the live steps so the live
 * text and summaries exist as for a recorded meeting, and hands over to the
 * transcription a meeting gets after Stop.
 */

/** What these routes need from the pipeline in index.ts. */
export interface UploadDeps {
  startRun: (
    id: string,
    prepare: () => Promise<(() => Promise<void>) | undefined>,
  ) => Promise<void>;
  /** Fields every run a person starts sets. */
  userRun: () => Partial<MeetingMeta>;
  archive: (id: string) => Promise<void>;
  runTranscription: (id: string) => Promise<void>;
  recordFailure: (id: string, stage: FailedStage, err: unknown) => Promise<void>;
}

export interface Uploads {
  /**
   * Convert the uploaded file, then -- with `replay` -- read it through the
   * live steps, then transcribe. Never throws: a failure is recorded on the
   * meeting.
   */
  run: (id: string, opts: { replay: boolean }) => Promise<void>;
  /** Whether the uploaded file is still on this instance's disk. */
  sourceExists: (id: string) => Promise<boolean>;
}

/** Why a conversion cannot be tried again, for Try again and for a resume. */
export const UPLOAD_GONE =
  'The uploaded file is no longer on the server, so it cannot be converted. Upload the recording again.';

const NO_CONSENT = 'Confirm that everyone recorded agreed to it.';

const BLOCKED: Record<SpendBlock, string> = {
  month: 'The AI spending limit for this month leaves no room to process this recording.',
  day:
    'The AI spending limit for today (UTC) leaves no room to process this recording. ' +
    'It resets at 00:00 UTC.',
  meeting: 'The AI spending limit for a meeting leaves no room to process this recording.',
};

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

/** The most processing the uploaded recording can cost, and whether a limit stops it now. */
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

const minutes = (seconds: number) => Math.floor(seconds / 60);
const ofMinutes = (seconds: number) => Math.max(1, Math.ceil(seconds / 60));

export function registerUploadRoutes(app: Express, deps: UploadDeps): Uploads {
  const sourceExists = async (id: string) => (await store.uploadSize(id)) > 0;

  /**
   * One piece of the file. The first fixes its size and name; each after must
   * start where the last ended, which is also how a client resumes: a 409 says
   * where that is.
   */
  app.put(
    '/api/meetings/:id/upload',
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
        if (offset + body.length > total) {
          throw new HttpError(413, 'This piece goes past the end of the file.');
        }
        await store.writeUploadPiece(id, offset, body);
        const updated: UploadInfo = { ...upload, receivedBytes: offset + body.length };
        await store.patchMeta(id, { upload: updated });
        res.json({ receivedBytes: updated.receivedBytes, totalBytes: updated.totalBytes });
      });
    }),
  );

  /** All of it is here: check it is a recording, and price it. */
  app.post(
    '/api/meetings/:id/upload/finish',
    wrap(async (req, res) => {
      const id = req.params.id!;
      await oneAtATime(id, async () => {
        const meta = await store.readMeta(id);
        requireUploadSetup(meta, 'finish the upload of');
        const upload = meta.upload;
        const onDisk = await store.uploadSize(id);
        if (!upload || upload.totalBytes <= 0 || upload.receivedBytes !== upload.totalBytes || onDisk !== upload.totalBytes) {
          const have = Math.min(upload?.receivedBytes ?? 0, onDisk);
          throw new HttpError(409, 'The whole file has not arrived yet.', { receivedBytes: have });
        }

        const found = await checked(() => convert.probe(store.uploadPath(id)));
        const next: MeetingMeta = {
          ...meta,
          status: 'uploaded',
          upload: { ...upload, durationSeconds: found.durationSeconds },
        };
        // Priced before the status changes, so a failure here leaves the
        // meeting where finish can simply be asked again.
        const offer = await priceUpload(next);
        const updated = await store.patchMeta(id, {
          status: 'uploaded',
          upload: next.upload,
          progress: undefined,
          error: undefined,
        });
        res.json({ meta: updated, ...offer });
      });
    }),
  );

  /** The confirm screen again, after a page reload. */
  app.get(
    '/api/meetings/:id/upload/offer',
    wrap(async (req, res) => {
      const meta = await store.readMeta(req.params.id!);
      requireStatus(meta, 'price the recording of', ['uploaded']);
      res.json({ meta, ...(await priceUpload(meta)) });
    }),
  );

  /** Confirmed, with the room's consent: convert, read through, transcribe. */
  app.post(
    '/api/meetings/:id/upload/process',
    wrap(async (req, res) => {
      if (req.body?.consent !== true) throw new HttpError(400, NO_CONSENT);
      const id = req.params.id!;
      try {
        await deps.startRun(id, async () => {
          const meta = await store.readMeta(id);
          requireStatus(meta, 'process the recording of', ['uploaded']);
          // Cloud Run may have replaced this instance since the file arrived,
          // and its disk with it. Back to setup, where the same file can be
          // chosen again, rather than a run that fails at once.
          if (!(await sourceExists(id))) {
            await store.patchMeta(id, {
              status: 'setup',
              upload: meta.upload && { ...meta.upload, receivedBytes: 0, durationSeconds: undefined },
            });
            throw new HttpError(
              409,
              'The uploaded file is no longer on the server (it may have restarted). Choose the file again.',
              { receivedBytes: 0 },
            );
          }
          const { blockedBy } = await priceUpload(meta);
          if (blockedBy) throw new HttpError(409, BLOCKED[blockedBy]);
          // Nothing else writes this meeting's audio now: a websocket opened
          // on it by mistake must not append to the converted file.
          await store.closePcm(id);
          const updated = await store.patchMeta(id, {
            ...deps.userRun(),
            status: 'converting',
            progress: 'Converting the recording',
            liveLimit: undefined,
          });
          // Archived before the long job, as Stop does: an instance lost from
          // here on leaves a status the next one resumes from.
          await deps.archive(id);
          res.json(updated);
          return () => run(id, { replay: true });
        });
      } catch (err) {
        // The cap on runs at once, which for this request is a 429: nothing is
        // wrong with the meeting, try again shortly.
        if (err instanceof TooManyRuns) throw new HttpError(429, err.message);
        throw err;
      }
    }),
  );

  async function run(id: string, { replay }: { replay: boolean }): Promise<void> {
    try {
      await convertUpload(id);
    } catch (err) {
      await deps.recordFailure(
        id,
        'converting',
        err instanceof convert.UnsupportedRecording || err instanceof convert.FfmpegMissing
          ? err
          : new Error(
              err instanceof Error && err.message === UPLOAD_GONE
                ? UPLOAD_GONE
                : 'The recording could not be converted. Try again, or upload it in another format.',
            ),
      );
      if (!(err instanceof convert.UnsupportedRecording)) {
        console.error(`[upload] converting ${id} failed:`, err);
      }
      return;
    }

    if (replay) {
      try {
        await replayLive(id);
      } catch (err) {
        // Live text is a convenience; the transcript is made from the file.
        console.error(`[upload] reading ${id} through the live steps failed; transcribing anyway:`, err);
      }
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

  return { run, sourceExists };
}

/** Map what ffprobe and ffmpeg throw onto answers for the person who uploaded the file. */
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
 * ffmpeg into audio.pcm, then the uploaded file is deleted: from here on the
 * meeting's recording is that file, kept and deleted as a recorded one is.
 */
async function convertUpload(id: string): Promise<void> {
  await store.setStatus(id, 'converting', 'Converting the recording');
  await store.closePcm(id);
  if ((await store.uploadSize(id)) === 0) throw new Error(UPLOAD_GONE);

  const src = store.uploadPath(id);
  const found = await convert.probe(src);
  const total = found.durationSeconds;
  let lastWrite = 0;
  await convert.toPcm(src, found, store.pcmPath(id), (seconds) => {
    if (Date.now() - lastWrite < 2_000) return;
    lastWrite = Date.now();
    void store
      .patchMeta(id, {
        progress: `Converting the recording: ${minutes(seconds)} of ${ofMinutes(total)} min`,
      })
      .catch(() => {});
  });
  await store.deleteUpload(id);

  const seconds = await store.recordedSeconds(id);
  const meta = await store.readMeta(id);
  await store.patchMeta(id, {
    durationSeconds: seconds,
    upload: meta.upload && { ...meta.upload, durationSeconds: seconds, replayedSeconds: 0 },
  });
}

/**
 * Feed audio.pcm through the live steps a second at a time, as the web app
 * sends it, so the chunks are the sizes a live meeting's are. Each chunk waits
 * for the one before to be transcribed: a recording read faster than the model
 * answers would only queue calls. No roll call: introductions in a recording
 * made elsewhere were not marked by anyone.
 */
async function replayLive(id: string): Promise<void> {
  const meta = await store.readMeta(id);
  const totalBytes = await store.pcmSize(id);
  const duration = pcmDurationSeconds(totalBytes);
  const upload: UploadInfo = meta.upload ?? { fileName: '', totalBytes: 0, receivedBytes: 0 };

  let limit: SpendScope | undefined;
  const live = createLiveSession({
    meetingId: id,
    send: () => {},
    rollCall: false,
    onLimit: (err) => {
      limit ??= err.scope;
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

  const handle = await fsp.open(store.pcmPath(id), 'r');
  try {
    let offset = 0;
    while (offset < totalBytes && limit === undefined) {
      // A frame at a time from a buffer of thirty, so a long recording is never
      // held in memory.
      const block = Buffer.alloc(Math.min(FRAME_BYTES * 30, totalBytes - offset));
      const { bytesRead } = await handle.read(block, 0, block.length, offset);
      if (bytesRead === 0) break;
      for (let at = 0; at < bytesRead && limit === undefined; at += FRAME_BYTES) {
        const frame = block.subarray(at, Math.min(at + FRAME_BYTES, bytesRead));
        offset += frame.length;
        const before = live.chunkIndex;
        live.hold(frame);
        const seconds = pcmDurationSeconds(offset);
        live.reached(seconds, { final: offset >= totalBytes });
        if (live.chunkIndex === before) continue;
        await live.idle();
        replayed = seconds;
        await writeProgress();
      }
    }
    if (limit === undefined) {
      // The last stretch, as a meeting's websocket does when it closes.
      await live.flushDigest(duration);
      replayed = duration;
    }
    // Nothing of the live steps may still be writing once transcription starts.
    await live.idle();
  } finally {
    clearInterval(timer);
    await handle.close();
  }

  // A limit is not a failure: the transcript and minutes have their own share.
  await store.patchMeta(id, {
    upload: { ...upload, replayedSeconds: replayed },
    ...(limit !== undefined ? { liveLimit: limit } : {}),
  });
}
