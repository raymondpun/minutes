import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';

import { config } from './config.js';
import * as store from './store.js';
import * as gcs from './gcs.js';
import { buildTranscript, discardTranscriptPieces } from './pipeline/transcribe.js';
import {
  applySpeakerNames,
  flattenMerges,
  identifySpeakers,
  MergeRefused,
  mergeTarget,
  oneLine,
  resolveSpeakers,
  speakerSamples,
} from './pipeline/identify.js';
import { draftMinutes, renderMarkdown } from './pipeline/minutes.js';
import { renderDocx } from './pipeline/docx.js';
import { pcmDurationSeconds, pcmToWav, secondsToByteOffset } from './wav.js';
import { priceRun } from './estimate.js';
import { BadInput, Busy, HttpError, requireStatus, TooManyRuns, wrap } from './http-errors.js';
import { createLiveSession } from './live-session.js';
import { flushLedger, meetingUsage, monthUsage, SpendLimitError } from './spend.js';
import { registerUploadRoutes, UPLOAD_GONE } from './upload.js';
import { deleteMeeting, STOPPED_FOR_DELETE } from './meeting-delete.js';
import {
  gapRow,
  gapsIn,
  hasPause,
  linesWithGaps,
  pauseId,
  pauseReason,
  recordingClock,
  reportedPause,
  withPause,
} from './pauses.js';
import type {
  FailedReason,
  FailedStage,
  MeetingMeta,
  MeetingStatus,
  Pause,
  RedraftOffer,
  RetryOffer,
  ServerEvent,
  SpeakerIdentification,
} from './types.js';

const app = express();

/**
 * Creating a meeting takes a small form; nothing else here takes more than a
 * speaker list. The smaller limit is where an unauthenticated caller could put
 * the most text into every prompt the meeting will ever send.
 */
const smallJson = express.json({ limit: '64kb' });
const json = express.json({ limit: '2mb' });
app.use((req, res, next) =>
  req.method === 'POST' && req.path === '/api/meetings' ? smallJson(req, res, next) : json(req, res, next),
);

if (config.corsOrigins.length) {
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && config.corsOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });
}

/**
 * Everything typed into the meeting form goes into every prompt the meeting
 * sends, so its size is a cost. Too long is refused rather than cut short: a
 * silently shortened agenda is a wrong agenda.
 */
const LIMITS = {
  field: 200,
  item: 300,
  agenda: 50,
  people: 60,
} as const;

function field(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  if (text.length > LIMITS.field) {
    throw new BadInput(`${name} is longer than ${LIMITS.field} characters.`);
  }
  return text;
}

function items(value: unknown, name: string, max: number): string[] {
  const list = toStringArray(value);
  if (list.length > max) throw new BadInput(`${name} has more than ${max} entries.`);
  const long = list.find((item) => item.length > LIMITS.item);
  if (long !== undefined) {
    throw new BadInput(`An entry in ${name} is longer than ${LIMITS.item} characters.`);
  }
  return list;
}

/* ------------------------------------------------------------------ api --- */

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    project: config.projectId,
    location: config.location,
    models: config.models,
    singlePassTranscription: Boolean(config.gcsBucket),
    // JSON.stringify turns Infinity into null, which the client would read as
    // "unknown" and describe wrongly in the consent announcement.
    retainAudioDays: Number.isFinite(config.retainAudioDays)
      ? config.retainAudioDays
      : 'forever',
  });
});

/** This month's estimated AI spend, for the home screen. */
app.get(
  '/api/usage',
  wrap(async (_req, res) => {
    try {
      res.json(await monthUsage());
    } catch (err) {
      console.warn('[spend] monthly total unavailable:', err);
      res.status(503).json({ error: 'The spending record could not be read just now.' });
    }
  }),
);

app.get(
  '/api/meetings',
  wrap(async (_req, res) => {
    // A few seconds after a cold start, until the index restore finishes, the
    // local list is empty or partial. Waiting is invisible; an empty history
    // is alarming. See the boot block for the promise.
    await indexRestored;
    // A deleted meeting whose folder is still going, or came back from a
    // write that was already under way, is not shown.
    res.json((await store.listMeetings()).filter((m) => !store.isDeleted(m.id)));
  }),
);

app.post(
  '/api/meetings',
  wrap(async (req, res) => {
    const b = req.body ?? {};
    // An upload starts in setup like any meeting; its file comes next.
    const source = b.source ?? 'microphone';
    if (source !== 'microphone' && source !== 'upload') {
      throw new BadInput("source must be 'microphone' or 'upload'.");
    }
    const meta = await store.createMeeting({
      source,
      title: field(b.title, 'The title') || 'Meeting',
      body: field(b.body, 'The body') ?? '',
      location: field(b.location, 'The location') ?? '',
      date: field(b.date, 'The date') || new Date().toISOString().slice(0, 10),
      chair: field(b.chair, 'The chair') || undefined,
      secretary: field(b.secretary, 'The secretary') || undefined,
      expectedAttendees: items(b.expectedAttendees, 'Expected attendees', LIMITS.people),
      apologies: items(b.apologies, 'Apologies', LIMITS.people),
      agenda: items(b.agenda, 'The agenda', LIMITS.agenda),
      pauses: [],
    });
    res.status(201).json(meta);
  }),
);

app.get(
  '/api/meetings/:id',
  wrap(async (req, res) => {
    const id = req.params.id!;
    // On a cold start only the meeting index was restored, so pull this
    // meeting's documents down the first time it is opened.
    await restoreDocs(id);
    const meta = await store.readMeta(id);
    void resumeIfStalled(meta);
    const [transcript, speakers, minutes, live, digest, audioBytes] = await Promise.all([
      store.readTranscript(id),
      store.readSpeakers(id),
      store.readMinutes(id),
      store.readLive(id),
      store.readDigest(id),
      store.pcmSize(id),
    ]);
    res.json({
      meta,
      transcript,
      speakers,
      // Only the confirm screen plays them, and the transcript they come from
      // is already here, so there is nothing to store or keep in step.
      speakerSamples: meta.status === 'awaiting_speakers' ? speakerSamples(transcript) : null,
      minutes: minutes?.minutes ?? null,
      markdown: minutes?.markdown ?? null,
      live,
      digest,
      audioSeconds: pcmDurationSeconds(audioBytes),
      // Playback works from either the local copy or the retained one in
      // Cloud Storage, so the client asks about both.
      audioAvailable: audioBytes > 0 || (await gcs.audioExists(id).catch(() => false)),
      usage: await meetingUsage(id),
      retry: await retryOffer(meta).catch((err) => {
        console.warn(`[spend] could not price a retry for ${id}:`, err);
        return null;
      }),
      redraft: await redraftOffer(meta).catch((err) => {
        console.warn(`[spend] could not price a redraft for ${id}:`, err);
        return null;
      }),
    });
  }),
);

/**
 * Begin recording, starting with the roll call.
 *
 * The roll call is the opening stretch of the same continuous recording rather
 * than a separate clip: matching a voice to a name only works if both were
 * captured by the same microphone in the same room in one pass.
 */
app.post(
  '/api/meetings/:id/start',
  wrap(async (req, res) => {
    const current = await store.readMeta(req.params.id!);
    // Its audio is the uploaded file. Recording into it as well would splice
    // the room onto the end of someone else's recording.
    if (current.source === 'upload') {
      throw new HttpError(409, 'This meeting uses a recording, so it cannot record from the microphone.');
    }
    requireStatus(current, 'start', ['setup']);
    store.reopenRecording(req.params.id!);
    const meta = await store.patchMeta(req.params.id!, {
      status: 'roll_call',
      startedAt: localTime(),
      progress: undefined,
      error: undefined,
    });
    res.json(meta);
  }),
);

/** Roll call finished -- mark where it ended and move into the meeting proper. */
app.post(
  '/api/meetings/:id/roll-call-done',
  wrap(async (req, res) => {
    const id = req.params.id!;
    // Checked and written in one turn, so a pause that lands in between is not
    // overwritten with 'recording'.
    const meta = await store.updateMeta(id, async (current) => {
      requireStatus(current, 'end the roll call of', ['roll_call']);
      return { status: 'recording', rollCallEndedAt: await store.recordedSeconds(id) };
    });
    res.json(meta);
  }),
);

/**
 * Pause, by the button or because capture stopped (a call took the
 * microphone, say). The client releases the microphone, so the phone's
 * recording indicator goes out and the room can see it has stopped -- which
 * matters more than the tokens saved during a coffee break or an
 * off-the-record aside.
 *
 * Safe to repeat: the client retries until it gets an answer, and the button
 * and an interruption can both ask at once. A meeting already paused is
 * answered as it is, with no second entry.
 *
 * The body may carry `pauseId`, the phone's id for this pause, reused on every
 * retry and report of it. A pause the meeting already holds by that id is
 * answered as it is, whatever the meeting is doing now: that is a retry, or a
 * request that arrived after the resume that reported it, and pausing again
 * would stop a recording that has carried on.
 */
