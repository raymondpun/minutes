import * as gcs from './gcs.js';
import { HttpError } from './http-errors.js';
import { discardTranscriptPieces } from './pipeline/transcribe.js';
import * as store from './store.js';

/**
 * Deleting a meeting: everything kept for it, here and in the bucket, so that
 * nothing brings it back -- not a cold start, not its link, not a stage that
 * was still running.
 */

const NOT_DELETED =
  'The meeting could not be deleted just now, so it has been kept. Try again in a moment.';

/**
 * Delete a meeting, or throw the answer: 503 when the bucket could not record
 * the delete (the meeting is then kept and can be deleted again).
 *
 * In this order, so that nothing brings the meeting back:
 *  1. marked deleted in this process, so work already in flight for it -- a
 *     model call, an archive, an upload -- stops before writing anything;
 *  2. its tombstone in the bucket, which every instance's restore respects.
 *     Without it the meeting is kept: a delete the bucket did not record
 *     would come back on the next cold start;
 *  3. the local folder, every object in the bucket, and the transcript's
 *     pieces (see clearAway).
 */
export async function deleteMeeting(id: string): Promise<void> {
  // The tombstone's name is built from the id: checked before anything.
  store.meetingDir(id);
  store.markDeleted(id);
  try {
    await gcs.writeTombstone(id);
  } catch (err) {
    store.unmarkDeleted(id);
    console.error(`[delete] could not record the delete of ${id} in the bucket; kept:`, err);
    throw new HttpError(503, NOT_DELETED);
  }
  await clearAway(id);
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
