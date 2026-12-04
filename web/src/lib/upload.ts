import { api, ApiError } from './api';
import type { MeetingMeta } from '../types';

/** The server takes at most 8 MiB per request (UPLOAD_CHUNK_BYTES). */
export const UPLOAD_SLICE_BYTES = 8 * 1024 * 1024;

/** Each piece is tried once, then again up to this many times. */
const RETRIES = 3;
const BACKOFF_MS = [1_000, 3_000, 6_000];

/** What the file picker accepts. The server checks the file itself. */
export const AUDIO_ACCEPT = 'audio/*,.m4a,.mp3,.wav,.aac,.ogg,.webm,.flac';

/** The server keeps 200 characters of the name; there is no point sending more. */
const uploadName = (file: File) => (file.name || 'recording').slice(0, 200);

export interface SendFileOptions {
  /** Where the server's copy has got to; 0 for a new upload. */
  from: number;
  onProgress: (sentBytes: number) => void;
  signal?: AbortSignal;
}

/**
 * Send a file in 8 MiB pieces, each tried up to four times in all. A 409 with
 * `receivedBytes` means the server is somewhere else in the file (a piece that
 * landed although its answer was lost, or another tab): carry on from there.
 * Resolves once the server holds every byte. Throws on anything else.
 */
export async function sendFile(
  meetingId: string,
  file: File,
  { from, onProgress, signal }: SendFileOptions,
): Promise<void> {
  const total = file.size;
  const name = uploadName(file);
  let offset = from;
  onProgress(offset);

  while (offset < total) {
    const piece = file.slice(offset, Math.min(offset + UPLOAD_SLICE_BYTES, total));
    let attempt = 0;

    for (;;) {
      signal?.throwIfAborted();
      try {
        const answer = await api.uploadChunk(meetingId, offset, total, name, piece, signal);
        offset = checkedOffset(answer.receivedBytes, total);
        break;
      } catch (err) {
        if (isAbort(err)) throw err;
        if (
          err instanceof ApiError &&
          err.status === 409 &&
          err.receivedBytes !== undefined &&
          err.receivedBytes !== offset
        ) {
          offset = checkedOffset(err.receivedBytes, total);
          break;
        }
        // A refusal the server means (wrong state, too big, a different file)
        // will not change on a second try. Timeouts and server errors might.
        if (err instanceof ApiError && !retryable(err.status)) throw err;
        if (attempt >= RETRIES) throw err;
        await wait(BACKOFF_MS[attempt] ?? 6_000, signal);
        attempt += 1;
      }
    }

    onProgress(offset);
  }
}

/**
 * Ask the server to check the finished file and convert it. Resolves with the
 * meeting, normally in `converting`. A 409 can mean finish has already been
 * asked (a second tab, or a double run in development): if the meeting has
 * moved on from setup, that is the answer. Any other refusal is passed on; a
 * 409 for a file that has not all arrived carries `receivedBytes`.
 */
export async function finishUpload(meetingId: string): Promise<MeetingMeta> {
  try {
    return await api.finishUpload(meetingId);
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) {
      const now = await api.getMeeting(meetingId).catch(() => null);
      if (now && now.meta.status !== 'setup') return now.meta;
    }
    throw err;
  }
}

function retryable(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/** The server's count must be inside the file, or the loop could never end. */
function checkedOffset(received: number, total: number): number {
  if (!Number.isFinite(received) || received < 0 || received > total) {
    throw new Error('The server reported an upload position outside the file.');
  }
  return received;
}

function isAbort(err: unknown): boolean {
  return (err as { name?: string })?.name === 'AbortError';
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(done, ms);
    function done() {
      signal?.removeEventListener('abort', abort);
      resolve();
    }
    function abort() {
      window.clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    }
    signal?.addEventListener('abort', abort, { once: true });
  });
}

/** "12.3 MB". Decimal megabytes, as phones show file sizes. */
export function formatMb(bytes: number): string {
  if (bytes > 0 && bytes < 100_000) return `${Math.max(1, Math.round(bytes / 1000))} KB`;
  const mb = bytes / 1_000_000;
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

/** "1 h 23 min", "45 min", "40 sec". */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 60) return `${Math.round(seconds)} sec`;
  const minutes = Math.round(seconds / 60);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? `${h} h${m ? ` ${m} min` : ''}` : `${m} min`;
}
