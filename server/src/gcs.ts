import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { Storage, type File } from '@google-cloud/storage';
import { config, WAV_HEADER_BYTES, bytesPerSecond } from './config.js';
import { LedgerConflict, type LedgerStorage } from './ledger.js';
import * as store from './store.js';
import { wavHeader } from './wav.js';

let storage: Storage | undefined;

function client(): Storage {
  storage ??= new Storage({ projectId: config.projectId });
  return storage;
}

let conditional: Storage | undefined;

/**
 * A second client for writes guarded by a generation. Retries are this app's
 * own, bounded and after a fresh read: the library's would wait up to ten
 * minutes, and a stuck request holds up every model call behind it.
 */
function conditionalClient(): Storage {
  conditional ??= new Storage({
    projectId: config.projectId,
    timeout: 15_000,
    retryOptions: { autoRetry: false },
  });
  return conditional;
}

export const enabled = (): boolean => Boolean(config.gcsBucket);

/* ------------------------------------------------------ deleted meetings --- */

/** The meeting an object belongs to, if it is one of a meeting's. */
const meetingOfObject = (objectName: string): string | undefined =>
  /^meetings\/([^/]+)\//.exec(objectName)?.[1];

/**
 * Every write of a meeting's object goes through here. Checked as late as
 * possible -- right before the write, refused if the meeting is deleted or
 * being deleted -- and again once it has landed. A write already on its way
 * when the delete was confirmed can finish after the delete has cleared the
 * meeting's objects, and is then removed again. One that lands while the
 * delete is still being tried is left alone: the delete may fail and the
 * meeting be kept, and if it succeeds, its clearing of the meeting's objects
 * comes after and takes this one too. Throws MeetingDeleted when refused or
 * removed, so the caller stops rather than carrying on with a meeting that is
 * gone.
 */
async function writeUnlessDeleted<T>(file: File, write: () => Promise<T>): Promise<T> {
  const id = meetingOfObject(file.name);
  if (id !== undefined) store.refuseDeleted(id);
  const result = await write();
  if (id !== undefined && store.isDeleted(id)) {
    await file
      .delete({ ignoreNotFound: true })
      .catch((err) => console.warn(`[archive] could not remove ${file.name}, written after its meeting was deleted:`, err));
    throw new store.MeetingDeleted(id);
  }
  return result;
}

/**
 * A deleted meeting's tombstone. Outside meetings/, so that deleting the
 * meeting's objects cannot remove it, and not named like a recording, so the
 * bucket's lifecycle rule never expires it. Every instance's restore checks
 * for it: an object another instance wrote after the delete -- it has no way
 * to know -- is then never brought back.
 */
const tombstoneName = (meetingId: string) => `deleted/${meetingId}`;

/** Record that a meeting is deleted. Throws if the bucket did not take it. */
export async function writeTombstone(meetingId: string): Promise<void> {
  if (!config.gcsBucket) return;
  await client()
    .bucket(config.gcsBucket)
    .file(tombstoneName(meetingId))
    .save(JSON.stringify({ deletedAt: new Date().toISOString() }), {
      resumable: false,
      contentType: 'application/json',
    });
}

/** Whether the meeting has a tombstone. Throws if the bucket cannot say. */
export async function tombstoned(meetingId: string): Promise<boolean> {
  if (!config.gcsBucket) return false;
  const [exists] = await client().bucket(config.gcsBucket).file(tombstoneName(meetingId)).exists();
  return exists;
}

/**
 * Whether the bucket has anything of the meeting: one listing of at most one
 * object. Throws if the bucket cannot say.
 */
export async function hasObjects(meetingId: string): Promise<boolean> {
  if (!config.gcsBucket) return false;
  const [files] = await client()
    .bucket(config.gcsBucket)
    .getFiles({ prefix: `meetings/${meetingId}/`, maxResults: 1, autoPaginate: false });
  return files.length > 0;
}

/** Ids of every meeting with a tombstone. */
async function tombstonedIds(): Promise<Set<string>> {
  const files = await listUnder('deleted/', /^[a-z0-9-]{6,64}$/);
  return new Set(files.map((f) => f.name.slice('deleted/'.length)));
}

