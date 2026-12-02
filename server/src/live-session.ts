import { config, liveChunkBytes } from './config.js';
import * as store from './store.js';
import { transcribeChunk } from './pipeline/live.js';
import { buildDigest } from './pipeline/digest.js';
import { checkRollCall } from './pipeline/rollcall.js';
import { SpendLimitError } from './spend.js';
import { pcmDurationSeconds } from './wav.js';
import type { ServerEvent, SpendScope } from './types.js';

/**
 * The live steps of a meeting: short chunks of audio turned into on-screen
 * text, the roll call watched for its end, and the text folded into a summary
 * block every few minutes.
 *
 * Driven by the websocket while a meeting is recorded, and by an uploaded
 * recording being read through at the speed the model answers. The audio is
 * never this module's concern: by the time a frame is handed over it is
 * already on disk, and everything here is disposable -- the transcript that
 * matters is made from the file at the end.
 */
export interface LiveSessionOptions {
  meetingId: string;
  /** Where events for a watching client go. A replay has nobody watching. */
  send: (event: ServerEvent) => void;
  /**
   * Watch the opening for the end of the introductions. Off for a recording
   * made elsewhere: it has no roll call this app asked for, and its
   * rollCallEndedAt must stay unset rather than be guessed.
   */
  rollCall?: boolean;
  /** Called once per kind of limit, the first time a live call is refused by it. */
  onLimit?: (err: SpendLimitError) => void;
}

export interface LiveSession {
  /** Index of the live chunk the next frames belong to. */
  readonly chunkIndex: number;
  /** A frame already written to audio.pcm, waiting to be part of a live chunk. */
  hold(frame: Buffer): void;
  /**
   * The recording now reaches `seconds`. Queues a live chunk once enough audio
   * is held; `final` queues whatever is held, however short.
   */
  reached(seconds: number, opts?: { final?: boolean }): void;
  /** Drop held audio that will now never be sent. */
  discardPending(): void;
  /** Write the trailing summary block, if there is enough to summarise. */
  flushDigest(seconds: number): Promise<void>;
  /** Resolves once every queued live chunk, summary and roll call check has finished. */
  idle(): Promise<void>;
}

