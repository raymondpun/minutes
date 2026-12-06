import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';
import { pcmDurationSeconds } from './wav.js';
import type {
  DigestBlock,
  FailedReason,
  FailedStage,
  MeetingMeta,
  MeetingStatus,
  Minutes,
  SpeakerIdentification,
  TranscriptSegment,
} from './types.js';

/**
 * Everything for one meeting lives in one directory. No database -- a meeting is
 * a folder you can zip, inspect, or delete, which is the right shape for
 * recordings of real people.
 */
export class BadMeetingId extends Error {
  readonly status = 400;
  constructor(id: string) {
    super(`Not a valid meeting id: ${id}`);
  }
}

/**
 * The shape createMeeting gives an id: the UTC date and eight characters. Only
 * these are meetings; 'preflight' and the like can never be.
 */
const MEETING_ID = /^\d{4}-\d{2}-\d{2}-[a-z0-9]{8}$/;

export const isMeetingId = (id: string): boolean => MEETING_ID.test(id);

/**
 * Meetings deleted, or being deleted, while this process has been running.
 * Work already in flight when a meeting is deleted -- a model call, an
 * archive, an upload to the bucket -- finishes later, and each writer checks
 * here so that it cannot put the meeting back. Not saved: after a restart the
 * local folder is gone, and with a bucket the boot restore fills this in again
 * from the tombstones (gcs.ts).
 *
 * Two states, because a delete can still fail until the bucket has its
 * tombstone:
 *  - `deleting`: the tombstone is being written. New work for the meeting --
 *    a bucket write, a paid call, a restore -- is refused, but nothing already
 *    written is removed: the delete may yet fail, and the meeting be kept.
 *  - `deleted`: the tombstone is confirmed. A write that lands from now on is
 *    removed again.
 */
const deletions = new Map<string, 'deleting' | 'deleted'>();

/** Meetings for which work was refused while `deleting`; see unmarkDeleting. */
const refusedWhileDeleting = new Set<string>();

/**
 * For each meeting in `deleting`, what settles the moment it leaves that
 * state, either way. Kept with the state itself, so that whatever moves a
 * meeting on from `deleting` also lets go of everyone waiting on it.
 */
const leavingDeleting = new Map<string, { settled: Promise<void>; settle: () => void }>();

function stopWaiting(id: string): void {
  leavingDeleting.get(id)?.settle();
  leavingDeleting.delete(id);
}

export class MeetingDeleted extends Error {
  constructor(id: string) {
    super(`Meeting ${id} has been deleted`);
    this.name = 'MeetingDeleted';
  }
}

/** A delete has started: refuse new work until it is confirmed or given up. */
export function markDeleting(id: string): void {
  if (deletions.get(id) === 'deleted') return;
  deletions.set(id, 'deleting');
  refusedWhileDeleting.delete(id);
  if (!leavingDeleting.has(id)) {
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => (settle = resolve));
    leavingDeleting.set(id, { settled, settle });
  }
}

/** The delete is confirmed: the meeting never comes back. */
export function markDeleted(id: string): void {
  deletions.set(id, 'deleted');
  refusedWhileDeleting.delete(id);
  stopWaiting(id);
}

/**
 * Only for a delete that could not be completed: the meeting is kept. Never
 * undoes a confirmed delete. Returns whether any work was refused while the
 * delete was being tried, which the caller then has to make up for.
 */
export function unmarkDeleting(id: string): boolean {
  if (deletions.get(id) === 'deleting') {
    deletions.delete(id);
    stopWaiting(id);
  }
  return refusedWhileDeleting.delete(id);
}

/**
 * Wait until the meeting is no longer `deleting`: its delete confirmed or
 * given up. Only that decision, not the clearing away after it, so a caller
 * holding the meeting's claim or a run slot is not kept waiting on the
 * bucket. Never rejects. Waits again if another delete has started meanwhile.
 */
export async function deletingDecided(id: string): Promise<void> {
  while (deletions.get(id) === 'deleting') {
    // Always there while `deleting`: markDeleting adds it, and only
    // markDeleted and unmarkDeleting, which end that state, take it away.
    await leavingDeleting.get(id)?.settled;
  }
}