/**
 * Delete every object a meeting has: its documents, its recording, and both
 * kinds of piece. Listed rather than named, so nothing added later is missed.
 */
export async function deleteMeetingObjects(meetingId: string): Promise<void> {
  const files = await listUnder(`meetings/${meetingId}/`, /^.+$/);
  await Promise.all(files.map((f) => f.delete({ ignoreNotFound: true })));
}

/**
 * Upload the full recording so Vertex can read it by reference. Inline audio is
 * capped at a request-size limit that a meeting of any real length blows past;
 * a gs:// URI lets Gemini take up to an hour of it in one pass, which is what
 * keeps speaker labels consistent from the first minute to the last. Longer
 * recordings go in pieces of at most that (TRANSCRIBE_PIECE_SECONDS).
 */
export async function uploadAudio(
  meetingId: string,
  bytes: Buffer,
  contentType = 'audio/wav',
): Promise<string> {
  if (!config.gcsBucket) throw new Error('GCS_BUCKET is not configured');
  const objectName = `meetings/${meetingId}/audio.wav`;
  const file = client().bucket(config.gcsBucket).file(objectName);
  await writeUnlessDeleted(file, () => file.save(bytes, { contentType, resumable: false }));
  return `gs://${config.gcsBucket}/${objectName}`;
}

/**
 * Upload the recording without ever holding it in memory.
 *
 * A two hour meeting is ~230 MB, and reading it into a Buffer then concatenating
 * a WAV header made a second full copy -- ~460 MB peak on an instance that also
 * has to keep capturing audio. The header is 44 bytes and the rest is the file,
 * so stream both straight through.
 */
export async function uploadAudioFromFile(
  meetingId: string,
  pcmPath: string,
  totalBytes: number,
): Promise<string> {
  // Exactly the bytes the header describes, and the cost was reserved for.
  // A recording still being appended to would otherwise send more audio than
  // either says.
  return uploadWav(`meetings/${meetingId}/audio.wav`, totalBytes, () =>
    fs.createReadStream(pcmPath, { start: 0, end: totalBytes - 1 }),
  );
}

/**
 * Write a WAV object from PCM that is never held in memory: the header, then
 * `source`, which must give exactly `dataLength` bytes -- the header says so,
 * and the cost of the audio was reserved for that length.
 */
async function uploadWav(
  objectName: string,
  dataLength: number,
  source: () => AsyncIterable<unknown>,
): Promise<string> {
  const header = wavHeader(dataLength);
  if (!config.gcsBucket) throw new Error('GCS_BUCKET is not configured');

  const file = client().bucket(config.gcsBucket).file(objectName);
  const meetingId = meetingOfObject(objectName);

  async function* body() {
    yield header;
    if (dataLength <= 0) return;
    let sent = 0;
    for await (const chunk of source()) {
      // A recording takes minutes to send. Deleted meanwhile, it is abandoned
      // here, before the object exists.
      if (meetingId !== undefined) store.refuseDeleted(meetingId);
      sent += (chunk as Buffer).length;
      yield chunk as Buffer;
    }
    // Thrown inside the stream, so the upload is abandoned rather than saved
    // with a header that does not match it.
    if (sent !== dataLength) {
      throw new Error(`${objectName}: read ${sent} bytes of audio, expected ${dataLength}`);
    }
  }

  await writeUnlessDeleted(file, () =>
    pipeline(Readable.from(body()), file.createWriteStream({ contentType: 'audio/wav', resumable: true })),
  );
  return `gs://${config.gcsBucket}/${objectName}`;
}

/**
 * Bring the archived recording back as the local raw PCM, streamed: the WAV
 * header is skipped by the range read and the rest goes straight to disk, so a
 * long recording is never held in memory. Through a temporary file renamed
 * into place, so `pcmPath` is either absent or complete.
 */
