import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';

import { config, liveChunkBytes } from './config.js';
import * as store from './store.js';
import * as gcs from './gcs.js';
import { transcribeChunk } from './pipeline/live.js';
import { buildDigest } from './pipeline/digest.js';
import { checkRollCall } from './pipeline/rollcall.js';
import { buildTranscript } from './pipeline/transcribe.js';
import { applySpeakerNames, identifySpeakers } from './pipeline/identify.js';
import { draftMinutes, renderMarkdown } from './pipeline/minutes.js';
import { renderDocx } from './pipeline/docx.js';
import { pcmDurationSeconds, pcmToWav, secondsToByteOffset } from './wav.js';
import { firstCallCeiling, worstCaseToFinish } from './estimate.js';
import { toUsd } from './pricing.js';
import {
  flushLedger,
  ledger,
  meetingUsage,
  monthUsage,
  remainingByLimit,
  SpendLimitError,
} from './spend.js';
import type {
  FailedReason,
  FailedStage,
  MeetingMeta,
  MeetingStatus,
  RedraftOffer,
  RetryOffer,
  SpendBlock,
  ServerEvent,
  SpeakerIdentification,
  SpendScope,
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

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response) => {
    fn(req, res).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      const status =
        err instanceof WrongStatus || err instanceof Busy || err instanceof TooManyRuns
          ? 409
          : err instanceof store.BadMeetingId || err instanceof BadInput
            ? 400
            : (err as NodeJS.ErrnoException)?.code === 'ENOENT'
              ? 404
              : 500;
      if (status === 500) console.error(`[api] ${req.method} ${req.path} failed:`, err);
      if (!res.headersSent) {
        res.status(status).json({
          error: status === 404 ? 'Meeting not found' : message,
        });
      }
    });
  };

/**
 * Reject a lifecycle action that does not make sense for the meeting's current
 * state. Without this, an ordinary retry from a stale tab can push a finished
 * meeting back into the pipeline -- and since the audio is gone by then,
 * transcription throws "No audio was recorded" and a meeting with perfectly
 * good minutes ends up displaying as failed.
 */
class WrongStatus extends Error {
  readonly status = 409;
  constructor(action: string, actual: MeetingMeta['status'], allowed: readonly string[]) {
    super(
      `Cannot ${action} a meeting that is "${actual}" — only ${allowed.join(' or ')}.`,
    );
  }
}

class Busy extends Error {
  readonly status = 409;
  constructor(
    message = 'This meeting is already being processed. Wait for that to finish.',
  ) {
    super(message);
  }
}

class TooManyRuns extends Error {
  readonly status = 409;
  constructor() {
    super(
      `${config.run.maxConcurrent} meetings are already being processed on this server. ` +
        'Wait for one of them to finish, then start this one again.',
    );
  }
}

/** A request that asks for something this server will not take. */
class BadInput extends Error {
  readonly status = 400;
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

function requireStatus(
  meta: MeetingMeta,
  action: string,
  allowed: readonly MeetingMeta['status'][],
): void {
  if (!allowed.includes(meta.status)) throw new WrongStatus(action, meta.status, allowed);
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
    res.json(await store.listMeetings());
  }),
);