app.post(
  '/api/meetings/:id/pause',
  wrap(async (req, res) => {
    const id = req.params.id!;
    const body = req.body as { reason?: unknown; pauseId?: unknown } | undefined;
    const reason = pauseReason(body?.reason);
    const knownAs = pauseId(body?.pauseId);
    const updated = await store.updateMeta(id, async (meta) => {
      if (hasPause(meta.pauses, knownAs)) return null;
      if (meta.status === 'paused') return null;
      requireStatus(meta, 'pause', ['recording', 'roll_call']);
      const pause: Pause = {
        at: await store.recordedSeconds(id),
        reason,
        pausedAt: new Date().toISOString(),
        // A pause in the roll call goes back to it, so it can still end by
        // itself and mark where it ended.
        resumeTo: meta.status === 'roll_call' ? 'roll_call' : 'recording',
        ...(knownAs ? { id: knownAs } : {}),
      };
      // A second pause with no audio since reuses the entry, and the list is
      // capped (withPause).
      return { status: 'paused', pauses: withPause(meta.pauses, pause) };
    });
    res.json(updated);
  }),
);

/**
 * Back to the phase the pause left. Safe to repeat, like pause.
 *
 * The body may carry `{ pause: { reason, pausedAt, pauseId } }`: a pause the
 * phone made whose request never got through (no signal while a call held the
 * line, say). When the meeting is still recording, that pause is recorded now,
 * already resumed, so the gap still shows in the transcript -- unless the
 * meeting already holds a pause by that id, from its own late request or an
 * earlier copy of this resume. A meeting that is paused already knows its
 * pause, and the body is ignored.
 */
app.post(
  '/api/meetings/:id/resume',
  wrap(async (req, res) => {
    const id = req.params.id!;
    const body = (req.body ?? {}) as { pause?: unknown };
    const updated = await store.updateMeta(id, async (meta) => {
      if (meta.status === 'recording' || meta.status === 'roll_call') {
        const now = new Date();
        const missed = reportedPause(body.pause, meta, now);
        if (!missed || hasPause(meta.pauses, missed.id)) return null;
        const pause: Pause = {
          at: await store.recordedSeconds(id),
          reason: missed.reason,
          // None when nothing bounds the phone's time (reportedPause): the row
          // then reads "Recording paused here".
          ...(missed.pausedAt ? { pausedAt: missed.pausedAt } : {}),
          resumedAt: now.toISOString(),
          resumeTo: meta.status,
          ...(missed.id ? { id: missed.id } : {}),
        };
        return { pauses: withPause(meta.pauses, pause) };
      }
      requireStatus(meta, 'resume', ['paused']);
      const pauses = [...(meta.pauses ?? [])];
      const last = pauses.at(-1);
      if (last) pauses[pauses.length - 1] = { ...last, resumedAt: new Date().toISOString() };
      // Entries from before resumeTo existed were all paused from recording.
      return { status: last?.resumeTo === 'roll_call' ? 'roll_call' : 'recording', pauses };
    });
    res.json(updated);
  }),
);

/**
 * End the meeting. Transcription of a long recording takes minutes, and a phone
 * on a flaky connection will not hold an HTTP request open that long -- so this
 * kicks off a background job and the client polls GET /api/meetings/:id.
 */
app.post(
  '/api/meetings/:id/stop',
  wrap(async (req, res) => {
    const id = req.params.id!;
    const meta = await store.readMeta(id);
    // A double tap, or a retried request, gets the same answer as the first.
    if (meta.status === 'transcribing' || meta.status === 'identifying' || running.has(id)) {
      return res.json(meta);
    }
    await startRun(id, async () => {
      const current = await store.readMeta(id);
      // Stopping a meeting that is already past recording would re-transcribe
      // it and overwrite the human-corrected speaker names with fresh model
      // output.
      requireStatus(current, 'stop', ['roll_call', 'recording', 'paused']);
      await store.closePcm(id);
      const updated = await store.patchMeta(id, {
        ...userRun(),
        status: 'transcribing',
        endedAt: localTime(),
        durationSeconds: await store.recordedSeconds(id),
        progress: 'Preparing recording',
      });
      // Archive the meeting record before the long transcription starts. Until
      // now nothing reached Cloud Storage until transcription finished, so an
      // instance reclaimed mid-pipeline left the meeting with no meta.json in
      // the bucket -- absent from restoreIndex, never resumed, silently gone.
      await archive(id);
      res.json(updated);
      return () => runTranscription(id);
      // Ending a recording is never refused for being busy: the transcription
      // waits for a free slot instead.
    }, { queue: true });
  }),
);

/**
 * identify.ts knows nothing of HTTP. A merge it refuses is the person's to
 * fix, so it is answered as a 400 like any other bad input.
 */
function mergeRule<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    throw err instanceof MergeRefused ? new BadInput(err.message) : err;
  }
}

/**
 * Confirm or correct the speaker names, then draft. The human check sits here
 * on purpose: a name attached to the wrong resolution is the single most
 * damaging error this app can make, and it costs ten seconds to prevent.
 */
app.put(
  '/api/meetings/:id/speakers',
  wrap(async (req, res) => {
    const id = req.params.id!;
    const incoming = Array.isArray(req.body?.speakers) ? req.body.speakers : [];
    await startRun(id, async () => {
      // A cold instance has only the meeting index, so fetch the roster first.
      await restoreDocs(id);
      await notRunningElsewhere(id);
      // Not while a run is writing them, and not before there is anything to name:
      // either would start a draft nobody asked for.
      requireStatus(await store.readMeta(id), 'confirm speakers for', [
        'awaiting_speakers',
        'complete',
        'failed',
      ]);
      const existing = await store.readSpeakers(id);
      const known = new Set(existing.map((s) => s.speakerId));

      const patched: SpeakerIdentification[] = existing.map((s) => {
        const patch = incoming.find(
          (i: { speakerId?: string }) => i?.speakerId === s.speakerId,
        );
        if (!patch) return s;
        const typed = oneLine(patch.name);
        const role = oneLine(patch.role);
        // Names go into every line of the transcript the minutes are drafted from.
        if (typed.length > LIMITS.field || role.length > LIMITS.field) {
          throw new BadInput(`A speaker's name or role is longer than ${LIMITS.field} characters.`);
        }
        const sameAs = mergeRule(() => mergeTarget(patch.sameAs, s.speakerId, known));
        // A merged label is named by its target; a name typed here as well is dropped.
        const name = sameAs ? '' : typed;
        // Written only when set, so an unmerged participant's entry keeps the
        // shape it had before merging existed.
        const { sameAs: _sameAs, notParticipant: _notParticipant, ...rest } = s;
        return {
          ...rest,
          name: name.length ? name : null,
          role: role || s.role,
          // A human typed it, so it is no longer a guess.
          confidence: name.length && name !== s.name ? 'high' : s.confidence,
          ...(sameAs ? { sameAs } : {}),
          ...(patch.notParticipant === true ? { notParticipant: true as const } : {}),
        };
      });
      const merged = mergeRule(() => flattenMerges(patched));

      // Never let a cold instance's empty roster overwrite a real one. This
      // endpoint drives its merge from what is on disk, and readSpeakers returns
      // [] for "not on this instance" just as readily as for "none" -- which
      // would destroy the names the user just typed, locally and in the bucket.
      if (merged.length === 0 && incoming.length > 0) {
        res
          .status(409)
          .json({ error: 'The speaker list is not loaded on this server yet. Reopen the meeting and try again.' });
        return undefined;
      }

      // Minutes with nobody in them are not minutes; refuse before paying for them.
      if (merged.length > 0 && !merged.some((s) => !s.sameAs && !s.notParticipant)) {
        throw new BadInput('At least one speaker must be a participant.');
      }

      await store.writeSpeakers(id, merged);
      await store.patchMeta(id, { ...userRun(), status: 'drafting', progress: 'Drafting minutes' });
      // After the status: the names and "drafting" reach the bucket together, so
      // a resume elsewhere drafts with these names.
      await archive(id);
      res.json({ speakers: merged });
      return () => runDrafting(id);
    });
  }),
);

