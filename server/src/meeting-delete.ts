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
  | 'kept';

const NOT_DELETED =
  'The meeting could not be deleted just now, so it has been kept. Try again in a moment.';

/**
 * Said on work that stopped because a delete was tried and then failed: the
 * meeting is kept, but what was running for it was refused meanwhile.
 */
export const STOPPED_FOR_DELETE =
  'This stopped because the meeting was being deleted. The delete did not go through, so the ' +
  'meeting has been kept; you can try again.';

/**
 * The delete in progress for each meeting. A second DELETE of the same meeting
 * waits for the first rather than starting its own: two attempts side by side
 * could have the second, failing, undo what the first had confirmed.
 */
const attempts = new Map<string, Promise<Outcome>>();

/**
 * Delete a meeting, or throw the answer: 503 when the bucket could not record
 * the delete (the meeting is then kept and can be deleted again). A meeting
 * already deleted is a success.
 */
export async function deleteMeeting(id: string, deps: DeleteDeps): Promise<void> {
  // The tombstone's name is built from the id: checked before anything.
  store.meetingDir(id);
  let attempt = attempts.get(id);
  if (!attempt) {
    attempt = attemptDelete(id, deps).finally(() => attempts.delete(id));
    attempts.set(id, attempt);
  }
  if ((await attempt) === 'kept') throw new HttpError(503, NOT_DELETED);
}

/**
 * Wait for a delete of the meeting being tried now, if there is one: for work
 * that was refused meanwhile, which can only be recorded once it is known
 * whether the meeting is still there.
 */
export async function deleteSettled(id: string): Promise<void> {
  await attempts.get(id);
}

/**
 * In this order, so that nothing brings the meeting back:
 *  1. marked `deleting` in this process: work already in flight -- a model
 *     call, an archive, an upload -- stops before writing anything new;
 *  2. its tombstone in the bucket, which every instance's restore respects.
 *     Without it the meeting is kept: a delete the bucket did not record would
 *     come back on the next cold start;
 *  3. marked `deleted`, and from then on a write that lands is removed;
 *  4. the local folder, every object in the bucket, and the transcript's
 *     pieces (see clearAway).
 */
async function attemptDelete(id: string, deps: DeleteDeps): Promise<Outcome> {
  if (store.isDeleted(id)) {
    // Again: whatever a first delete could not remove goes now.
    await clearAway(id);
    return 'deleted';
  }
  store.markDeleting(id);
  if (!(await recordInBucket(id))) {
    const refused = store.unmarkDeleting(id);
    // What was held back while the delete was tried. A pipeline stage that
    // was refused records its own failure (see recordFailure); an archive
    // that was refused is made up for here, or the bucket keeps an older copy
    // of the meeting than this one.
    if (refused) void deps.archive(id);
    return 'kept';
  }
  store.markDeleted(id);
  await clearAway(id);
  return 'deleted';
}

/**
 * Write the tombstone; whether the bucket has it. A write that reports a
 * failure can still have landed -- a timeout after the bucket took it -- so
 * the bucket is asked before the delete is given up: answering "kept" for a
 * meeting whose tombstone is there would have the next restore remove a
 * meeting the person was told is still there.
 */
async function recordInBucket(id: string): Promise<boolean> {
  try {
    await gcs.writeTombstone(id);
    return true;
  } catch (err) {
    let landed = false;
    try {
      landed = await gcs.tombstoned(id);
    } catch (checkErr) {
      console.error(`[delete] could not check for the tombstone of ${id} either:`, checkErr);
    }
    if (landed) {
      console.warn(`[delete] the tombstone of ${id} was reported not written, but it is there; deleted:`, err);
      return true;
    }
    console.error(`[delete] could not record the delete of ${id} in the bucket; kept:`, err);
    return false;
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