app.post(
  '/api/meetings',
  wrap(async (req, res) => {
    const b = req.body ?? {};
    const meta = await store.createMeeting({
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
    if (gcs.enabled()) {
      await gcs
        .restoreMeeting(id, store.meetingDir(id))
        .catch((err) => console.warn(`[archive] restore failed for ${id}:`, err));
    }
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
    requireStatus(await store.readMeta(req.params.id!), 'start', ['setup']);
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
    requireStatus(await store.readMeta(id), 'end the roll call of', ['roll_call']);
    const meta = await store.patchMeta(id, {
      status: 'recording',
      rollCallEndedAt: await store.recordedSeconds(id),
    });
    res.json(meta);
  }),
);

/**
 * Pause. The client releases the microphone, so the phone's recording
 * indicator goes out and the room can see it has stopped -- which matters more
 * than the tokens saved during a coffee break or an off-the-record aside.
 */
app.post(
  '/api/meetings/:id/pause',
  wrap(async (req, res) => {
    const id = req.params.id!;
    const meta = await store.readMeta(id);
    requireStatus(meta, 'pause', ['recording', 'roll_call']);
    const at = await store.recordedSeconds(id);
    const updated = await store.patchMeta(id, {
      status: 'paused',
      pauses: [...(meta.pauses ?? []), { at }],
    });
    res.json(updated);
  }),
);

app.post(
  '/api/meetings/:id/resume',
  wrap(async (req, res) => {
    requireStatus(await store.readMeta(req.params.id!), 'resume', ['paused']);
    const meta = await store.patchMeta(req.params.id!, { status: 'recording' });
    res.json(meta);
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

      const merged: SpeakerIdentification[] = existing.map((s) => {
        const patch = incoming.find(
          (i: { speakerId?: string }) => i?.speakerId === s.speakerId,
        );
        if (!patch) return s;
        const name = typeof patch.name === 'string' ? patch.name.trim() : '';
        // Names go into every line of the transcript the minutes are drafted from.
        if (name.length > LIMITS.field || (typeof patch.role === 'string' && patch.role.trim().length > LIMITS.field)) {
          throw new BadInput(`A speaker's name or role is longer than ${LIMITS.field} characters.`);
        }
        return {
          ...s,
          name: name.length ? name : null,
          role: typeof patch.role === 'string' && patch.role.trim() ? patch.role.trim() : s.role,
          // A human typed it, so it is no longer a guess.
          confidence: name.length && name !== s.name ? 'high' : s.confidence,
        };
      });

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
    await startRun(id, async () => {
      // Deciding what is already done needs everything that was done.
      await restoreStrict(id);
      const meta = await store.readMeta(id);
      requireStatus(meta, 'retry', ['failed']);
      await notRunningElsewhere(id);
      await store.closePcm(id);
      const plan = await retryPlan(meta);
      if (!plan.possible) {
        res.status(409).json({ error: plan.reason ?? NO_RECORDING });
        return undefined;
      }
      const updated = await store.patchMeta(id, {
        ...userRun(),
        status: plan.from,
        progress: {
          transcribing: 'Transcribing the recording again',
          identifying: 'Identifying who said what',
          drafting: 'Drafting minutes',
        }[plan.from],
      });
      await archive(id);
      res.json(updated);
      return plan.from === 'drafting'
        ? () => runDrafting(id)
        : () => runTranscription(id, { reuseTranscript: plan.from === 'identifying' });
    });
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
    const text = transcript
      .map((s) => `[${formatTimestamp(s.start)}] ${s.speaker}: ${s.text}`)
      .join('\n');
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

app.delete(
  '/api/meetings/:id',
  wrap(async (req, res) => {
    const id = req.params.id!;
    await store.deleteMeeting(id);
    await gcs.deleteAudio(id).catch(() => {});
    res.json({ ok: true });
  }),
);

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

const NO_RECORDING =
  'The recording is no longer available, so this meeting cannot be re-processed.';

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
 */
async function startRun(
  id: string,
  prepare: () => Promise<(() => Promise<void>) | undefined>,
  { queue = false }: { queue?: boolean } = {},
): Promise<void> {
  if (!claim(id)) throw new Busy();
  const slot = !queue && tryTakeSlot();
  if (!queue && !slot) {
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
  if (!gcs.enabled()) return Promise.resolve();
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
      lastError = err;
    }
  }
  console.warn(`[archive] could not archive ${id}:`, lastError);
}

/** The heartbeat: meta.json alone, in the same queue as full archives. */
function archiveMetaOnly(id: string): Promise<void> {
  if (!gcs.enabled()) return Promise.resolve();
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
    throw new Error(SAVED_WORK_UNAVAILABLE);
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

/**
 * The ceiling for a run, and whether a limit leaves no room to start it.
 *
 * The ceiling is capped by the meeting and month limits only. Today's is not a
 * cap on a run: one started before 00:00 UTC is checked against the next day's
 * allowance after it. It decides only whether the first call fits now.
 */
async function priceRun(
  meta: MeetingMeta,
  from: FailedStage,
  seconds: number | null,
  saved: { transcript: Awaited<ReturnType<typeof store.readTranscript>>; speakers: SpeakerIdentification[] },
): Promise<{ maxUsd: number; blockedBy: SpendBlock | null }> {
  const at = ledger().now();
  const worst =
    seconds === null && from === 'transcribing'
      ? Number.POSITIVE_INFINITY
      : worstCaseToFinish(from, meta, seconds ?? 0, saved, at);
  // An unknown length is priced as none here: this only decides whether to offer
  // the run, and the run reserves the real length before its first call.
  const first = firstCallCeiling(from, meta, seconds ?? 0, saved, at);
  const left = await remainingByLimit(meta.id).catch(() => null);
  if (!left) {
    // Unreadable ledger: the run would be refused at its first call anyway.
    return { maxUsd: toUsd(Math.min(worst, Math.round(config.spend.meetingUsd * 1e9))), blockedBy: null };
  }
  const blockedBy: SpendBlock | null =
    left.month < first ? 'month' : left.day < first ? 'day' : left.meeting < first ? 'meeting' : null;
  return { maxUsd: toUsd(Math.min(worst, left.meeting, left.month)), blockedBy };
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
  if (!STAGE_OF_STATUS[seen.status] || !claim(seen.id)) return;
  const id = seen.id;
  let slot = false;
  try {
    await takeSlot();
    slot = true;
    // Read again under the claim and the slot: the copy passed in can predate a
    // run that has finished since.
    const meta = await store.readMeta(id);
    if (!STAGE_OF_STATUS[meta.status]) return;

    // The stage comes from the decision, not from this copy: with a bucket it is
    // the archived one, which may be further on.
    const decision = await resumeDecision(meta);
    if (decision.action === 'leave') return;
    const { stage } = decision;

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
     */
    const uncertain = speakers.filter((sp) => !sp.name || sp.confidence === 'low');

    if (uncertain.length === 0 && speakers.length > 0) {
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
      uncertain.length === 1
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
    const named = applySpeakerNames(raw ?? [], speakers ?? []);

    const minutes = await draftMinutes(meta, named, speakers ?? []);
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
  let rollCallText: string[] = [];
  let rollCallChecking = false;
  let rollCallDone = false;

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
      const updated = await store.patchMeta(meetingId, {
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
      void updated;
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
  let digestHeadings: string[] = [];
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
    .then(() => {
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
        pending.push(data);
        pendingBytes += data.length;

        const seconds = await store.recordedSeconds(meetingId);
        send({ type: 'chunk_ack', index: chunkIndex, seconds });

        if (!rollCallDone && seconds >= config.rollCall.maxSeconds) {
          void maybeEndRollCall(seconds);
        }

        if (pendingBytes < liveChunkBytes(seconds)) return;

        const chunk = Buffer.concat(pending);
        const endsAt = seconds;
        const startsAt = Math.max(0, endsAt - pcmDurationSeconds(chunk.length));
        const index = chunkIndex++;
        pending = [];
        pendingBytes = 0;

        liveQueue = liveQueue.then(async () => {
          try {
            const text = await transcribeChunk(chunk, tail, meetingId);
            if (!text) return;
            tail = text.slice(-240);
            await store.appendLive(meetingId, { start: startsAt, end: endsAt, text });
            send({ type: 'live', start: startsAt, end: endsAt, text });

            rollCallText.push(text);
            void maybeEndRollCall(endsAt);

            digestBuffer.push(text);
            void maybeDigest(endsAt);
          } catch (err) {
            // A failed live chunk is cosmetic -- the audio is already safe on
            // disk and the real transcript is built from that at the end.
            if (!reportLimit(err)) console.warn(`[live] chunk ${index} failed:`, err);
          }
        });
      } catch (err) {
        console.error('[ws] failed to persist audio chunk:', err);
        send({ type: 'error', message: 'Failed to save audio' });
      }
    })();
  }

  ws.on('close', () => {
    socketClosed = true;
    // Nothing to salvage from the audio: every frame was written to disk the
    // moment it arrived. `pending` only buffers toward the next live
    // transcription, which is disposable -- the real transcript comes from the
    // file. But flush the trailing summary block so the last stretch of the
    // meeting is not missing from the scrollback.
    pending = [];
    pendingBytes = 0;
    void store
      .recordedSeconds(meetingId)
      .then((seconds) => maybeDigest(seconds, true))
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

function formatTimestamp(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const mm = m.toString().padStart(2, '0');
  const ss = s.toString().padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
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