app.post(
  '/api/meetings/:id/minutes/regenerate',
  wrap(async (req, res) => {
    const id = req.params.id!;
    await startRun(id, async () => {
      requireStatus(await store.readMeta(id), 'redraft', ['complete', 'failed', 'awaiting_speakers']);
      await notRunningElsewhere(id);
      await store.patchMeta(id, { ...userRun(), status: 'drafting', progress: 'Redrafting minutes' });
      await archive(id);
      res.json({ ok: true });
      return () => runDrafting(id);
    });
  }),
);

/**
 * Re-run the whole pipeline from the recording. The regenerate endpoint above
 * redrafts from the existing transcript; this one starts over from the audio,
 * for when the transcript itself is the problem — a failed run, or a model or
 * prompt change during development.
 *
 * It deliberately discards the transcript, the speaker mapping and any
 * human-corrected names: that is what re-processing means. The client warns
 * before calling it on a finished meeting.
 */
app.post(
  '/api/meetings/:id/retranscribe',
  wrap(async (req, res) => {
    const id = req.params.id!;
    await startRun(id, async () => {
      await restoreDocs(id);
      const meta = await store.readMeta(id);
      requireStatus(meta, 'retranscribe', ['complete', 'failed', 'awaiting_speakers']);
      // An uploaded recording nobody has confirmed (its conversion failed, or
      // it was never processed) has not been agreed to, or priced: Try again
      // or the confirm screen are the way on, never a paid run from here.
      if (meta.failedStage === 'converting' || (meta.source === 'upload' && !meta.consentedAt)) {
        res.status(409).json({ error: NOT_CONSENTED });
        return undefined;
      }
      await notRunningElsewhere(id);
      // Whatever this instance still has open for writing is finished with: the
      // run transcribes the bytes on disk now, and reserved for exactly those.
      await store.closePcm(id);
      // Without audio there is nothing to process. Check both homes: the local
      // recording on this instance, and the archived copy in the bucket.
      if (!(await hasAudio(id))) {
        res.status(409).json({ error: NO_RECORDING });
        return undefined;
      }
      // From scratch means from scratch: pieces finished by an earlier run
      // would otherwise be reused, here or by whichever instance resumes it.
      try {
        await discardTranscriptPieces(id);
      } catch (err) {
        console.error(`[pipeline] could not discard the transcript's pieces for ${id}:`, err);
        throw new HttpError(503, PIECES_NOT_DISCARDED);
      }
      const updated = await store.patchMeta(id, {
        ...userRun(),
        status: 'transcribing',
        progress: 'Re-processing the recording',
      });
      // Archive the new status before the long job, for the same reason stop
      // does: if the instance dies mid-pipeline, the bucket's meta.json says
      // "transcribing" and the next open resumes it instead of losing it.
      await archive(id);
      res.json(updated);
      return () => runTranscription(id);
    });
  }),
);

/**
 * Carry on a failed meeting from the stage that failed, using what was already
 * made: a saved transcript is not paid for twice, and names a person corrected
 * are kept. Re-processing from scratch is the endpoint above.
 */
app.post(
  '/api/meetings/:id/retry',
  wrap(async (req, res) => {
    const id = req.params.id!;
    // Started without a slot: converting an uploaded file again calls no
    // model and needs none, and only the plan -- made from what the restore
    // brings back -- says whether that is what this is. Anything else takes
    // a slot below, or is refused as over the cap, before it changes a thing.
    await startRun(id, async () => {
      let slot = false;
      try {
        // Deciding what is already done needs everything that was done.
        await restoreStrict(id);
        const meta = await store.readMeta(id);
        requireStatus(meta, 'retry', ['failed']);
        await notRunningElsewhere(id);
        await store.closePcm(id);
        const plan = await retryPlan(meta);
        if (plan.from !== 'converting') {
          if (!tryTakeSlot()) throw new TooManyRuns();
          slot = true;
        }
        // The file to convert is gone (a restart): not a dead end, but back to
        // setup, where the same meeting takes the file again.
        if (plan.from === 'converting' && !(await uploads.sourceExists(id))) {
          await uploads.startAgain(id, UPLOAD_GONE);
          await archive(id);
          res.status(409).json({ error: UPLOAD_GONE, receivedBytes: 0 });
          return undefined;
        }
        if (!plan.possible) {
          res.status(409).json({ error: plan.reason ?? NO_RECORDING });
          return undefined;
        }
        const updated = await store.patchMeta(id, {
          ...userRun(),
          status: plan.from,
          progress: {
            converting: 'Converting the recording again',
            transcribing: 'Transcribing the recording again',
            identifying: 'Identifying who said what',
            drafting: 'Drafting minutes',
          }[plan.from],
        });
        await archive(id);
        res.json(updated);
        // A conversion tried again ends at `uploaded`, priced on what it made,
        // waiting for consent again: it never starts a paid step.
        const job =
          plan.from === 'drafting'
            ? () => runDrafting(id)
            : plan.from === 'converting'
              ? () => uploads.convert(id)
              : () => runTranscription(id, { reuseTranscript: plan.from === 'identifying' });
        if (!slot) return job;
        // The slot goes with the job, which gives it back when it ends.
        slot = false;
        return async () => {
          try {
            await job();
          } finally {
            releaseSlot();
          }
        };
      } finally {
        if (slot) releaseSlot();
      }
    }, { free: true });
  }),
);

/**
 * Downloads read documents from local disk, but on Cloud Run the disk is empty
 * after every instance restart. The meeting page restores documents when it is
 * opened; a download link tapped after a restart (or shared directly) must do
 * the same or it 404s on a meeting that is sitting safely in the bucket.
 */
async function restoreDocs(id: string): Promise<void> {
  if (!gcs.enabled()) return;
  await gcs
    .restoreMeeting(id, store.meetingDir(id))
    .catch((err) => console.warn(`[archive] restore failed for ${id}:`, err));
}

app.get(
  '/api/meetings/:id/minutes.md',
  wrap(async (req, res) => {
    const id = req.params.id!;
    await restoreDocs(id);
    const result = await store.readMinutes(id);
    if (!result) return res.status(404).json({ error: 'No minutes yet' });
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="minutes-${id}.md"`);
    // BOM: the HTTP charset header dies with the download. Editors that open
    // the saved file guess the encoding, and a guess of Big5 or GBK turns the
    // Chinese into mojibake. The BOM survives inside the file and settles it.
    res.send('\ufeff' + result.markdown);
  }),
);

/**
 * The minutes as a Word document. Markdown is fine for a developer and useless
 * to a company secretary -- formal minutes get tabled, circulated, put on
 * letterhead and signed, and all of that happens in Word.
 */
app.get(
  '/api/meetings/:id/minutes.docx',
  wrap(async (req, res) => {
    const id = req.params.id!;
    await restoreDocs(id);
    const result = await store.readMinutes(id);
    if (!result) return res.status(404).json({ error: 'No minutes yet' });

    const buffer = await renderDocx(result.minutes);
    const slug = `${result.minutes.date}-${result.minutes.title}`
      .replace(/[^a-zA-Z0-9\u4e00-\u9fff]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 80);

    // HTTP headers are latin-1; a Chinese title in a bare filename="" throws
    // ERR_INVALID_CHAR and the download dies as a 500. RFC 5987 splits it:
    // an ASCII fallback in filename=, the real name percent-encoded in
    // filename*= -- browsers prefer the latter and show the Chinese properly.
    const ascii =
      slug.replace(/[^\x20-\x7e]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || id;
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="minutes-${ascii}.docx"; filename*=UTF-8''${encodeURIComponent(`minutes-${slug}.docx`)}`,
    );
    res.send(buffer);
  }),
);