export async function downloadAudioToFile(meetingId: string, pcmPath: string): Promise<number> {
  if (!config.gcsBucket) throw new Error('GCS_BUCKET is not configured');
  store.refuseDeleted(meetingId);
  const tmp = `${pcmPath}.${process.pid}.${Date.now().toString(36)}.tmp`;
  let bytes = 0;
  try {
    const source = client()
      .bucket(config.gcsBucket)
      .file(`meetings/${meetingId}/audio.wav`)
      .createReadStream({ start: WAV_HEADER_BYTES });
    async function* counted(input: AsyncIterable<Buffer>) {
      for await (const chunk of input) {
        bytes += chunk.length;
        yield chunk;
      }
    }
    await pipeline(source, counted, fs.createWriteStream(tmp));
    // Never end mid-sample: a torn last sample would shift every one after it
    // if anything were appended.
    if (bytes % 2 === 1) await fsp.truncate(tmp, bytes - 1);
    await fsp.rename(tmp, pcmPath);
    return bytes - (bytes % 2);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/* ------------------------------------------------------------- pieces --- */

/**
 * A recording too long for one transcript reply is transcribed in pieces, each
 * uploaded as its own WAV. Named to end in "audio.wav" so that the bucket's
 * lifecycle rule on recordings also removes any a failed run leaves behind,
 * and kept in a folder of their own, so that nothing reading the meeting's own
 * objects (its documents, its recording) ever takes one for either.
 */
const PIECE_KEY = /^\d{2,4}$/;

function pieceKey(key: string): string {
  if (!PIECE_KEY.test(key)) throw new Error(`Not a transcript piece: ${key}`);
  return key;
}

const piecesPrefix = (meetingId: string) => `meetings/${meetingId}/pieces/`;
const pieceDocsPrefix = (meetingId: string) => `meetings/${meetingId}/transcript-pieces/`;

/** Upload bytes [startByte, endByte) of the local PCM as one piece. */
export async function uploadPieceFromFile(
  meetingId: string,
  key: string,
  pcmPath: string,
  startByte: number,
  endByte: number,
): Promise<string> {
  return uploadWav(`${piecesPrefix(meetingId)}${pieceKey(key)}.audio.wav`, endByte - startByte, () =>
    fs.createReadStream(pcmPath, { start: startByte, end: endByte - 1 }),
  );
}

/**
 * Upload bytes [startByte, endByte) of the archived recording's PCM as one
 * piece, streamed from a range read of it: after a cold start there is no
 * local copy, and the whole recording is hundreds of megabytes.
 */
export async function uploadPieceFromArchive(
  meetingId: string,
  key: string,
  startByte: number,
  endByte: number,
): Promise<string> {
  if (!config.gcsBucket) throw new Error('GCS_BUCKET is not configured');
  const archived = client().bucket(config.gcsBucket).file(`meetings/${meetingId}/audio.wav`);
  return uploadWav(`${piecesPrefix(meetingId)}${pieceKey(key)}.audio.wav`, endByte - startByte, () =>
    archived.createReadStream({
      start: WAV_HEADER_BYTES + startByte,
      // GCS ranges are inclusive.
      end: WAV_HEADER_BYTES + endByte - 1,
    }),
  );
}

/**
 * The objects under `prefix` whose remaining name matches `pattern`. Checked
 * here rather than trusted to the listing: a listing that returned more than
 * was asked for must never lead to deleting anything else.
 */
async function listUnder(prefix: string, pattern: RegExp) {
  if (!config.gcsBucket) return [];
  const [files] = await client().bucket(config.gcsBucket).getFiles({ prefix });
  return files.filter(
    (f) => f.name.startsWith(prefix) && pattern.test(f.name.slice(prefix.length)),
  );
}

/** Delete every piece of a meeting's recording. */
export async function deletePieceAudio(meetingId: string): Promise<void> {
  const files = await listUnder(piecesPrefix(meetingId), /^\d{2,4}\.audio\.wav$/);
  await Promise.all(files.map((f) => f.delete({ ignoreNotFound: true })));
}

/** Keep a finished piece of a transcript beside the meeting's documents. */
export async function saveTranscriptPiece(
  meetingId: string,
  key: string,
  text: string,
): Promise<void> {
  if (!config.gcsBucket) return;
  const file = client().bucket(config.gcsBucket).file(`${pieceDocsPrefix(meetingId)}${pieceKey(key)}.json`);
  await writeUnlessDeleted(file, () => file.save(text, { resumable: false, contentType: 'application/json' }));
}

/**
 * Make this instance's finished pieces match the bucket's exactly: each one
 * there fetched over the copy here, and any copy here that the bucket does not
 * have removed. The bucket is the record: a piece is saved there as it
 * finishes, and re-processing from scratch removes them there, whichever
 * instance does it. Throws on any failure.
 */
export async function replaceTranscriptPieces(meetingId: string, dir: string): Promise<void> {
  if (!config.gcsBucket) return;
  const prefix = pieceDocsPrefix(meetingId);
  const files = await listUnder(prefix, /^\d{2,4}\.json$/);
  store.refuseDeleted(meetingId);
  // Not recursive: the pieces folder goes inside the meeting's folder, and a
  // meeting deleted meanwhile has none to put it in.
  await fsp.mkdir(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'EEXIST') throw err;
  });
  const names = new Set<string>();
  for (const file of files) {
    const name = file.name.slice(prefix.length);
    names.add(name);
    const [contents] = await file.download();
    const dest = path.join(dir, name);
    const tmp = `${dest}.${process.pid}.${Math.random().toString(16).slice(2)}.replace`;
    await fsp.writeFile(tmp, contents);
    await fsp.rename(tmp, dest);
  }
  for (const name of await fsp.readdir(dir)) {
    if (!names.has(name)) await fsp.rm(path.join(dir, name), { force: true });
  }
}