/** Confirmed deleted: its tombstone is in the bucket, or there is no bucket. */
export const isDeleted = (id: string): boolean => deletions.get(id) === 'deleted';

/** A delete is being tried and may still fail. */
export const isDeleting = (id: string): boolean => deletions.get(id) === 'deleting';

/** Deleted, or being deleted. Only a question: nothing is noted. */
export const deletedOrDeleting = (id: string): boolean => deletions.has(id);

/**
 * Whether new work for the meeting is refused: deleted, or being deleted. A
 * refusal while `deleting` is noted, so that a delete which fails can make up
 * for the work it held back.
 */
export function refusesWork(id: string): boolean {
  const state = deletions.get(id);
  if (state === 'deleting') refusedWhileDeleting.add(id);
  return state !== undefined;
}

/** Throw MeetingDeleted for a meeting deleted, or being deleted, in this process. */
export function refuseDeleted(id: string): void {
  if (refusesWork(id)) throw new MeetingDeleted(id);
}

function dir(id: string): string {
  // Ids are server-generated hex, but never build a path from client input
  // without checking it.
  if (!/^[a-z0-9-]{6,64}$/.test(id)) throw new BadMeetingId(id);
  return path.join(config.dataDir, 'meetings', id);
}

const paths = {
  meta: (id: string) => path.join(dir(id), 'meta.json'),
  pcm: (id: string) => path.join(dir(id), 'audio.pcm'),
  wav: (id: string) => path.join(dir(id), 'audio.wav'),
  live: (id: string) => path.join(dir(id), 'live.jsonl'),
  digest: (id: string) => path.join(dir(id), 'digest.jsonl'),
  transcript: (id: string) => path.join(dir(id), 'transcript.json'),
  speakers: (id: string) => path.join(dir(id), 'speakers.json'),
  minutesJson: (id: string) => path.join(dir(id), 'minutes.json'),
  minutesMd: (id: string) => path.join(dir(id), 'minutes.md'),
  usage: (id: string) => path.join(dir(id), 'usage.jsonl'),
  /**
   * An uploaded recording as it arrived, until it is converted. Always this
   * name: the one the browser reported is for display only.
   */
  upload: (id: string) => path.join(dir(id), 'upload.src'),
};

export async function createMeeting(
  input: Omit<MeetingMeta, 'id' | 'status' | 'createdAt'>,
): Promise<MeetingMeta> {
  const newId = () => `${new Date().toISOString().slice(0, 10)}-${crypto.randomBytes(4).toString('hex')}`;
  let id = newId();
  // A deleted id refuses every write: a new meeting given one would be
  // unusable, and its archive removed as soon as it landed.
  while (deletedOrDeleting(id)) id = newId();
  const meta: MeetingMeta = {
    ...input,
    pauses: input.pauses ?? [],
    id,
    status: 'setup',
    createdAt: new Date().toISOString(),
  };
  await fsp.mkdir(dir(id), { recursive: true });
  await writeMeta(meta);
  return meta;
}

export async function readMeta(id: string): Promise<MeetingMeta> {
  const raw = await fsp.readFile(paths.meta(id), 'utf8');
  return JSON.parse(raw) as MeetingMeta;
}

/**
 * Write via a temporary file and rename.
 *
 * writeFile truncates and then writes, and on a single event loop a concurrent
 * reader lands in that window routinely -- the client polls every three seconds
 * while the pipeline writes progress several times a minute. A torn read gives
 * readMeta a SyntaxError (a 500 on a healthy meeting) or makes listMeetings
 * drop the meeting from the history entirely. rename is atomic within a
 * filesystem, so a reader sees either the old file or the new one.
 */
async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(value, null, 2));
  await fsp.rename(tmp, file);
}

export async function writeMeta(meta: MeetingMeta): Promise<void> {
  await writeJsonAtomic(paths.meta(meta.id), meta);
}