app.get(
  '/api/meetings/:id/transcript.txt',
  wrap(async (req, res) => {
    const id = req.params.id!;
    await restoreDocs(id);
    const transcript = await store.readTranscript(id);
    // A row where each pause was, so the words either side of it are not read
    // as one conversation. An unreadable record only loses the rows: the
    // download worked without it before, and still does.
    const meta = await store.readMeta(id).catch(() => null);
    const text = linesWithGaps(
      transcript,
      meta ? gapsIn(meta) : [],
      (s) => `[${recordingClock(s.start)}] ${s.speaker}: ${s.text}`,
      (pause) => `[${recordingClock(pause.at)}] ${gapRow(pause)}`,
    ).join('\n');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="transcript-${id}.txt"`);
    // BOM for the same reason as minutes.md below: once saved, the file's
    // encoding is whatever the opening app guesses, and phone viewers guess
    // legacy code pages at bare Chinese text. The BOM settles it.
    res.send('\ufeff' + text);
  }),
);

/**
 * The audio of the sentence said at a timestamp.
 *
 * Every quote in the minutes carries the time it was said, so this is what
 * turns the evidence layer from "trust the translation" into "listen to it".
 * Serves a small standalone WAV rather than a range of the full recording, so
 * a phone fetches kilobytes instead of a couple of hundred megabytes.
 *
 * A quote carries only its start, so the sentence's end comes from the saved
 * transcript: the segment that contains `at`, or starts or ends within a
 * second of it (the web app rounds `at` to whole seconds). That plays the
 * sentence and a second either side, rather than a fixed window that cut long
 * sentences short and played the neighbours of short ones.
 */
app.get(
  '/api/meetings/:id/clip',
  wrap(async (req, res) => {
    const id = req.params.id!;
    const at = Number(req.query.at);
    if (!Number.isFinite(at) || at < 0) {
      return res.status(400).json({ error: 'A valid ?at= position in seconds is required' });
    }
    const segment = clipSegment(await store.readTranscript(id), at);
    let from: number;
    let to: number;
    if (segment) {
      from = Math.max(0, segment.start - CLIP_MARGIN_SECONDS);
      // A quote late in a long segment would fall past the cap below and the
      // clip would not contain it: then start just before the quote instead.
      if (at > from + CLIP_MAX_SECONDS - CLIP_MARGIN_SECONDS) from = Math.max(0, at - CLIP_MARGIN_SECONDS);
      // Capped: one runaway segment (a model that never split a monologue)
      // must not turn a quote's clip into a download of the meeting.
      to = Math.min(segment.end + CLIP_MARGIN_SECONDS, from + CLIP_MAX_SECONDS);
    } else {
      // No transcript, or nothing said near `at`: a window around it. Start
      // slightly before the quote: people rarely remember the exact moment,
      // and the run-up is usually what makes it make sense.
      const pad = Math.min(30, Math.max(2, Number(req.query.pad) || 6));
      from = Math.max(0, at - pad);
      to = at + pad;
    }
    const startByte = secondsToByteOffset(from);
    const endByte = secondsToByteOffset(to);

    let pcm: Buffer | null = null;
    if ((await store.pcmSize(id)) > 0) {
      pcm = await store.readPcmRange(id, startByte, endByte);
    } else if (gcs.enabled() && (await gcs.audioExists(id))) {
      pcm = await gcs.readAudioRange(id, startByte, endByte);
    }

    if (!pcm || pcm.length === 0) {
      return res.status(404).json({ error: 'The recording is no longer available' });
    }

    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(pcmToWav(pcm));
  }),
);

/** Played either side of a sentence, so its first and last words are not clipped. */
const CLIP_MARGIN_SECONDS = 1;
/** Longest clip of one sentence, from the clip's start. */
const CLIP_MAX_SECONDS = 30;
/** How far `at` may fall outside a segment and still mean it. */
const CLIP_NEAR_SECONDS = 1;

/**
 * The transcript segment a clip request at `at` refers to, if any.
 *
 * Containing beats nearby, and among equals the one starting nearest `at`:
 * a quote is cited by its segment's start, and where two segments overlap
 * (people talking over each other) the one starting there is the quote.
 * The transcript is read from disk as JSON, so every field is checked.
 */
function clipSegment(
  transcript: unknown,
  at: number,
): { start: number; end: number } | undefined {
  if (!Array.isArray(transcript)) return undefined;
  let best: { start: number; end: number; gap: number; offset: number } | undefined;
  for (const s of transcript as Array<{ start?: unknown; end?: unknown } | null>) {
    const start = Number(s?.start);
    const end = Number(s?.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
    const gap = at < start ? start - at : at > end ? at - end : 0;
    if (gap > CLIP_NEAR_SECONDS) continue;
    const offset = Math.abs(at - start);
    if (!best || gap < best.gap || (gap === best.gap && offset < best.offset)) {
      best = { start, end, gap, offset };
    }
  }
  return best && { start: best.start, end: best.end };
}

app.delete(
  '/api/meetings/:id/audio',
  wrap(async (req, res) => {
    const id = req.params.id!;
    await store.deleteAudio(id);
    await gcs.deleteAudio(id).catch(() => {});
    res.json({ ok: true });
  }),
);

/** Delete a meeting, here and in the bucket, for good (see meeting-delete.ts). */
app.delete(
  '/api/meetings/:id',
  wrap(async (req, res) => {
    await deleteMeeting(req.params.id!, { archive });
    res.json({ ok: true });
  }),
);

/**
 * Using a recording instead of the microphone: the file in pieces, checked,
 * priced, confirmed, then converted and run through the same steps.
 */
const uploads = registerUploadRoutes(app, {
  startRun,
  userRun,
  archive,
  notRunningElsewhere,
  runTranscription: (id) => runTranscription(id),
  recordFailure: (id, stage, err) => recordFailure(id, stage, err),
  runningHere: (id) => running.has(id),
  whileHeld,
  leaseHeld,
});

/* ------------------------------------------------------------ pipeline --- */

/**
 * Which meetings this process is actively working on.
 *
 * Needed because the post-meeting pipeline outlives the request that started
 * it, and on Cloud Run an instance can be reclaimed once traffic stops. If that
 * happens mid-transcription the meeting would sit at "transcribing" forever
 * with nothing running. Instead any request touching a meeting whose status
 * claims work is in progress -- including the client's own status poll --
 * restarts it, once. Every stage reads its inputs from disk and rewrites its
 * outputs, so restarting is safe; it is not free, hence the once.
 *
 * A meeting is claimed here before its status is checked or changed, in the
 * same tick, so a poll and a button press cannot both decide to start a run.
 * The claim lasts for the whole run, including drafting started from inside
 * transcription.
 */
const running = new Set<string>();

function claim(id: string): boolean {
  if (running.has(id)) return false;
  running.add(id);
  return true;
}

/**
 * Do `work` holding the meeting's claim, so no run can start on it meanwhile;
 * resolves undefined, without doing it, if the meeting is already claimed.
 * For housekeeping that must not overlap a run, such as the upload sweep.
 */
async function whileHeld<T>(id: string, work: () => Promise<T>): Promise<T | undefined> {
  if (!claim(id)) return undefined;
  try {
    return await work();
  } finally {
    running.delete(id);
  }
}

/**
 * Who is running a run, written into meta.json with each heartbeat. One per
 * process -- kept on the global object so that a second copy of this module in
 * the same process (the tests boot the server more than once) agrees.
 */
const OWNER_KEY = Symbol.for('minutes.runOwner');
const RUN_OWNER: string = ((globalThis as Record<symbol, string>)[OWNER_KEY] ??= `${
  process.env.K_REVISION ?? 'local'
}/${crypto.randomBytes(4).toString('hex')}`);

/**
 * Fields every run a person starts sets: a fresh start, with its one automatic
 * resume back, under a new run id, leased to this process.
 */
function userRun() {
  return {
    error: undefined,
    failedStage: undefined,
    failedReason: undefined,
    autoResumes: 0,
    runId: crypto.randomUUID(),
    heartbeatAt: new Date().toISOString(),
    runOwner: RUN_OWNER,
  } satisfies Partial<MeetingMeta>;
}

/** Whether a run's heartbeat says it is still going somewhere else. */
function leaseHeld(meta: Pick<MeetingMeta, 'heartbeatAt' | 'runOwner'>): boolean {
  if (!meta.heartbeatAt || meta.runOwner === RUN_OWNER) return false;
  const age = Date.now() - Date.parse(meta.heartbeatAt);
  const stale = config.run.staleSeconds * 1000;
  // A time far in the future is a broken clock, not a live run.
  return Number.isFinite(age) && age < stale && age > -stale;
}

/**
 * Refuse a run a person asked for while the archived copy shows another
 * instance working on the meeting. This instance's own copy cannot show it:
 * documents already on disk are never fetched again.
 */
async function notRunningElsewhere(id: string): Promise<void> {
  if (!gcs.enabled()) return;
  let theirs: MeetingMeta | null;
  try {
    const stored = await gcs.readVersioned(`meetings/${id}/meta.json`);
    theirs = stored ? (JSON.parse(stored.text) as MeetingMeta) : null;
  } catch (err) {
    console.warn(`[pipeline] could not check whether ${id} is running elsewhere:`, err);
    throw new Busy('Could not check whether this meeting is already being processed. Wait a moment.');
  }
  if (theirs && STAGE_OF_STATUS[theirs.status] && leaseHeld(theirs)) {
    throw new Busy(
      'This meeting is being processed by another copy of the server (a new version may be ' +
        'starting). Wait a few minutes.',
    );
  }
}

/* Runs at once in this process. Resumes queue for a slot; people get a 409. */
let activeRuns = 0;
const slotQueue: Array<() => void> = [];

function tryTakeSlot(): boolean {
  if (activeRuns >= config.run.maxConcurrent) return false;
  activeRuns++;
  return true;
}

function takeSlot(): Promise<void> {
  if (tryTakeSlot()) return Promise.resolve();
  return new Promise((resolve) => slotQueue.push(resolve));
}

function releaseSlot(): void {
  const next = slotQueue.shift();
  // Handed straight on, so a waiter cannot be overtaken by a new request.
  if (next) next();
  else activeRuns--;
}

/**
 * Keep the run's lease: a heartbeat in meta.json, archived, every minute or
 * so for as long as `work` is going -- including through one model call that
 * takes many minutes, which is when a deploy is most likely to land.
 */
async function underLease<T>(id: string, work: () => Promise<T>): Promise<T> {
  const beat = async () => {
    try {
      await store.patchMeta(id, { heartbeatAt: new Date().toISOString(), runOwner: RUN_OWNER });
      await archiveMetaOnly(id);
    } catch (err) {
      console.warn(`[pipeline] heartbeat for ${id} failed:`, err);
    }
  };
  const timer = setInterval(() => void beat(), config.run.heartbeatSeconds * 1000);
  timer.unref();
  try {
    return await work();
  } finally {
    clearInterval(timer);
  }
}

const NOT_CONSENTED =
  'This recording has not been confirmed for processing yet, so it cannot be re-processed.';

const NO_RECORDING =
  'The recording is no longer available, so this meeting cannot be re-processed.';

const PIECES_NOT_DISCARDED =
  'The parts of the earlier transcript could not be cleared from storage, so nothing was re-processed. Try again in a moment.';

const UNREADABLE_TRANSCRIPT =
  'The saved transcript could not be read, so Try again would have to pay to transcribe the meeting again. Re-process the recording to do that deliberately.';

/**
 * Start a run a person asked for.
 *
 * `prepare` runs under the claim: it checks the status, records the new one
 * and answers the request, then returns the job -- or undefined if it answered
 * without starting one. A second request while either is in progress is a 409,
 * where it used to start a second pipeline writing over the first.
 *
 * Over the process-wide cap of concurrent runs it is a 409 too, before anything
 * changes -- unless `queue` is set (ending a recording), when the job waits.
 * A `free` job (converting an upload: no model call) takes no slot at all; it
 * still holds the claim and the lease.
 */
async function startRun(
  id: string,
  prepare: () => Promise<(() => Promise<void>) | undefined>,
  { queue = false, free = false }: { queue?: boolean; free?: boolean } = {},
): Promise<void> {
  if (!claim(id)) throw new Busy();
  const slot = !queue && !free && tryTakeSlot();
  if (!queue && !free && !slot) {
    running.delete(id);
    throw new TooManyRuns();
  }
  let job: (() => Promise<void>) | undefined;
  try {
    job = await prepare();
  } finally {
    if (!job) {
      running.delete(id);
      if (slot) releaseSlot();
    }
  }
  if (!job) return;
  const run = job;
  void underLease(id, async () => {
    if (free) return run();
    if (!slot) await takeSlot();
    try {
      await run();
    } finally {
      releaseSlot();
    }
  })
    .catch((err) => console.error(`[pipeline] run for ${id} failed:`, err))
    .finally(() => running.delete(id));
}

const STAGE_OF_STATUS: Partial<Record<MeetingStatus, FailedStage>> = {
  converting: 'converting',
  // A replay cut off is not started again: it would pay for live text twice,
  // and the transcript does not need it.
  replaying: 'transcribing',
  transcribing: 'transcribing',
  identifying: 'identifying',
  drafting: 'drafting',
};

/**
 * Make sure the recording is in Cloud Storage before the local copy is dropped.
 * Single-pass transcription already uploaded it; the segmented path did not.
 */
async function ensureAudioArchived(id: string): Promise<boolean> {
  try {
    if (await gcs.audioExists(id)) return true;
    const size = await store.pcmSize(id);
    if (size === 0) return false;
    await gcs.uploadAudioFromFile(id, store.pcmPath(id), size);
    return true;
  } catch (err) {
    console.warn(`[archive] could not retain audio for ${id}:`, err);
    return false;
  }
}

const archiveQueues = new Map<string, Promise<void>>();

/**
 * Copy the meeting's documents to Cloud Storage if one is configured. Never
 * fatal: a meeting that exists locally but failed to archive is still a
 * meeting, and the user should not lose a draft to a bucket permission error.
 *
 * But tried a few times, one archive at a time per meeting. The archived status
 * is what the next cold start acts on: a "failed" that never reached the bucket
 * is a run that gets resumed and paid for again, and two archives racing can
 * leave the older one's meta.json on top. Cloud Storage also turns away a
 * second write to one object within about a second, and the library does not
 * retry an unguarded write.
 */
function archive(id: string): Promise<void> {
  if (!gcs.enabled() || store.refusesWork(id)) return Promise.resolve();
  const next = (archiveQueues.get(id) ?? Promise.resolve()).then(() => archiveNow(id));
  archiveQueues.set(id, next);
  void next.finally(() => {
    if (archiveQueues.get(id) === next) archiveQueues.delete(id);
  });
  return next;
}

async function archiveNow(id: string, metaOnly = false): Promise<void> {
  let lastError: unknown;
  for (const wait of [0, 1_500, 3_000]) {
    if (wait) await new Promise((r) => setTimeout(r, wait));
    // A deleted meeting is never archived again, whatever was queued for it;
    // nor one being deleted, which the delete makes up for if it fails.
    if (store.refusesWork(id)) return;
    try {
      const kept = metaOnly
        ? await gcs.archiveMeta(id, store.meetingDir(id))
        : await gcs.archiveMeeting(id, store.meetingDir(id));
      // Another instance counted a resume of this run; so must this copy.
      if (kept !== undefined) {
        await store.patchMeta(id, { autoResumes: kept });
      }
      return;
    } catch (err) {
      if (err instanceof store.MeetingDeleted) return;
      lastError = err;
    }
  }
  console.warn(`[archive] could not archive ${id}:`, lastError);
}

/** The heartbeat: meta.json alone, in the same queue as full archives. */
function archiveMetaOnly(id: string): Promise<void> {
  if (!gcs.enabled() || store.refusesWork(id)) return Promise.resolve();
  const next = (archiveQueues.get(id) ?? Promise.resolve()).then(() => archiveNow(id, true));
  archiveQueues.set(id, next);
  void next.finally(() => {
    if (archiveQueues.get(id) === next) archiveQueues.delete(id);
  });
  return next;
}

/**
 * Restore a meeting's documents before a stage decides what is already done.
 * Unlike restoreDocs this fails: on a cold instance, "could not fetch the
 * transcript" read as "there is no transcript" pays for a new one.
 */
const SAVED_WORK_UNAVAILABLE =
  'The saved work for this meeting could not be loaded from storage, so nothing was run.';

async function restoreStrict(id: string): Promise<void> {
  if (!gcs.enabled()) return;
  try {
    await gcs.restoreMeeting(id, store.meetingDir(id));
  } catch (err) {
    console.error(`[archive] restore failed for ${id}:`, err);
    // Written for the person (a 503 from a route, or a failed stage's reason).
    throw new HttpError(503, SAVED_WORK_UNAVAILABLE);
  }
}

async function hasAudio(id: string): Promise<boolean> {
  return (await store.pcmSize(id)) > 0 || (gcs.enabled() && (await gcs.audioExists(id)));
}

/** Length of the recording wherever it is, or null if nobody knows. */
async function recordingSeconds(meta: MeetingMeta): Promise<number | null> {
  const local = await store.recordedSeconds(meta.id);
  if (local > 0) return local;
  if (gcs.enabled()) {
    const stored = await gcs.audioSeconds(meta.id).catch(() => null);
    if (stored !== null) return stored;
  }
  return meta.durationSeconds ?? null;
}

/**
 * Where a retry of a failed meeting continues from. The failed stage, unless
 * what it needs was never saved: no transcript means transcribing again, and a
 * transcript with no speakers means identifying them again.
 */
async function retryPlan(meta: MeetingMeta): Promise<{
  from: FailedStage;
  possible: boolean;
  /** Why it is not possible, when it is not. */
  reason?: string;
  transcript: Awaited<ReturnType<typeof store.readTranscript>>;
  speakers: SpeakerIdentification[];
}> {
  // A file that never became audio. Always offered: with the file here it is
  // converted again, and without it the meeting goes back to setup for it.
  if (meta.failedStage === 'converting') {
    return { from: 'converting', possible: true, transcript: [], speakers: [] };
  }
  // "Could not read" is not "none saved": taking an unreadable transcript for a
  // missing one would quietly pay to transcribe the meeting again.
  const [saved, speakers] = await Promise.all([
    store.readSavedTranscript(meta.id).then(
      (segments) => ({ segments: segments ?? [], unreadable: false }),
      () => ({ segments: [], unreadable: true }),
    ),
    store.readSpeakers(meta.id),
  ]);
  const transcript = saved.segments;
  let from: FailedStage =
    meta.failedStage === 'identifying' || meta.failedStage === 'drafting'
      ? meta.failedStage
      : 'transcribing';
  if (saved.unreadable) {
    return { from, possible: false, reason: UNREADABLE_TRANSCRIPT, transcript, speakers };
  }
  if (from === 'drafting' && speakers.length === 0) from = 'identifying';
  if (transcript.length === 0) from = 'transcribing';
  const possible = from !== 'transcribing' || (await hasAudio(meta.id));
  return { from, possible, reason: possible ? undefined : NO_RECORDING, transcript, speakers };
}

/**
 * What the client offers on a failed meeting. maxUsd is a ceiling, not a
 * forecast: every remaining call retried to the last attempt, and never more
 * than the limits still allow, since they stop it there whatever happens.
 */
async function retryOffer(meta: MeetingMeta): Promise<RetryOffer | null> {
  if (meta.status !== 'failed') return null;
  const plan = await retryPlan(meta);
  if (!plan.possible) return null;
  // Converting again is free and stops at `uploaded`, where the recording is
  // priced on what was converted before anything is spent.
  if (plan.from === 'converting') return { from: 'converting', maxUsd: 0, blockedBy: null };
  const seconds = await recordingSeconds(meta);
  const saved = { transcript: plan.transcript, speakers: plan.speakers };
  return { from: plan.from, ...(await priceRun(meta, plan.from, seconds, saved)) };
}

/**
 * Redrafting finished minutes from the saved transcript and names: offered on a
 * complete meeting, priced for drafting alone.
 */
async function redraftOffer(meta: MeetingMeta): Promise<RedraftOffer | null> {
  if (meta.status !== 'complete') return null;
  const transcript = await store.readSavedTranscript(meta.id).catch(() => null);
  if (!transcript?.length) return null;
  const speakers = await store.readSpeakers(meta.id);
  return priceRun(meta, 'drafting', 0, { transcript, speakers });
}

// Says nothing about what to do next: a failed meeting shows a Try again
// button, a redraft that was interrupted leaves earlier minutes that have none.
const INTERRUPTED_TWICE =
  'Processing was interrupted more than once, so it was stopped rather than restarted ' +
  'automatically again. The work saved so far is kept.';

/**
 * Restart a run that a dead instance left half done -- at most once per run a
 * person started, and only once its lease has run out. Resolves when that run
 * ends, so the boot scan can take meetings one at a time; waits for a free run
 * slot first.
 */
async function resumeIfStalled(seen: MeetingMeta): Promise<void> {
  if (!STAGE_OF_STATUS[seen.status] || store.deletedOrDeleting(seen.id) || !claim(seen.id)) return;
  const id = seen.id;
  let slot = false;
  try {
    // Converting an upload calls no model and needs no slot; it should not
    // wait behind two long transcriptions to be ready.
    if (seen.status !== 'converting') {
      await takeSlot();
      slot = true;
    }
    // Read again under the claim and the slot: the copy passed in can predate a
    // run that has finished since.
    const meta = await store.readMeta(id);
    if (!STAGE_OF_STATUS[meta.status] || store.deletedOrDeleting(id)) return;

    // The stage comes from the decision, not from this copy: with a bucket it is
    // the archived one, which may be further on.
    const decision = await resumeDecision(meta);
    if (decision.action === 'leave') return;
    const { stage } = decision;
    // The archived copy can be at a paid stage where this one said converting.
    if (stage !== 'converting' && !slot) {
      await takeSlot();
      slot = true;
    }

    // The archived run's documents, over whatever older copies are here. If
    // they cannot be fetched, the older copies are removed rather than left to
    // be used, or archived back over the newer ones; a resume then stops at
    // this stage, where Try again carries on from the saved work.
    let fetchFailed: unknown;
    if (decision.adopted) {
      const names = STAGE_DOCUMENTS[stage];
      try {
        await gcs.replaceFromBucket(id, store.meetingDir(id), names);
      } catch (err) {
        fetchFailed = err;
        console.error(`[pipeline] could not fetch the saved work for ${id}:`, err);
        await store.discardDocuments(id, names);
      }
    }

    if (decision.action === 'give-up') {
      console.warn(`[pipeline] ${id} was interrupted again while ${stage}; not resuming`);
      await recordFailure(id, stage, new Error(INTERRUPTED_TWICE), 'interrupted');
      return;
    }

    if (fetchFailed !== undefined) {
      await recordFailure(id, stage, new Error(SAVED_WORK_UNAVAILABLE));
      return;
    }

    console.warn(`[pipeline] resuming interrupted ${stage} for ${id}`);
    await underLease(id, () =>
      stage === 'drafting'
        ? runDrafting(id)
        : stage === 'converting'
          ? uploads.convert(id)
          : runTranscription(id, { reuseTranscript: stage === 'identifying' }),
    );
  } catch (err) {
    console.error(`[pipeline] could not resume ${id}:`, err);
  } finally {
    if (slot) releaseSlot();
    running.delete(id);
  }
}

/** What each stage reads that an earlier stage made. */
const STAGE_DOCUMENTS: Record<FailedStage, readonly string[]> = {
  converting: ['usage.jsonl'],
  transcribing: ['usage.jsonl'],
  identifying: ['usage.jsonl', 'transcript.json'],
  drafting: ['usage.jsonl', 'transcript.json', 'speakers.json', 'minutes.json', 'minutes.md'],
};

type ResumeDecision =
  | { action: 'leave' }
  | {
      action: 'resume' | 'give-up';
      stage: FailedStage;
      /** The archived copy was taken over, so its documents must be too. */
      adopted: boolean;
    };

/**
 * Whether to resume, give up, or leave a stalled-looking meeting alone, and if
 * resuming, count it where the next instance will see it before any model call.
 *
 * With a bucket the archived meta.json decides, because this instance's copy of
 * a meeting it did not run is never refreshed -- it can say "transcribing"
 * while the run elsewhere got to "drafting" with corrected names:
 *  - moved on (finished or failed elsewhere): take that copy, leave it;
 *  - heartbeat recent, from another process: it is running there, leave it;
 *  - otherwise the archived copy is taken over: its stage, its count, and the
 *    documents that stage reads, fetched over anything older here;
 *  - already resumed once for that run: give up;
 *  - else count the resume with a write built from the archived copy and
 *    guarded by the generation just read, so two instances cannot both win it
 *    and nothing older is written back over it.
 * Any failure on the way leaves it for the next look.
 */
async function resumeDecision(meta: MeetingMeta): Promise<ResumeDecision> {
  const id = meta.id;
  // Written as "not under one" so that a malformed count stops too.
  const usedUp = (n: number | undefined) => !((n ?? 0) < 1);
  try {
    if (!gcs.enabled()) {
      const stage = STAGE_OF_STATUS[meta.status]!;
      if (usedUp(meta.autoResumes)) return { action: 'give-up', stage, adopted: false };
      await store.patchMeta(id, {
        autoResumes: (meta.autoResumes ?? 0) + 1,
        heartbeatAt: new Date().toISOString(),
        runOwner: RUN_OWNER,
      });
      return { action: 'resume', stage, adopted: false };
    }

    const name = `meetings/${id}/meta.json`;
    const stored = await gcs.readVersioned(name);
    const theirs = stored ? (JSON.parse(stored.text) as MeetingMeta) : null;
    if (theirs && !STAGE_OF_STATUS[theirs.status]) {
      console.warn(
        `[pipeline] not resuming ${id}: the archived copy is "${theirs.status}"; using that`,
      );
      await store.replaceMeta({ ...theirs, id });
      return { action: 'leave' };
    }
    if (theirs && leaseHeld(theirs)) {
      console.warn(`[pipeline] not resuming ${id}: ${theirs.runOwner} is still running it`);
      return { action: 'leave' };
    }

    // Nothing archived yet: this copy is the only one.
    const base: MeetingMeta = theirs ? { ...theirs, id } : meta;
    const stage = STAGE_OF_STATUS[base.status]!;
    // A count in this copy belongs to the run it came from; the archived run
    // may be another.
    const used =
      theirs && theirs.runId !== meta.runId
        ? (theirs.autoResumes ?? 0)
        : Math.max(meta.autoResumes ?? 0, theirs?.autoResumes ?? 0);
    const adopted = theirs !== null;

    if (usedUp(used)) {
      await store.replaceMeta({ ...base, autoResumes: used });
      return { action: 'give-up', stage, adopted };
    }
    const next: MeetingMeta = {
      ...base,
      autoResumes: used + 1,
      heartbeatAt: new Date().toISOString(),
      runOwner: RUN_OWNER,
    };
    await gcs.writeVersioned(name, JSON.stringify(next, null, 2), stored?.version ?? null);
    await store.replaceMeta(next);
    return { action: 'resume', stage, adopted };
  } catch (err) {
    console.error(`[pipeline] not resuming ${id}: the attempt could not be recorded first:`, err);
    return { action: 'leave' };
  }
}

/**
 * Record a failed stage and archive it -- or the bucket still says
 * "transcribing", and the next cold start resumes it.
 *
 * A redraft that fails leaves the earlier minutes in place and the meeting
 * complete, with the reason in `error`: they are still the best minutes there
 * are, and "failed" would hide them.
 */
async function recordFailure(
  id: string,
  stage: FailedStage,
  err: unknown,
  reason: FailedReason = err instanceof SpendLimitError ? 'spend_limit' : 'error',
): Promise<void> {
  // A delete being tried may still fail: wait to know whether the meeting is
  // still there before recording anything. Only for that decision: this run
  // still holds the meeting's claim and a run slot, which must not also wait
  // on the bucket being cleared after it.
  await store.deletingDecided(id);
  // Deleted while the stage ran: not a failure. Nothing is restored, marked
  // or archived, any of which would bring the meeting back.
  if (store.isDeleted(id)) {
    console.warn(`[pipeline] ${id} was deleted while ${stage}; stopped`);
    return;
  }
  // Refused while a delete was tried, and the delete then failed: the meeting
  // is kept, and must not sit in a working status with nothing running.
  if (err instanceof store.MeetingDeleted) err = new Error(STOPPED_FOR_DELETE);
  console.error(`[pipeline] ${stage} failed for ${id}:`, err);
  try {
    if (stage === 'drafting') await restoreDocs(id);
    const keep = stage === 'drafting' && (await store.readMinutes(id)) !== null;
    await store.fail(id, err, stage, keep ? 'complete' : 'failed', reason);
  } catch (recordErr) {
    console.error(`[pipeline] could not record the failure for ${id}:`, recordErr);
    return;
  }
  await archive(id);
}

async function runTranscription(
  id: string,
  opts: { reuseTranscript?: boolean } = {},
): Promise<void> {
  // A run reusing the transcript starts at identifying: if it fails before it
  // gets there (restoring the saved work), retrying must not pay to transcribe.
  let stage: FailedStage = opts.reuseTranscript ? 'identifying' : 'transcribing';
  try {
    if (opts.reuseTranscript) await restoreStrict(id);
    // Otherwise only so that this run's usage log is added to the archived one
    // rather than replacing it.
    else await restoreDocs(id);
    const meta = await store.readMeta(id);

    let transcript = opts.reuseTranscript ? await store.readSavedTranscript(id) : null;
    if (transcript) {
      stage = 'identifying';
      await store.setStatus(id, 'identifying', 'Identifying who said what');
    } else {
      stage = 'transcribing';
      if (meta.status !== 'transcribing') {
        await store.setStatus(id, 'transcribing', 'Preparing recording');
      }
      transcript = await buildTranscript(id, meta.expectedAttendees, (message) => {
        void store.patchMeta(id, { progress: message }).catch(() => {});
      });
      await store.writeTranscript(id, transcript);

      stage = 'identifying';
      await store.setStatus(id, 'identifying', 'Identifying who said what');
      // Into the bucket before identification starts, so an interruption from
      // here on resumes with this transcript instead of paying for another.
      await archive(id);
      // Only once the transcript is certainly kept -- here, and in the bucket
      // if there is one -- are the pieces it was made from finished with: the
      // saved parts, and the recording's pieces in the bucket. archive() never
      // fails, so it cannot say that; the bucket's copy is compared with this
      // one instead. An instance lost after discarding them without a
      // transcript in the bucket would pay for every piece again.
      // Not fatal either way: pieces left behind are only reused for this
      // same recording.
      const kept = await gcs.documentArchived(id, store.meetingDir(id), 'transcript.json').catch((err) => {
        console.warn(`[pipeline] could not check the archived transcript of ${id}:`, err);
        return false;
      });
      if (!kept) console.warn(`[pipeline] transcript of ${id} not confirmed in the bucket; keeping its pieces`);
      if (kept) {
        await discardTranscriptPieces(id).catch((err) =>
          console.warn(`[pipeline] could not discard the transcript's pieces for ${id}:`, err),
        );
      }
    }

    const speakers = await identifySpeakers(
      transcript,
      meta.expectedAttendees,
      meta.rollCallEndedAt,
      id,
    );
    await store.writeSpeakers(id, speakers);

    /**
     * Only stop for a human when there is actually something to decide.
     *
     * The reason this checkpoint exists is that a name attached to the wrong
     * resolution is the worst thing this app can produce. But that risk lives
     * entirely in the uncertain cases -- an unnamed voice, or a name the model
     * inferred rather than heard. When every speaker introduced themselves and
     * was matched confidently, stopping to ask adds nothing except a step
     * between the chair and their minutes.
     *
     * Anything uncertain still reaches the reader: it is raised in the minutes'
     * own "to verify before sign-off" list either way -- including the medium
     * confidence names this lets through, which the prompt defines as a single
     * piece of evidence rather than a heard introduction.
     *
     * An uploaded recording always stops. It had no roll call, so a confident
     * name rests on someone being addressed rather than introducing themselves,
     * and nobody was in the app to see the voices labelled as they spoke --
     * a video played in the room or one voice split in two is only caught by
     * someone listening.
     */
    const uncertain = speakers.filter((sp) => !sp.name || sp.confidence === 'low');
    const upload = meta.source === 'upload';

    if (uncertain.length === 0 && speakers.length > 0 && !upload) {
      console.log(`[pipeline] all ${speakers.length} speakers identified; drafting`);
      await store.setStatus(id, 'drafting', 'Drafting minutes');
      await archive(id);
      // Under this run's claim, which is released when this function returns.
      await runDrafting(id);
      return;
    }

    await store.setStatus(
      id,
      'awaiting_speakers',
      upload && uncertain.length === 0
        ? 'Check who was speaking'
        : uncertain.length === 1
          ? '1 speaker needs a name'
          : `${uncertain.length} speakers need names`,
    );
    await archive(id);
  } catch (err) {
    await recordFailure(id, stage, err);
  }
}