/** Delete a meeting's finished pieces of a transcript from the bucket. */
export async function deleteTranscriptPieces(meetingId: string): Promise<void> {
  const files = await listUnder(pieceDocsPrefix(meetingId), /^\d{2,4}\.json$/);
  await Promise.all(files.map((f) => f.delete({ ignoreNotFound: true })));
}

/**
 * Whether the bucket's audio.wav is already this local recording: the size of
 * its WAV and, where the object's metadata carries one (it does for every
 * object written whole), the same MD5 -- computed over the header and the
 * file streamed, never held in memory. Reading the file takes seconds; sending
 * it again takes minutes and the bandwidth of a few hundred megabytes.
 *
 * `strict`: only the MD5 confirms it, and an object without one is not
 * confirmed. For deciding whether the local copy may be removed, where a
 * wrong yes loses the recording rather than costing an upload.
 *
 * `object`: the audio's metadata as audioObject already read it, for a caller
 * that needs it for more than this, so the bucket is not asked twice.
 */
export async function audioMatchesFile(
  meetingId: string,
  pcmPath: string,
  totalBytes: number,
  { strict = false, object }: { strict?: boolean; object?: AudioObject | null } = {},
): Promise<boolean> {
  if (!config.gcsBucket) return false;
  const metadata = object === undefined ? await audioObject(meetingId) : object;
  if (!metadata) return false;
  if (Number(metadata.size) !== totalBytes + WAV_HEADER_BYTES) return false;
  if (typeof metadata.md5Hash !== 'string') return !strict;
  const hash = crypto.createHash('md5').update(wavHeader(totalBytes));
  if (totalBytes > 0) {
    for await (const chunk of fs.createReadStream(pcmPath, { start: 0, end: totalBytes - 1 })) {
      hash.update(chunk as Buffer);
    }
  }
  return hash.digest('base64') === metadata.md5Hash;
}

/** What the bucket says of a meeting's audio.wav, as the checks here need it. */
export interface AudioObject {
  size?: unknown;
  md5Hash?: unknown;
  timeCreated?: unknown;
}

/**
 * The metadata of a meeting's audio.wav in the bucket; null when there is no
 * such object. Throws if the bucket cannot say.
 */
export async function audioObject(meetingId: string): Promise<AudioObject | null> {
  if (!config.gcsBucket) throw new Error('GCS_BUCKET is not configured');
  try {
    const [metadata] = await client()
      .bucket(config.gcsBucket)
      .file(`meetings/${meetingId}/audio.wav`)
      .getMetadata();
    return metadata;
  } catch (err) {
    if ((err as { code?: unknown }).code === 404) return null;
    throw err;
  }
}

/**
 * When the bucket's lifecycle rule may remove the recording (ms): its
 * creation plus RETAIN_AUDIO_DAYS. Infinity when it is kept forever, NaN when
 * the object gives no creation time.
 */
export function audioExpiresAt(object: AudioObject): number {
  if (!Number.isFinite(config.retainAudioDays)) return Number.POSITIVE_INFINITY;
  return Date.parse(String(object.timeCreated)) + config.retainAudioDays * 86_400_000;
}