/**
 * Serialise read-modify-write per meeting.
 *
 * patchMeta is called concurrently from HTTP handlers, the websocket's
 * roll-call check, and a fire-and-forget progress writer. Interleaved, the
 * later write is built from a stale read and silently discards the earlier
 * one -- which is how a pause mark disappears and the timeline splices two
 * conversations together with no marker.
 */
const metaQueues = new Map<string, Promise<unknown>>();

function withMetaLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const previous = metaQueues.get(id) ?? Promise.resolve();
  const next = previous.then(fn, fn);
  metaQueues.set(
    id,
    next.catch(() => {}),
  );
  return next;
}

/** Replace the record outright, in the same queue as patches. */
export function replaceMeta(meta: MeetingMeta): Promise<void> {
  return withMetaLock(meta.id, () => writeMeta(meta));
}

export function patchMeta(id: string, patch: Partial<MeetingMeta>): Promise<MeetingMeta> {
  return withMetaLock(id, async () => {
    const meta = { ...(await readMeta(id)), ...patch };
    await writeMeta(meta);
    return meta;
  });
}

/**
 * Read, decide and write in one turn of the meeting's queue, for a change that
 * depends on the record as it is now: a pause that must not be added twice, or
 * a roll call that must not end a meeting someone paused meanwhile. `change`
 * returns the patch, or null to leave the record alone; what it throws is
 * thrown here, with nothing written.
 */
export function updateMeta(
  id: string,
  change: (meta: MeetingMeta) => Partial<MeetingMeta> | null | Promise<Partial<MeetingMeta> | null>,
): Promise<MeetingMeta> {
  return withMetaLock(id, async () => {
    const current = await readMeta(id);
    const patch = await change(current);
    if (patch === null) return current;
    const meta = { ...current, ...patch };
    await writeMeta(meta);
    return meta;
  });
}

export async function setStatus(
  id: string,
  status: MeetingStatus,
  progress?: string,
): Promise<void> {
  await patchMeta(id, { status, progress, error: undefined });
}

/**
 * Record a failure in one write, so a progress update queued behind it cannot
 * land between the status and the reason.
 *
 * `status` is 'complete' for a redraft that failed with the earlier minutes
 * still in place: those minutes are still good, and the error says why they
 * were not replaced.
 */
export async function fail(
  id: string,
  error: unknown,
  failedStage?: FailedStage,
  status: 'failed' | 'complete' = 'failed',
  failedReason: FailedReason = 'error',
): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  await patchMeta(id, { status, error: message, progress: undefined, failedStage, failedReason });
}