const UNREADABLE_TRANSCRIPT_FOR_DRAFT =
  'The saved transcript could not be read, so the minutes were not drafted and nothing was spent. ' +
  'Re-processing the recording makes a new transcript.';
const UNREADABLE_SPEAKERS_FOR_DRAFT =
  'The saved speaker names could not be read, so the minutes were not drafted and nothing was spent.';

async function runDrafting(id: string): Promise<void> {
  try {
    // A redraft on a cold instance has only the meeting index on disk.
    await restoreStrict(id);
    const meta = await store.readMeta(id);
    // Unreadable is not empty: read leniently, a damaged transcript drafted
    // minutes from nothing, and damaged names drafted them without names --
    // both paid for. Neither is retried here; the error says what to do.
    const raw = await store.readSavedTranscript(id).catch((err) => {
      console.error(`[pipeline] the saved transcript for ${id} is unreadable:`, err);
      throw new Error(UNREADABLE_TRANSCRIPT_FOR_DRAFT);
    });
    const speakers = await store.readSavedSpeakers(id).catch((err) => {
      console.error(`[pipeline] the saved speaker names for ${id} are unreadable:`, err);
      throw new Error(UNREADABLE_SPEAKERS_FOR_DRAFT);
    });
    // Merged labels become one person and drop out of the roster; a voice
    // that is not a participant stays, described, so the prompt can say so.
    const named = applySpeakerNames(raw ?? [], speakers ?? []);

    const minutes = await draftMinutes(meta, named, resolveSpeakers(speakers ?? []));
    await store.writeMinutes(id, minutes, renderMarkdown(minutes));

    // What happens to the recording is a promise made to the room, so the code
    // has to keep it exactly.
    //
    // The local copy is only dropped once the audio is provably somewhere else.
    // Deleting it because a bucket *should* have taken it -- or because no
    // bucket was configured at all -- destroys the recording while the consent
    // announcement, which reads the same retainAudioDays, has just told
    // everyone present it would be kept.
    if (config.retainAudioDays === 0) {
      await gcs.deleteAudio(id).catch(() => {});
      await store.deleteAudio(id);
    } else if (gcs.enabled() && (await ensureAudioArchived(id))) {
      await store.deleteAudio(id);
    } else {
      console.warn(
        `[retention] keeping the local recording for ${id}: ` +
          (gcs.enabled()
            ? 'it could not be archived to Cloud Storage'
            : 'no GCS_BUCKET is configured, so this is the only copy'),
      );
    }

    await store.setStatus(id, 'complete');
    await archive(id);
  } catch (err) {
    await recordFailure(id, 'drafting', err);
  }
}