/** Called when retention is off -- the recording should not outlive its purpose. */
export async function deleteAudio(meetingId: string): Promise<void> {
  if (!config.gcsBucket) return;
  await Promise.all([
    client()
      .bucket(config.gcsBucket)
      .file(`meetings/${meetingId}/audio.wav`)
      .delete({ ignoreNotFound: true }),
    // The pieces are the same recording.
    deletePieceAudio(meetingId),
  ]);
}

/**
 * Length of the stored recording, from the object's size. Needed to reserve the
 * cost of transcribing it before the call, when the audio goes by reference.
 */
export async function audioSeconds(meetingId: string): Promise<number> {
  return (await audioBytes(meetingId)) / bytesPerSecond;
}

/** Bytes of PCM in the stored recording, after its header. */
export async function audioBytes(meetingId: string): Promise<number> {
  if (!config.gcsBucket) throw new Error('GCS_BUCKET is not configured');
  const [metadata] = await client()
    .bucket(config.gcsBucket)
    .file(`meetings/${meetingId}/audio.wav`)
    .getMetadata();
  const size = Number(metadata?.size);
  if (!Number.isFinite(size) || size < 0) {
    throw new Error(`The stored recording for ${meetingId} has no usable size`);
  }
  return Math.max(0, size - WAV_HEADER_BYTES);
}

export async function audioExists(meetingId: string): Promise<boolean> {
  if (!config.gcsBucket) return false;
  const [exists] = await client()
    .bucket(config.gcsBucket)
    .file(`meetings/${meetingId}/audio.wav`)
    .exists();
  return exists;
}

/**
 * Read a byte range out of the stored WAV without downloading the whole thing.
 *
 * A two hour recording is a couple of hundred megabytes; pulling all of it to
 * play back eight seconds would make the feature useless on a phone. Offsets
 * are into the PCM payload -- the 44 byte header is added here.
 */
