import type { Request, Response } from 'express';
import { config } from './config.js';
import * as store from './store.js';
import type { MeetingMeta } from './types.js';

/**
 * Errors a route throws to answer with a status, and the wrapper that turns
 * them into `{ error }` responses. Shared by index.ts and the upload routes.
 */

/** An answer with its own status, and any fields the client needs beside the message. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/**
 * Reject a lifecycle action that does not make sense for the meeting's current
 * state. Without this, an ordinary retry from a stale tab can push a finished
 * meeting back into the pipeline -- and since the audio is gone by then,
 * transcription throws "No audio was recorded" and a meeting with perfectly
 * good minutes ends up displaying as failed.
 */
export class WrongStatus extends Error {
  readonly status = 409;
  constructor(action: string, actual: MeetingMeta['status'], allowed: readonly string[]) {
    super(
      `Cannot ${action} a meeting that is "${actual}" — only ${allowed.join(' or ')}.`,
    );
  }
}

export class Busy extends Error {
  readonly status = 409;
  constructor(
    message = 'This meeting is already being processed. Wait for that to finish.',
  ) {
    super(message);
  }
}

export class TooManyRuns extends Error {
  readonly status = 409;
  constructor() {
    super(
      `${config.run.maxConcurrent} meetings are already being processed on this server. ` +
        'Wait for one of them to finish, then start this one again.',
    );
  }
}

/** A request that asks for something this server will not take. */
export class BadInput extends Error {
  readonly status = 400;
}

export const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response) => {
    fn(req, res).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      const status =
        err instanceof HttpError
          ? err.status
          : err instanceof WrongStatus || err instanceof Busy || err instanceof TooManyRuns
            ? 409
            : err instanceof store.BadMeetingId || err instanceof BadInput
              ? 400
              : (err as NodeJS.ErrnoException)?.code === 'ENOENT' || err instanceof store.MeetingDeleted
                ? 404
                : 500;
      if (status === 500) console.error(`[api] ${req.method} ${req.path} failed:`, err);
      if (!res.headersSent) {
        res.status(status).json({
          ...(err instanceof HttpError ? err.extra : {}),
          // Anything unexpected can name paths, buckets or the model's own
          // words: it stays in the log. Errors written for the person are
          // thrown with their own status.
          error:
            status === 404
              ? 'Meeting not found'
              : status === 500 && !(err instanceof HttpError)
                ? 'Something went wrong on the server. Try again; if it keeps happening, the server log says why.'
                : message,
        });
      }
    });
  };

export function requireStatus(
  meta: MeetingMeta,
  action: string,
  allowed: readonly MeetingMeta['status'][],
): void {
  if (!allowed.includes(meta.status)) throw new WrongStatus(action, meta.status, allowed);
}