/* ----------------------------------------------------------- websocket --- */

const server = http.createServer(app);
/**
 * The web app sends one second of audio per frame, 32 kB. The library's default
 * ceiling is 100 MiB, which one connection could make this process buffer.
 */
const MAX_FRAME_BYTES = 1024 * 1024;

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: MAX_FRAME_BYTES });

// Chunk sizing lives in config.ts so it can be tested without booting a server.

/** Statuses in which a microphone meeting's socket may write audio. */
const RECORDING_STATUSES: ReadonlySet<MeetingStatus> = new Set(['setup', 'roll_call', 'recording', 'paused']);

wss.on('connection', (ws: WebSocket, req) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const requested = url.searchParams.get('meeting');

  if (!requested || !store.isMeetingId(requested)) {
    ws.close(1008, 'meeting id required');
    return;
  }
  const meetingId: string = requested;

  const send = (event: ServerEvent) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(event));
  };

  // Live text, the roll call and the summaries. Per connection, as before: a
  // reconnect starts a new live chunk and a new summary window.
  const live = createLiveSession({ meetingId, send });

  /**
   * Frames that arrive before the meeting is confirmed to exist. Held, not
   * dropped: the web app sends its backlog the moment a reconnect opens,
   * without waiting for "ready", and that backlog is audio nobody can record
   * again. Written in order once the meeting is known; thrown away, with the
   * connection, if it is not -- so no audio.pcm is ever created for an id that
   * was never a meeting.
   */
  let confirmed = false;
  /**
   * Set when the socket closes. Held frames can still be written after that --
   * the audio is kept -- but nobody is there to read live text, so none is paid
   * for.
   */
  let socketClosed = false;
  let early: Buffer[] = [];
  let earlyBytes = 0;
  /** A minute of reconnect backlog is ~2 MB; the check takes milliseconds. */
  const MAX_EARLY_BYTES = 32 * 1024 * 1024;

  store
    .readMeta(meetingId)
    .then((meta) => {
      // Only a microphone meeting that is being recorded takes audio. An
      // upload's audio.pcm is the converted file, priced and agreed to as it
      // is, and a finished meeting's recording is finished. `setup` too: the
      // web app opens the socket, and starts sending, before it calls /start.
      if (meta.source === 'upload' || !RECORDING_STATUSES.has(meta.status)) {
        early = [];
        ws.close(1008, 'meeting is not recording');
        return;
      }
      confirmed = true;
      const backlog = early;
      early = [];
      earlyBytes = 0;
      for (const frame of backlog) handleFrame(frame);
      send({ type: 'ready', meetingId });
    })
    .catch(() => {
      early = [];
      ws.close(1008, 'unknown meeting');
    });

  ws.on('message', (data: Buffer, isBinary: boolean) => {
    if (!isBinary) return; // Control frames reserved for future use.
    if (confirmed) return handleFrame(data);
    earlyBytes += data.length;
    if (earlyBytes > MAX_EARLY_BYTES) {
      ws.close(1013, 'meeting not confirmed');
      return;
    }
    early.push(data);
  });

  /** Called in arrival order; appendPcm queues the write before any await. */
  function handleFrame(data: Buffer): void {
    void (async () => {
      try {
        await store.appendPcm(meetingId, data);
        if (socketClosed) return;
        live.hold(data);

        const seconds = await store.recordedSeconds(meetingId);
        send({ type: 'chunk_ack', index: live.chunkIndex, seconds });
        live.reached(seconds);
      } catch (err) {
        console.error('[ws] failed to persist audio chunk:', err);
        send({ type: 'error', message: 'Failed to save audio' });
      }
    })();
  }

  ws.on('close', () => {
    socketClosed = true;
    // Nothing to salvage from the audio: every frame was written to disk the
    // moment it arrived. The held audio and the live chunk waiting its turn
    // only lead to live text, which is disposable -- the real transcript comes
    // from the file -- and nobody is left to read it. Closing them also means a
    // reconnect's new session never runs alongside this one's backlog. But
    // flush the trailing summary block so the last stretch of the meeting is
    // not missing from the scrollback.
    live.close();
    void store
      .recordedSeconds(meetingId)
      .then((seconds) => live.flushDigest(seconds))
      .catch(() => {});
  });
});