export async function readAudioRange(
  meetingId: string,
  startByte: number,
  endByte: number,
): Promise<Buffer> {
  if (!config.gcsBucket) throw new Error('GCS_BUCKET is not configured');
  const HEADER = 44;
  const stream = client()
    .bucket(config.gcsBucket)
    .file(`meetings/${meetingId}/audio.wav`)
    .createReadStream({
      start: HEADER + startByte,
      // GCS ranges are inclusive.
      end: HEADER + endByte - 1,
    });

  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/* -------------------------------------------------------------- archive --- */

/**
 * The text artifacts worth keeping. Not the audio -- that is deleted once the
 * minutes exist -- and not the raw PCM, which is large and transient.
 */
const ARCHIVED = [
  'meta.json',
  'usage.jsonl',
  'minutes.json',
  'minutes.md',
  'transcript.json',
  'speakers.json',
  'digest.jsonl',
  'live.jsonl',
] as const;

/**
 * Copy a finished meeting's documents to Cloud Storage.
 *
 * Cloud Run's filesystem dies with the instance, and the instance is reclaimed
 * whenever traffic stops -- which, for an app used a few hours a week, is most
 * of the time. Without this, every past meeting would disappear between
 * meetings. This is what makes scale-to-zero safe rather than lossy.
 */
export async function archiveMeeting(meetingId: string, dir: string): Promise<number | undefined> {
  if (!config.gcsBucket) return;
  // Nothing of a deleted meeting is archived, nor of one being deleted.
  // Checked again before each write.
  if (store.refusesWork(meetingId)) return;
  const bucket = client().bucket(config.gcsBucket);

  // meta.json last, and only once the rest is there. A status in the bucket is
  // what the next cold start acts on, so it must never get ahead of the
  // documents: "identifying" beside an older transcript would identify, and
  // draft, from the wrong one.
  await Promise.all(
    ARCHIVED.filter((name) => name !== 'meta.json').map(async (name) => {
      let contents: Buffer;
      try {
        contents = await fsp.readFile(path.join(dir, name));
      } catch {
        return; // Stage has not produced this file yet.
      }
      const file = bucket.file(`meetings/${meetingId}/${name}`);
      await writeUnlessDeleted(file, () => file.save(contents, { resumable: false }));
    }),
  );
  return archiveMeta(meetingId, dir);
}

/**
 * Whether the bucket's copy of one of a meeting's documents is the local file:
 * the same size and, where the object's metadata carries one (it does for
 * every object written whole), the same MD5. For when something is about to be
 * thrown away on the strength of that copy existing.
 *
 * Read, never written: archive() has just written the object, and Cloud
 * Storage turns away a second write to one object within about a second, so a
 * fresh write here would usually fail and prove nothing.
 */
export async function documentArchived(meetingId: string, dir: string, name: string): Promise<boolean> {
  if (!config.gcsBucket) return true;
  const contents = await fsp.readFile(path.join(dir, name));
  let metadata: { size?: unknown; md5Hash?: unknown };
  try {
    [metadata] = await client().bucket(config.gcsBucket).file(`meetings/${meetingId}/${name}`).getMetadata();
  } catch (err) {
    if ((err as { code?: unknown }).code === 404) return false;
    throw err;
  }
  if (Number(metadata.size) !== contents.length) return false;
  if (typeof metadata.md5Hash === 'string') {
    return metadata.md5Hash === crypto.createHash('md5').update(contents).digest('base64');
  }
  return true;
}

/**
 * Write meta.json to the bucket without lowering the count of automatic
 * resumes for the same run. An instance still finishing a run it started
 * would otherwise archive its own count of 0 over the 1 another instance wrote
 * when it resumed the run -- and the next cold start would resume it again.
 *
 * Guarded by generation and retried on a conflict. Resolves to the count kept
 * from the bucket when it was higher than the local one, so the caller can
 * bring the local copy up to it.
 */
export async function archiveMeta(meetingId: string, dir: string): Promise<number | undefined> {
  if (!config.gcsBucket) return undefined;
  if (store.refusesWork(meetingId)) return undefined;
  let local: string;
  try {
    local = await fsp.readFile(path.join(dir, 'meta.json'), 'utf8');
  } catch {
    return undefined;
  }
  const name = `meetings/${meetingId}/meta.json`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const stored = await readVersioned(name);
    let text = local;
    let kept: number | undefined;
    if (stored) {
      try {
        const theirs = JSON.parse(stored.text) as { runId?: string; autoResumes?: number };
        const mine = JSON.parse(local) as { runId?: string; autoResumes?: number };
        const theirCount = Number(theirs.autoResumes ?? 0);
        if (theirs.runId === mine.runId && theirCount > Number(mine.autoResumes ?? 0)) {
          kept = theirCount;
          text = JSON.stringify({ ...mine, autoResumes: theirCount }, null, 2);
        }
      } catch {
        /* an unreadable copy in the bucket is replaced */
      }
    }
    try {
      await writeVersioned(name, text, stored?.version ?? null);
      return kept;
    } catch (err) {
      if (!(err instanceof LedgerConflict)) throw err;
    }
  }
  throw new Error(`meta.json for ${meetingId} kept changing while it was being archived`);
}

async function download(
  meetingId: string,
  objectName: string,
  dest: string,
): Promise<boolean> {
  try {
    await fsp.access(dest);
    return false; // Already here.
  } catch {
    /* not present, restore it */
  }
  const file = client().bucket(config.gcsBucket!).file(objectName);
  const [exists] = await file.exists();
  if (!exists) return false;
  // The only place a restore makes a meeting's folder: never for one deleted,
  // or being deleted, while this was being asked about.
  if (store.deletedOrDeleting(meetingId)) return false;
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const [contents] = await file.download();
  // Written aside and linked into place, which fails if the file appeared
  // meanwhile. A plain write let a poll's restore hand a half-written transcript
  // to a stage that then read it as empty and paid to make it again, or put an
  // older copy over one the pipeline had just written.
  const tmp = `${dest}.${process.pid}.${Math.random().toString(16).slice(2)}.restore`;
  await fsp.writeFile(tmp, contents);
  try {
    try {
      await fsp.link(tmp, dest);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'ENOSYS') throw err;
      // A filesystem without hard links. Still never over an existing file,
      // though a reader can now catch it half-written.
      await fsp.copyFile(tmp, dest, fs.constants.COPYFILE_EXCL);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  } finally {
    await fsp.rm(tmp, { force: true });
  }
  return true;
}