export async function listMeetings(): Promise<MeetingMeta[]> {
  const root = path.join(config.dataDir, 'meetings');
  let entries: string[];
  try {
    entries = await fsp.readdir(root);
  } catch {
    return [];
  }
  const metas = await Promise.all(
    entries.map(async (id) => {
      try {
        return await readMeta(id);
      } catch {
        return null;
      }
    }),
  );
  return metas
    .filter((m): m is MeetingMeta => m !== null)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/* ---------------------------------------------------------------- audio --- */

const appendStreams = new Map<string, fs.WriteStream>();

/**
 * Meetings whose recording is finished. Without this, a frame still in flight
 * when the meeting stops silently reopens the stream -- recreating audio.pcm
 * after the app has told the user the recording was deleted, and leaking a
 * file handle nothing will ever close.
 */
const closedRecordings = new Set<string>();

export class RecordingClosed extends Error {
  constructor(id: string) {
    super(`Recording for ${id} has already finished`);
  }
}

/**
 * Append a chunk of raw PCM. The write stream is held open for the length of
 * the meeting, so a 90 minute recording is one sequential write, not 5400
 * opens.
 */
export function appendPcm(id: string, chunk: Buffer): Promise<void> {
  if (closedRecordings.has(id)) return Promise.reject(new RecordingClosed(id));
  // reopenRecording clears the closed mark; a deleted meeting stays deleted,
  // and the mkdir below would otherwise bring its folder back. While the
  // delete is still being tried the folder is there, and the audio is kept
  // in case the delete fails.
  if (isDeleted(id)) return Promise.reject(new MeetingDeleted(id));

  let stream = appendStreams.get(id);
  if (!stream) {
    fs.mkdirSync(dir(id), { recursive: true });
    stream = fs.createWriteStream(paths.pcm(id), { flags: 'a' });

    // Without this listener an fs error -- ENOSPC is entirely plausible at
    // 115 MB an hour on a container disk -- is emitted as an unhandled 'error'
    // event, which Node throws as an uncaught exception. That kills the process
    // in the middle of the meeting and takes every unflushed byte with it.
    stream.on('error', (err) => {
      console.error(`[audio] write stream failed for ${id}:`, err);
      appendStreams.delete(id);
    });

    appendStreams.set(id, stream);
  }

  const active = stream;
  return new Promise((resolve, reject) => {
    if (active.destroyed || active.writableEnded) {
      appendStreams.delete(id);
      return reject(new Error('Audio write stream is no longer usable'));
    }
    active.write(chunk, (err) => (err ? reject(err) : resolve()));
  });
}

export async function closePcm(id: string): Promise<void> {
  closedRecordings.add(id);
  const stream = appendStreams.get(id);
  if (!stream) return;
  appendStreams.delete(id);
  if (stream.destroyed || stream.writableEnded) return;
  // end() will not call back on a destroyed stream, and a hung /stop would
  // strand the meeting mid-pipeline, so race it against a timeout.
  await Promise.race([
    new Promise<void>((resolve) => stream.end(resolve)),
    new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
  ]);
}

/** A new recording on the same id is a new recording. */
export function reopenRecording(id: string): void {
  closedRecordings.delete(id);
}

export async function pcmSize(id: string): Promise<number> {
  try {
    return (await fsp.stat(paths.pcm(id))).size;
  } catch {
    return 0;
  }
}

export async function recordedSeconds(id: string): Promise<number> {
  return pcmDurationSeconds(await pcmSize(id));
}

/** Read a byte range of the PCM without loading the whole meeting into memory. */
export async function readPcmRange(
  id: string,
  startByte: number,
  endByte: number,
): Promise<Buffer> {
  const handle = await fsp.open(paths.pcm(id), 'r');
  try {
    const length = Math.max(0, endByte - startByte);
    const buf = Buffer.alloc(length);
    // A single read can return fewer bytes than asked for, and at 10 MB a
    // segment that would silently hand a truncated clip to the model -- or,
    // on an odd byte count, half a sample. Loop until it is full or the file
    // ends.
    let filled = 0;
    while (filled < length) {
      const { bytesRead } = await handle.read(buf, filled, length - filled, startByte + filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    // Never end mid-sample.
    return buf.subarray(0, filled - (filled % 2));
  } finally {
    await handle.close();
  }
}

/* --------------------------------------------------------------- upload --- */

export const uploadPath = paths.upload;

export async function uploadSize(id: string): Promise<number> {
  try {
    return (await fsp.stat(paths.upload(id))).size;
  } catch {
    return 0;
  }
}

/**
 * Write one piece of an upload at its offset, and cut the file there.
 *
 * At the offset rather than appended: a piece whose write landed but whose
 * receivedBytes did not (a restart between the two) is simply sent and written
 * again, over the same bytes, and nothing beyond it survives.
 */
export async function writeUploadPiece(id: string, offset: number, data: Buffer): Promise<void> {
  const handle = await fsp.open(paths.upload(id), offset === 0 ? 'w' : 'r+');
  try {
    let done = 0;
    while (done < data.length) {
      const { bytesWritten } = await handle.write(data, done, data.length - done, offset + done);
      done += bytesWritten;
    }
    await handle.truncate(offset + data.length);
  } finally {
    await handle.close();
  }
}

/**
 * Remove audio.pcm.*.tmp files: a conversion writes into one and renames it,
 * so one still here was left by a process killed in the middle. Only called
 * under the meeting's claim, when no conversion of it is running.
 */
export async function removeStaleTemps(id: string): Promise<void> {
  let names: string[];
  try {
    names = await fsp.readdir(dir(id));
  } catch {
    return;
  }
  await Promise.all(
    names
      .filter((name) => /^audio\.pcm\..+\.tmp$/.test(name))
      .map((name) => fsp.rm(path.join(dir(id), name), { force: true })),
  );
}

export async function deleteUpload(id: string): Promise<void> {
  await fsp.rm(paths.upload(id), { force: true });
}

/**
 * Remove only the local recording, for when the bucket's copy has been
 * confirmed to be the same audio. The documents and the meeting stay.
 */
export async function deletePcm(id: string): Promise<void> {
  await closePcm(id);
  await fsp.rm(paths.pcm(id), { force: true });
}

export const metaPath = paths.meta;
export const pcmPath = paths.pcm;
export const wavPath = paths.wav;
export const meetingDir = dir;
export const meetingsRoot = () => path.join(config.dataDir, 'meetings');

/* ----------------------------------------------------------- transcripts --- */

export async function appendLive(
  id: string,
  line: { start: number; end: number; text: string },
): Promise<void> {
  await fsp.appendFile(paths.live(id), `${JSON.stringify(line)}\n`);
}

export async function readLive(
  id: string,
): Promise<Array<{ start: number; end: number; text: string }>> {
  try {
    const raw = await fsp.readFile(paths.live(id), 'utf8');
    return raw
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

export async function appendDigest(id: string, block: DigestBlock): Promise<void> {
  await fsp.appendFile(paths.digest(id), `${JSON.stringify(block)}\n`);
}

export async function readDigest(id: string): Promise<DigestBlock[]> {
  try {
    const raw = await fsp.readFile(paths.digest(id), 'utf8');
    return raw
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as DigestBlock);
  } catch {
    return [];
  }
}

export async function writeTranscript(
  id: string,
  segments: TranscriptSegment[],
): Promise<void> {
  await writeJsonAtomic(paths.transcript(id), segments);
}

export async function readTranscript(id: string): Promise<TranscriptSegment[]> {
  try {
    return JSON.parse(await fsp.readFile(paths.transcript(id), 'utf8'));
  } catch {
    return [];
  }
}

/**
 * The transcript, distinguishing "none saved" (null) from "saved but
 * unreadable" (throws). A stage deciding whether to pay for a new transcript
 * must not take the second for the first.
 */
export async function readSavedTranscript(id: string): Promise<TranscriptSegment[] | null> {
  let raw: string;
  try {
    raw = await fsp.readFile(paths.transcript(id), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  const segments = JSON.parse(raw) as unknown;
  if (!Array.isArray(segments)) throw new Error(`The saved transcript for ${id} is not a list`);
  return segments as TranscriptSegment[];
}

/* ----------------------------------------------------- transcript pieces --- */

/**
 * The finished pieces of a transcript made in several requests, one file each,
 * so that a run resumed or tried again does not pay for them twice. Only there
 * while a transcript is being made: discarded once it is saved, and when the
 * meeting is re-processed from scratch.
 */
export const transcriptPiecesDir = (id: string) => path.join(dir(id), 'transcript-pieces');

/** A piece's file name without its extension: its number, zero-padded. */
const PIECE_KEY = /^\d{2,4}$/;

function piecePath(id: string, key: string): string {
  if (!PIECE_KEY.test(key)) throw new Error(`Not a transcript piece: ${key}`);
  return path.join(transcriptPiecesDir(id), `${key}.json`);
}

export async function writeTranscriptPiece(id: string, key: string, text: string): Promise<void> {
  const file = piecePath(id, key);
  // A local write: refused once the delete is confirmed, not while it may
  // still fail and the meeting be kept.
  if (isDeleted(id)) throw new MeetingDeleted(id);
  // Not recursive: the pieces folder is made inside the meeting's folder, never
  // the meeting's folder itself. A piece that finishes after the meeting was
  // deleted then fails here instead of bringing the folder back.
  await fsp.mkdir(path.dirname(file)).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'EEXIST') throw err;
  });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(tmp, text);
  await fsp.rename(tmp, file);
}

/**
 * A saved piece, or null if there is none or it cannot be read. Unreadable is
 * treated as missing here, unlike the transcript: the cost is one piece made
 * again, never the meeting.
 */
export async function readTranscriptPiece(id: string, key: string): Promise<unknown> {
  try {
    return JSON.parse(await fsp.readFile(piecePath(id, key), 'utf8')) as unknown;
  } catch {
    return null;
  }
}

export async function discardTranscriptPieces(id: string): Promise<void> {
  await fsp.rm(transcriptPiecesDir(id), { recursive: true, force: true });
}

/**
 * One line per model call. The meeting folder must already exist: a call that
 * finishes after the meeting was deleted must not bring the folder back.
 */
export async function appendUsage(id: string, line: Record<string, unknown>): Promise<void> {
  await fsp.appendFile(paths.usage(id), `${JSON.stringify(line)}\n`);
}

export async function readUsage(id: string): Promise<Array<Record<string, unknown>>> {
  try {
    const raw = await fsp.readFile(paths.usage(id), 'utf8');
    return raw
      .split('\n')
      .filter(Boolean)
      .flatMap((l) => {
        try {
          return [JSON.parse(l) as Record<string, unknown>];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

export async function writeSpeakers(
  id: string,
  speakers: SpeakerIdentification[],
): Promise<void> {
  await writeJsonAtomic(paths.speakers(id), speakers);
}

/** The speaker list: null if none saved, throws if saved but unreadable. */
export async function readSavedSpeakers(id: string): Promise<SpeakerIdentification[] | null> {
  let raw: string;
  try {
    raw = await fsp.readFile(paths.speakers(id), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  const speakers = JSON.parse(raw) as unknown;
  if (!Array.isArray(speakers)) throw new Error(`The saved speaker list for ${id} is not a list`);
  return speakers as SpeakerIdentification[];
}

export async function readSpeakers(id: string): Promise<SpeakerIdentification[]> {
  try {
    return JSON.parse(await fsp.readFile(paths.speakers(id), 'utf8'));
  } catch {
    return [];
  }
}

export async function writeMinutes(
  id: string,
  minutes: Minutes,
  markdown: string,
): Promise<void> {
  // Two files that must agree: the .docx renders from the JSON and the .md
  // download is the file, so a half-applied pair ships two different documents.
  await writeJsonAtomic(paths.minutesJson(id), minutes);
  const tmp = `${paths.minutesMd(id)}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, markdown);
  await fsp.rename(tmp, paths.minutesMd(id));
}

export async function readMinutes(
  id: string,
): Promise<{ minutes: Minutes; markdown: string } | null> {
  try {
    const minutes = JSON.parse(await fsp.readFile(paths.minutesJson(id), 'utf8'));
    const markdown = await fsp.readFile(paths.minutesMd(id), 'utf8');
    return { minutes, markdown };
  } catch {
    return null;
  }
}

/**
 * Delete the raw audio but keep the transcript and minutes. Called after a
 * successful draft: the recording of people's voices is the most sensitive
 * artifact here and there is no reason to keep it by default.
 */
export async function deleteAudio(id: string): Promise<void> {
  await closePcm(id);
  await Promise.allSettled([
    fsp.rm(paths.pcm(id), { force: true }),
    fsp.rm(paths.wav(id), { force: true }),
    // An uploaded file not yet converted is the same recording.
    fsp.rm(paths.upload(id), { force: true }),
  ]);
}

/** Remove local copies of some of a meeting's documents (by file name). */
export async function discardDocuments(id: string, names: readonly string[]): Promise<void> {
  await Promise.all(
    names
      .filter((name) => /^[a-z]+(?:\.[a-z]+)+$/.test(name))
      .map((name) => fsp.rm(path.join(dir(id), name), { force: true })),
  );
}

/** Whether the meeting is still there: false once it has been deleted. */
export async function meetingExists(id: string): Promise<boolean> {
  try {
    await fsp.access(paths.meta(id));
    return true;
  } catch {
    return false;
  }
}

export async function deleteMeeting(id: string): Promise<void> {
  await closePcm(id);
  // By name first, so the recording goes even if the folder cannot (a file
  // still held open elsewhere on some filesystems).
  await fsp.rm(paths.upload(id), { force: true });
  await fsp.rm(dir(id), { recursive: true, force: true });
}