/** A body too large, or not JSON, answered as JSON like every other API error. */
app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  const type = (err as { type?: unknown } | null)?.type;
  if (type === 'entity.too.large') {
    return res.status(413).json({ error: 'The request is too large.' });
  }
  if (type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'The request is not valid JSON.' });
  }
  next(err);
});

/* ------------------------------------------------------------- statics --- */

const here = path.dirname(fileURLToPath(import.meta.url));
const webDist = path.resolve(here, '../../web/dist');

if (fs.existsSync(webDist)) {
  app.use(express.static(webDist));
  app.get(/^\/(?!api|ws).*/, (_req, res) => {
    res.sendFile(path.join(webDist, 'index.html'));
  });
}

/* ---------------------------------------------------------------- boot --- */

function toStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((v) => String(v).trim()).filter(Boolean);
  }
  if (typeof value === 'string') {
    return value
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function localTime(): string {
  return new Date().toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
  });
}

fs.mkdirSync(path.join(config.dataDir, 'meetings'), { recursive: true });

// Cloud Run reclaims the instance -- and its disk -- whenever traffic stops, so
// past meetings are restored from Cloud Storage before anything else. Then pick
// up any pipeline a previous instance was killed in the middle of, rather than
// leaving a meeting stuck reporting progress nothing is making.
//
// The restore is a named promise because GET /api/meetings awaits it: the
// server starts taking requests immediately, and for the few seconds the index
// is still streaming out of the bucket, serving the list would show it empty --
// which reads as "all my meetings are gone" to anyone opening the app right
// after a deploy.
const indexRestored: Promise<void> = (async () => {
  try {
    if (gcs.enabled()) {
      const started = Date.now();
      const restored = await gcs.restoreIndex(store.meetingsRoot());
      if (restored > 0) {
        console.log(
          `[boot] restored ${restored} meeting(s) into the index in ${Date.now() - started}ms`,
        );
      }
    }
  } catch (err) {
    console.warn('[boot] archive restore failed:', err);
  }
})();