/**
 * Make this instance's copies of `names` match the bucket exactly: fetched over
 * whatever is here, and removed where the bucket has none.
 *
 * For taking over a run another instance left: documents already on disk are
 * never fetched again by restoreMeeting, so a copy from before that instance's
 * work would otherwise be used -- an old transcript, or names from before a
 * person corrected them. Throws on any failure; the caller then does nothing.
 */
export async function replaceFromBucket(
  meetingId: string,
  dir: string,
  names: readonly string[],
): Promise<void> {
  if (!config.gcsBucket) return;
  const bucket = client().bucket(config.gcsBucket);
  // No mkdir: this takes over a meeting already on this instance, so its
  // folder is here unless the meeting has been deleted, and then nothing may
  // make it again. The writes below fail instead.
  store.refuseDeleted(meetingId);
  for (const name of names) {
    const dest = path.join(dir, name);
    const file = bucket.file(`meetings/${meetingId}/${name}`);
    const [exists] = await file.exists();
    if (!exists) {
      await fsp.rm(dest, { force: true });
      continue;
    }
    const [contents] = await file.download();
    const tmp = `${dest}.${process.pid}.${Math.random().toString(16).slice(2)}.replace`;
    await fsp.writeFile(tmp, contents);
    await fsp.rename(tmp, dest);
  }
}

/**
 * Restore just the meeting index at boot -- one small meta.json per meeting.
 *
 * Cloud Run scales to zero, so the disk is empty on every cold start and this
 * runs every time. Pulling every document for every meeting would therefore get
 * slower with each meeting ever recorded, and leave the history looking empty
 * for the first minute after the app wakes up. The index is a few hundred bytes
 * a meeting; everything else is fetched on demand when a meeting is opened.
 */
export async function restoreIndex(meetingsRoot: string): Promise<number> {
  if (!config.gcsBucket) return 0;

  // Listed once, not asked per meeting: a deleted meeting is never restored,
  // so neither listed nor resumed by the boot scan that follows. If that
  // listing fails, each meeting is asked about instead, rather than restoring
  // none of them -- or all of them, the deleted ones included.
  const [[files], deleted] = await Promise.all([
    client().bucket(config.gcsBucket).getFiles({ prefix: 'meetings/', matchGlob: '**/meta.json' }),
    tombstonedIds().catch((err) => {
      console.warn('[boot] could not list the deleted meetings; asking about each meeting instead:', err);
      return null;
    }),
  ]);

  /** Whether the meeting is deleted; undefined if the bucket cannot say. */
  const isTombstoned = async (meetingId: string): Promise<boolean | undefined> => {
    if (deleted) return deleted.has(meetingId);
    try {
      return await tombstoned(meetingId);
    } catch (err) {
      // Left out of this boot's index rather than risk bringing back a
      // deleted meeting. Opening its link still restores it, once the same
      // question has an answer.
      console.warn(`[boot] could not check whether ${meetingId} is deleted; not restoring it now:`, err);
      return undefined;
    }
  };

  const results = await Promise.all(
    files.map(async (file) => {
      const match = /^meetings\/([^/]+)\/meta\.json$/.exec(file.name);
      if (!match) return false;
      const meetingId = match[1]!;
      const gone = await isTombstoned(meetingId);
      if (gone === undefined) return false;
      if (gone) {
        store.markDeleted(meetingId);
        // Written after the delete by an instance that could not know of it.
        // Harmless with the tombstone there, but recordings of people should
        // not outlive the meeting, so cleared now rather than left.
        console.warn(`[boot] ${meetingId} is deleted but still has objects; removing them`);
        void deleteMeetingObjects(meetingId).catch((err) =>
          console.warn(`[boot] could not remove the objects of deleted ${meetingId}:`, err),
        );
        return false;
      }
      if (store.deletedOrDeleting(meetingId)) return false;
      return download(meetingId, file.name, path.join(meetingsRoot, meetingId, 'meta.json'));
    }),
  );
  for (const meetingId of deleted ?? []) store.markDeleted(meetingId);
  return results.filter(Boolean).length;
}