export function createLiveSession(opts: LiveSessionOptions): LiveSession {
  const { meetingId, send } = opts;
  const watchRollCall = opts.rollCall ?? true;

  /** Work started but not awaited by its caller, so idle() can wait for it. */
  const inFlight = new Set<Promise<unknown>>();
  const track = <T>(work: Promise<T>): Promise<T> => {
    inFlight.add(work);
    const done = () => inFlight.delete(work);
    work.then(done, done);
    return work;
  };

  /**
   * Tell the client once per kind of limit, not once per refused chunk. True if
   * the error was a limit. The audio is unaffected either way: it was written
   * before any of this.
   */
  const limitsReported = new Set<SpendScope>();
  const reportLimit = (err: unknown): boolean => {
    if (!(err instanceof SpendLimitError)) return false;
    if (!limitsReported.has(err.scope)) {
      limitsReported.add(err.scope);
      console.warn(`[spend] ${meetingId}: ${err.message}`);
      send({ type: 'spend_limit', scope: err.scope, message: err.message });
      opts.onLimit?.(err);
    }
    return true;
  };

  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let chunkIndex = 0;
  let tail = '';
  /** Serialises live transcriptions so chunks come back in order. */
  let liveQueue: Promise<void> = Promise.resolve();

  // Roll-call state. The phase ends by itself; the button is only a shortcut.
  const rollCallText: string[] = [];
  let rollCallChecking = false;
  // Nothing to watch for is the same as having seen it end.
  let rollCallDone = !watchRollCall;

  /**
   * Watch the opening of the meeting and move on once the introductions have
   * clearly finished, so nobody has to press anything mid-roll-call.
   */
  const maybeEndRollCall = async (nowSeconds: number) => {
    if (rollCallDone || rollCallChecking) return;
    // Hard stop. If the check keeps saying "not yet" -- a rambling chair, a
    // transcript too poor to read -- the meeting still has to start, and the
    // identification step works from the whole recording regardless. Checked
    // on every frame of audio, so it fires on time even when no live text is
    // coming back (a spending limit, or the live model failing).
    const overrun = nowSeconds >= config.rollCall.maxSeconds;
    if (!overrun && rollCallText.length === 0) return;

    // Taken before the first await. Set after it, two frames a second apart
    // could both pass the check above while the meta read was out, and the roll
    // call would end twice, the second time moving rollCallEndedAt.
    rollCallChecking = true;
    try {
      const meta = await store.readMeta(meetingId).catch(() => null);
      // A transient read failure is not evidence the roll call ended, and
      // neither is a pause. Latching on either would disable auto-detection for
      // the rest of the meeting and leave rollCallEndedAt unset.
      if (!meta) return;
      if (meta.status === 'paused') return;
      if (meta.status !== 'roll_call') {
        rollCallDone = true;
        return;
      }

      const verdict = overrun
        ? { finished: true, namesHeard: [], reason: 'time limit reached' }
        : await checkRollCall(rollCallText.join('\n'), meta.expectedAttendees, meetingId);

      if (!verdict.finished) return;

      rollCallDone = true;
      await store.patchMeta(meetingId, {
        status: 'recording',
        rollCallEndedAt: nowSeconds,
      });
      // Count, not names. Cloud Logging retains for 30 days by default and is
      // readable by anyone with project viewer -- a wider audience than the
      // meeting had. This was the only line putting attendees' names there,
      // which sits badly next to an app that asks the room for consent and
      // deletes the recording on a schedule.
      console.log(
        `[roll-call] ended at ${nowSeconds.toFixed(0)}s (${verdict.reason}); ` +
          `${verdict.namesHeard.length} name(s) heard`,
      );
      send({ type: 'roll_call_ended', at: nowSeconds, namesHeard: verdict.namesHeard });
    } catch (err) {
      // Never let this block the meeting. Worst case the chair taps the button.
      if (!reportLimit(err)) console.warn('[roll-call] check failed:', err);
    } finally {
      rollCallChecking = false;
    }
  };

  // Rolling summary state.
  let digestBuffer: string[] = [];
  let digestFrom = 0;
  const digestHeadings: string[] = [];
  let digestRunning = false;

  /**
   * Fold everything transcribed since the last block into a summary block.
   * Runs off the live transcript rather than the audio, so it costs almost
   * nothing on top of a pass that was happening anyway.
   */
  const maybeDigest = async (nowSeconds: number, force = false) => {
    if (digestRunning || digestBuffer.length === 0) return;
    const elapsed = nowSeconds - digestFrom;
    if (!force && elapsed < config.digestIntervalSeconds) return;
    // A forced flush of a few seconds of speech is not worth a summary block.
    if (force && elapsed < 45) return;

    digestRunning = true;
    const text = digestBuffer.join('\n');
    const from = digestFrom;
    digestBuffer = [];
    digestFrom = nowSeconds;

    try {
      const block = await buildDigest({
        text,
        recentHeadings: digestHeadings.slice(-3),
        fromSeconds: from,
        toSeconds: nowSeconds,
        meetingId,
      });
      digestHeadings.push(block.heading);
      await store.appendDigest(meetingId, block);
      send({ type: 'digest', block });
    } catch (err) {
      // The summary is a convenience, but losing the window silently is not:
      // digestFrom has already advanced, so the gap would be invisible. Put the
      // text back so the next block covers it.
      if (!reportLimit(err)) {
        console.warn('[digest] block failed, folding the window into the next one:', err);
      }
      digestBuffer = [...text.split('\n'), ...digestBuffer];
      digestFrom = Math.min(digestFrom, from);
    } finally {
      digestRunning = false;
    }
  };

  return {
    get chunkIndex() {
      return chunkIndex;
    },

    hold(frame) {
      pending.push(frame);
      pendingBytes += frame.length;
    },

    reached(seconds, { final = false } = {}) {
      if (!rollCallDone && seconds >= config.rollCall.maxSeconds) {
        void track(maybeEndRollCall(seconds));
      }

      if (pendingBytes === 0) return;
      if (!final && pendingBytes < liveChunkBytes(seconds)) return;

      const chunk = Buffer.concat(pending);
      const endsAt = seconds;
      const startsAt = Math.max(0, endsAt - pcmDurationSeconds(chunk.length));
      const index = chunkIndex++;
      pending = [];
      pendingBytes = 0;

      liveQueue = track(
        liveQueue.then(async () => {
          try {
            const text = await transcribeChunk(chunk, tail, meetingId);
            if (!text) return;
            tail = text.slice(-240);
            await store.appendLive(meetingId, { start: startsAt, end: endsAt, text });
            send({ type: 'live', start: startsAt, end: endsAt, text });

            if (watchRollCall) {
              rollCallText.push(text);
              void track(maybeEndRollCall(endsAt));
            }

            digestBuffer.push(text);
            void track(maybeDigest(endsAt));
          } catch (err) {
            // A failed live chunk is cosmetic -- the audio is already safe on
            // disk and the real transcript is built from that at the end.
            if (!reportLimit(err)) console.warn(`[live] chunk ${index} failed:`, err);
          }
        }),
      );
    },

    discardPending() {
      pending = [];
      pendingBytes = 0;
    },

    flushDigest(seconds) {
      return track(maybeDigest(seconds, true));
    },

    async idle() {
      // Finishing work can start more (a chunk starts a summary), so look again.
      while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
    },
  };
}