// The stall scan stays off the request path: resuming a transcription can run
// for minutes, and the meeting list should not wait on that.
void indexRestored.then(async () => {
  try {
    // One at a time. Each stalled meeting can allocate a large buffer and a
    // model call, and starting all of them at once on a cold instance is how a
    // memory-capped container dies at boot -- which creates more stalled
    // meetings on the next start.
    for (const meeting of await store.listMeetings()) {
      await resumeIfStalled(meeting);
    }
  } catch (err) {
    console.warn('[boot] stall scan failed:', err);
  }
});

// Uploads abandoned part way, or converted and never confirmed: their files
// are cleared once untouched for UPLOAD_ABANDON_HOURS (see upload.ts). After
// the index restore, then hourly.
const sweepUploads = () => uploads.sweep().catch((err) => console.warn('[sweep] failed:', err));
void indexRestored.then(sweepUploads);
if (config.uploadAbandonHours > 0) setInterval(() => void sweepUploads(), 60 * 60 * 1000).unref();

server.listen(config.port, () => {
  console.log(`minutes server on :${config.port}`);
  console.log(`  project        ${config.projectId} (${config.location})`);
  console.log(`  models         ${JSON.stringify(config.models)}`);
  console.log(
    `  transcription  ${config.gcsBucket ? `single pass via gs://${config.gcsBucket}` : 'segmented (set GCS_BUCKET for single pass)'}`,
  );
  console.log(`  data           ${config.dataDir}`);
});

// Do not lose a recording because a request threw somewhere unexpected.
process.on('unhandledRejection', (reason) => {
  console.error('[fatal] unhandled rejection:', reason);
});

// A meeting in progress is unrepeatable. Staying up with a logged error beats
// dying and taking the recording with us.
process.on('uncaughtException', (err) => {
  console.error('[fatal] uncaught exception:', err);
});

const shutdown = () => {
  console.log('shutting down');
  // Settlements still queued would otherwise leave their full reservations
  // counted as spent.
  const flushed = flushLedger();
  server.close(() => void flushed.finally(() => process.exit(0)));
  setTimeout(() => process.exit(0), 5_000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

export type MeetingResponse = MeetingMeta;
