import * as gcs from './gcs.js';
import { HttpError } from './http-errors.js';
import { discardTranscriptPieces } from './pipeline/transcribe.js';
import * as store from './store.js';

/**
 * Deleting a meeting: everything kept for it, here and in the bucket, so that
 * nothing brings it back -- not a cold start, not its link, not a stage that
 * was still running.
 */

export interface DeleteDeps {
  /** Archive the meeting as it is on disk now. Never throws. */
  archive: (id: string) => Promise<void>;
}

/** How a delete ended. */
type Outcome =
  /** Gone, here and in the bucket (or the bucket keeps its tombstone). */
  | 'deleted'
  /** Not deleted: the bucket did not take the tombstone. Nothing was removed. */
  | 'kept'
  /** No such meeting, here or in the bucket. Nothing was marked. */
  | 'missing'
  /** The bucket could not say whether the meeting exists. Nothing was marked. */
  | 'unchecked'
  /**
   * The tombstone write failed, and the bucket could not say whether it landed
   * anyway. Nothing was removed here, but the next restore may yet remove it.
   */
  | 'unconfirmed';

const NOT_DELETED =
  'The meeting could not be deleted just now, so it has been kept. Try again in a moment.';

/** Promises nothing about the meeting: the bucket did not say where it stands. */
const NOT_CHECKED = 'The meeting could not be deleted just now. Try again in a moment.';

/**
 * Said on work that stopped because a delete was tried and then failed: what
 * was running for the meeting was refused meanwhile. It does not say the
 * meeting was kept: when the bucket could not confirm the tombstone either
 * way ('unconfirmed'), the next restore may still remove it.
 */
export const STOPPED_FOR_DELETE =
  'This stopped because the meeting was being deleted, and the delete did not go through. Try again.';

/**
 * The delete in progress for each meeting. A second DELETE of the same meeting
 * waits for the first rather than starting its own: two attempts side by side
 * could have the second, failing, undo what the first had confirmed.
 */
const attempts = new Map<string, Promise<Outcome>>();

/**
 * Delete a meeting, or throw the answer: 404 for one that exists nowhere, 503
 * when the bucket could not record the delete (the meeting is then kept here
 * and can be deleted again; it is said to be kept only when the bucket
 * confirms it has no tombstone). A meeting already deleted is a success.
 */
export async function deleteMeeting(id: string, deps: DeleteDeps): Promise<void> {
  // The tombstone's name, and every path, is built from the id.
  if (!store.isMeetingId(id)) throw new HttpError(404, 'Meeting not found');
  let attempt = attempts.get(id);
  if (!attempt) {
    attempt = attemptDelete(id, deps).finally(() => attempts.delete(id));
    attempts.set(id, attempt);
  }
  const outcome = await attempt;
  if (outcome === 'missing') throw new HttpError(404, 'Meeting not found');
  if (outcome === 'kept') throw new HttpError(503, NOT_DELETED);
  if (outcome === 'unchecked' || outcome === 'unconfirmed') throw new HttpError(503, NOT_CHECKED);
}

/**
 * In this order, so that nothing brings the meeting back:
 *  1. checked to exist, here or in the bucket, so a DELETE of any id cannot
 *     fill the bucket with tombstones;
 *  2. marked `deleting` in this process: work already in flight -- a model
 *     call, an archive, an upload -- stops before writing anything new;
 *  3. its tombstone in the bucket, which every instance's restore respects.
 *     Without it the meeting is kept: a delete the bucket did not record would
 *     come back on the next cold start;
 *  4. marked `deleted`, and from then on a write that lands is removed;
 *  5. the local folder, every object in the bucket, and the transcript's
 *     pieces (see clearAway).
 */
async function attemptDelete(id: string, deps: DeleteDeps): Promise<Outcome> {
  if (store.isDeleted(id)) {
    // Again: whatever a first delete could not remove goes now.
    await clearAway(id);
    return 'deleted';
  }

  let found: Awaited<ReturnType<typeof whereItIs>>;
  try {
    found = await whereItIs(id);
  } catch (err) {
    console.error(`[delete] could not check whether ${id} exists; nothing deleted:`, err);
    return 'unchecked';
  }
  if (found === 'nowhere') return 'missing';
  if (found === 'tombstoned') {
    // Deleted already, on another instance or before a restart.
    store.markDeleted(id);
    await clearAway(id);
    return 'deleted';
  }

  store.markDeleting(id);
  const recorded = await recordInBucket(id);
  if (recorded !== 'recorded') {
    const refused = store.unmarkDeleting(id);
    // What was held back while the delete was tried. A pipeline stage that
    // was refused records its own failure (see recordFailure); an archive
    // that was refused is made up for here, or the bucket keeps an older copy
    // of the meeting than this one.
    if (refused) void deps.archive(id);
    return recorded === 'absent' ? 'kept' : 'unconfirmed';
  }
  store.markDeleted(id);
  await clearAway(id);
  return 'deleted';
}

/**
 * Where the meeting is: here (a local meta.json), only in the bucket, already
 * tombstoned, or nowhere. Throws if the bucket cannot say.
 */
async function whereItIs(id: string): Promise<'here' | 'bucket' | 'tombstoned' | 'nowhere'> {
  if (await store.meetingExists(id)) return 'here';
  if (!gcs.enabled()) return 'nowhere';
  if (await gcs.tombstoned(id)) return 'tombstoned';
  return (await gcs.hasObjects(id)) ? 'bucket' : 'nowhere';
}

/**
 * Write the tombstone; whether the bucket has it. A write that reports a
 * failure can still have landed -- a timeout after the bucket took it -- so
 * the bucket is asked before the delete is given up: answering "kept" for a
 * meeting whose tombstone is there would have the next restore remove a
 * meeting the person was told is still there. Hence `unknown` when the bucket
 * cannot answer that either: the meeting is then not promised as kept.
 */
async function recordInBucket(id: string): Promise<'recorded' | 'absent' | 'unknown'> {
  try {
    await gcs.writeTombstone(id);
    return 'recorded';
  } catch (err) {
    let landed: boolean;
    try {
      landed = await gcs.tombstoned(id);
    } catch (checkErr) {
      console.error(`[delete] could not record the delete of ${id}, nor check whether it landed:`, err, checkErr);
      return 'unknown';
    }
    if (landed) {
      console.warn(`[delete] the tombstone of ${id} was reported not written, but it is there; deleted:`, err);
      return 'recorded';
    }
    console.error(`[delete] could not record the delete of ${id} in the bucket; kept:`, err);
    return 'absent';
  }
}

/**
 * Remove everything of a meeting confirmed deleted: the local folder, every
 * object it has in the bucket (documents, recording, both kinds of piece), and
 * the transcript's pieces kept here. A bucket failure leaves objects that the
 * tombstone keeps from ever being restored, so it is logged, not answered.
 */
async function clearAway(id: string): Promise<void> {
  await store.deleteMeeting(id);
  if (gcs.enabled()) {
    await gcs
      .deleteMeetingObjects(id)
      .catch((err) => console.warn(`[delete] could not remove every object of deleted ${id}:`, err));
  }
  await discardTranscriptPieces(id).catch((err) =>
    console.warn(`[pipeline] could not discard the transcript's pieces for deleted ${id}:`, err),
  );
}