/**
 * Fetch one meeting's documents, for when it is actually opened. Cheap to call
 * repeatedly -- anything already on disk is skipped.
 *
 * Nothing for a deleted meeting, and no folder made for it: the routes then
 * answer as for a meeting that never existed. A meeting deleted on another
 * instance is found by its tombstone, and this instance's copy goes too, as do
 * the objects that instance could not know to keep out of the bucket. Nothing
 * either while a delete is being tried here: it may yet succeed.
 */
export async function restoreMeeting(meetingId: string, dir: string): Promise<number> {
  if (!config.gcsBucket) return 0;
  if (store.isDeleted(meetingId)) {
    // A folder can be left behind: a restore already writing when the delete
    // landed, or a removal that failed. It goes now rather than being served.
    await store.deleteMeeting(meetingId);
    return 0;
  }
  if (store.isDeleting(meetingId)) return 0;
  if (await tombstoned(meetingId)) {
    store.markDeleted(meetingId);
    await store.deleteMeeting(meetingId);
    // In the background: the request need not wait for the bucket, and the
    // recording should not wait for the next boot to go.
    void deleteMeetingObjects(meetingId).catch((err) =>
      console.warn(`[archive] could not remove the objects of deleted ${meetingId}:`, err),
    );
    return 0;
  }
  const results = await Promise.all(
    ARCHIVED.map((name) =>
      download(meetingId, `meetings/${meetingId}/${name}`, path.join(dir, name)),
    ),
  );
  return results.filter(Boolean).length;
}

/* ---------------------------------------------------- guarded objects --- */

/**
 * An object and the generation it was read at, or null if there is none.
 * `updated` is when that generation was written, as the bucket gives it.
 */
export async function readVersioned(
  objectName: string,
): Promise<{ text: string; version: string; updated?: string } | null> {
  if (!config.gcsBucket) throw new Error('GCS_BUCKET is not configured');
  const file = conditionalClient().bucket(config.gcsBucket).file(objectName);
  let generation: unknown;
  let updated: unknown;
  try {
    [{ generation, updated }] = await file.getMetadata();
  } catch (err) {
    if ((err as { code?: unknown }).code === 404) return null;
    throw err;
  }
  if (generation === undefined || generation === null) {
    throw new Error(`${objectName} has no generation`);
  }
  // Downloaded after the generation was read, so it is that version or newer.
  // Newer makes the guarded write below fail and be redone, which is safe.
  const [contents] = await file.download();
  return {
    text: contents.toString('utf8'),
    version: String(generation),
    ...(typeof updated === 'string' ? { updated } : {}),
  };
}

/**
 * Write only if the object is still at `expected` (null: does not exist).
 * Throws LedgerConflict if it is not.
 */
export async function writeVersioned(
  objectName: string,
  text: string,
  expected: string | null,
): Promise<string | undefined> {
  if (!config.gcsBucket) throw new Error('GCS_BUCKET is not configured');
  const file = conditionalClient().bucket(config.gcsBucket).file(objectName);
  try {
    await writeUnlessDeleted(file, () =>
      file.save(text, {
        resumable: false,
        contentType: 'application/json',
        // On a checksum mismatch the library deletes the object it just wrote.
        // For the spending record that would be the whole month. A damaged copy
        // fails to parse instead, and calls are refused until it is looked at.
        validation: false,
        preconditionOpts: { ifGenerationMatch: expected ?? 0 },
      }),
    );
  } catch (err) {
    if ((err as { code?: unknown }).code === 412) throw new LedgerConflict();
    throw err;
  }
  const generation = (file.metadata as { generation?: unknown } | undefined)?.generation;
  return generation === undefined || generation === null ? undefined : String(generation);
}

/**
 * The spending ledger in the bucket, outside meetings/ so that deleting a
 * meeting, and the lifecycle rules on recordings, leave it alone.
 */
export const ledgerStorage: LedgerStorage = {
  read: (month) => readVersioned(`usage/${month}.json`),
  write: (month, text, expected) => writeVersioned(`usage/${month}.json`, text, expected),
  // Cloud Storage allows about one write a second to one object.
  minWriteIntervalMs: 1_100,
  retryDelaysMs: [1_000, 2_000, 4_000, 8_000],
  opTimeoutMs: 15_000,
};
