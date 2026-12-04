import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AUDIO, bytesPerSecond, config } from './config.js';

/**
 * ffprobe and ffmpeg, for recordings people upload.
 *
 * An uploaded file is the one input here that is entirely someone else's
 * bytes, handed to a large C program that understands hundreds of formats --
 * including several that exist to point at other files or URLs (playlists,
 * concat lists). So the programs are run without a shell, with an argument
 * list built here; may read only local files; may use only the demuxers of the
 * ordinary audio and video containers below, named explicitly rather than
 * guessed again; never read stdin; and are killed if they run too long or
 * write too much. The uploaded file's name never reaches them: the file is
 * always upload.src in the meeting's folder.
 */

export const FFMPEG_MISSING =
  'ffmpeg is not installed on the server, so recordings cannot be converted.';

/** ffprobe or ffmpeg is not on this server. */
export class FfmpegMissing extends Error {
  constructor() {
    super(FFMPEG_MISSING);
  }
}

/** A file that is not a recording this app takes. The message is for the person who sent it. */
export class UnsupportedRecording extends Error {}

/**
 * ffmpeg decoded more audio than UPLOAD_MAX_SECONDS. Refused, never cut: a
 * recording silently missing its end would be minuted as if that were all.
 */
export class RecordingTooLong extends Error {}

/** What the person who uploaded a recording that is too long is told. */
export const tooLongMessage = (seconds?: number): string =>
  (seconds === undefined
    ? 'This recording is longer than '
    : `This recording is ${formatLength(seconds)} long, longer than `) +
  `${formatLength(config.upload.maxSeconds)}, the most the app takes.`;

/**
 * The containers accepted, as ffprobe names them, and the demuxer ffmpeg is
 * then told to use. Anything else is refused, playlists and concat lists among
 * them.
 */
const ACCEPTED: Record<string, string> = {
  'mov,mp4,m4a,3gp,3g2,mj2': 'mov',
  mp3: 'mp3',
  wav: 'wav',
  ogg: 'ogg',
  'matroska,webm': 'matroska',
  flac: 'flac',
  aac: 'aac',
};

/**
 * Handed to both programs as -format_whitelist, so a file that probes as
 * anything else (an HLS playlist that would open the files it lists, say) is
 * refused before its demuxer runs, not after.
 */
const DEMUXERS = [...new Set(Object.values(ACCEPTED))].join(',');

const NOT_ACCEPTED =
  'This file is not a recording the app can use. Use an audio or video file: ' +
  'm4a, mp4, mp3, wav, aac, ogg, webm or flac.';

/** ffprobe reads only the start of the file and its index. */
const PROBE_TIMEOUT_MS = 30_000;

/** Reading every packet of a large file without decoding it is seconds, not minutes. */
const SCAN_TIMEOUT_MS = 120_000;

/**
 * Printed by ffprobe when a container has no length of its own and it guessed
 * one from the bitrate -- a VBR mp3 without a Xing header, or raw AAC. Such a
 * guess was a third of the real length in testing.
 */
const GUESSED_LENGTH = /Estimating duration from bitrate/i;

/** ffprobe's JSON for one file is a few kilobytes; anything near this is not. */
const PROBE_OUTPUT_LIMIT = 1024 * 1024;

/**
 * Largest picture either program may decode, in pixels: 4096 x 4096. A file
 * can carry pictures as well as sound -- an mp3's cover art -- and a decoder
 * allocates for whatever size the file claims. A 1.7 MB mp3 with a
 * 15000 x 15000 PNG cover took each program to about 1.8 GB. Over this the
 * picture is refused; the audio still converts.
 */
const MAX_PIXELS = String(4096 * 4096);

/**
 * prlimit, from util-linux, which node:22-slim has: caps the address space of
 * the program it starts, then becomes that program (same pid, so a kill still
 * reaches it). Looked up once; without it the programs run uncapped.
 */
let prlimitPath: string | null | undefined;
function prlimit(): string | null {
  if (prlimitPath !== undefined) return prlimitPath;
  prlimitPath = null;
  for (const folder of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(folder, 'prlimit');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      prlimitPath = candidate;
      break;
    } catch {
      /* not here */
    }
  }
  if (!prlimitPath) console.warn('[upload] prlimit not found: ffmpeg and ffprobe run without a memory cap');
  return prlimitPath;
}

/**
 * prlimit could not set the cap -- the process already has a lower hard limit
 * than the cap asks for (raising one needs privileges). That limit already
 * bounds the programs, so they run without prlimit from then on.
 */
const CAP_REFUSED = /failed to set the AS resource limit/i;

/** prlimit's exit status when it could not start the program it was given. */
const NOT_STARTED = new Set([126, 127]);

/** Kept for the server log only: it names paths, so it never reaches a client. */
const STDERR_KEPT = 4_096;

/** Names a file in this folder, never a protocol or another file. */
const fileUrl = (file: string) => `file:${path.resolve(file)}`;

interface Finished {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
  /** Whether the program said at any point that it ran out of memory. */
  outOfMemory: boolean;
}

/**
 * Run a program with an argument list, stdin closed, killed after `timeoutMs`.
 * stdout goes to `stdout`, which may fail the run by throwing.
 */
function run(
  bin: string,
  args: string[],
  timeoutMs: number,
  stdout: (child: ReturnType<typeof spawn>) => Promise<void>,
): Promise<Finished & { timedOut: boolean }> {
  const limit = config.upload.memoryLimitBytes;
  const capper = limit > 0 ? prlimit() : null;
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = capper
        ? spawn(capper, [`--as=${limit}`, '--', bin, ...args], { stdio: ['ignore', 'pipe', 'pipe'], shell: false })
        : spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    } catch (err) {
      reject((err as NodeJS.ErrnoException).code === 'ENOENT' ? new FfmpegMissing() : err);
      return;
    }
    let stderr = '';
    let outOfMemory = false;
    let timedOut = false;
    let failed: unknown;
    child.stderr!.on('data', (d: Buffer) => {
      const text = d.toString('utf8');
      // Tested as it arrives, with the end of what came before in case the
      // message is split: only the last few kilobytes are kept, and the
      // message can be long gone by the end of a noisy run.
      if (!outOfMemory && OUT_OF_MEMORY.test(stderr.slice(-200) + text)) outOfMemory = true;
      stderr = (stderr + text).slice(-STDERR_KEPT);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    const output = stdout(child).catch((err) => {
      failed = err;
      child.kill('SIGKILL');
    });
    child.on('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      // After the output has settled, so a caller removing a half-written file
      // does not race the stream still creating it.
      void output.then(() => reject(err.code === 'ENOENT' ? new FfmpegMissing() : err));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      void output.then(() => {
        if (failed !== undefined) reject(failed);
        // Through prlimit a missing program is an exit status, not ENOENT.
        else if (capper && code !== null && NOT_STARTED.has(code) && /failed to execute/.test(stderr)) {
          reject(new FfmpegMissing());
        } else if (capper && code === 1 && CAP_REFUSED.test(stderr)) {
          // The program never started, so nothing was written: run it again.
          console.warn(
            `[upload] prlimit could not set a ${limit}-byte cap (a lower hard limit is already set, ` +
              'which bounds ffmpeg instead); running ffmpeg and ffprobe without prlimit',
          );
          prlimitPath = null;
          run(bin, args, timeoutMs, stdout).then(resolve, reject);
        } else resolve({ code, signal, stderr, timedOut, outOfMemory });
      });
    });
  });
}

export interface Probe {
  /** The demuxer to name with -f. */
  demuxer: string;
  /**
   * The length, when it can be read without decoding: from the container, or
   * from its packets when the container has none or only guessed one. Not what
   * anything is priced on -- that is the converted audio's length -- but enough
   * to refuse a file that is clearly too long before converting it, and to
   * show how far a conversion has got.
   */
  durationSeconds?: number;
}

/**
 * Check an uploaded file before anything is spent on it: an accepted container,
 * at least one audio stream, and, where its length can be read, a second to
 * UPLOAD_MAX_SECONDS. A length that cannot be read is not a refusal: a webm
 * recorded in a browser has none until it is decoded.
 * Throws UnsupportedRecording with a reason for the person, or FfmpegMissing.
 */
export async function probe(file: string): Promise<Probe> {
  let json = '';
  const result = await run(
    config.upload.ffprobePath,
    [
      // Warnings, for the one that says the length was guessed.
      '-v', 'warning',
      '-protocol_whitelist', 'file',
      '-format_whitelist', DEMUXERS,
      '-max_pixels', MAX_PIXELS,
      '-show_entries', 'format=format_name,duration:stream=codec_type,duration',
      '-of', 'json',
      fileUrl(file),
    ],
    PROBE_TIMEOUT_MS,
    async (child) => {
      for await (const chunk of child.stdout!) {
        json += (chunk as Buffer).toString('utf8');
        if (json.length > PROBE_OUTPUT_LIMIT) throw new UnsupportedRecording(NOT_ACCEPTED);
      }
    },
  );
  if (result.timedOut || result.code !== 0) {
    console.warn(
      `[upload] ffprobe refused a file (${result.timedOut ? 'timed out' : `exit ${result.code}`}): ` +
        result.stderr.trim(),
    );
    throw new UnsupportedRecording(NOT_ACCEPTED);
  }

  let parsed: {
    format?: { format_name?: unknown; duration?: unknown };
    streams?: Array<{ codec_type?: unknown; duration?: unknown }>;
  };
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new UnsupportedRecording(NOT_ACCEPTED);
  }

  const formatName = String(parsed.format?.format_name ?? '');
  const demuxer = Object.hasOwn(ACCEPTED, formatName) ? ACCEPTED[formatName] : undefined;
  if (!demuxer) throw new UnsupportedRecording(NOT_ACCEPTED);

  const audio = (parsed.streams ?? []).filter((s) => s.codec_type === 'audio');
  if (audio.length === 0) {
    throw new UnsupportedRecording('This file has no sound in it, so there is nothing to transcribe.');
  }

  // The container's length, or failing that the longest audio stream's --
  // unless there is none, or it was guessed, when the packets say.
  const stated = [parsed.format?.duration, ...audio.map((s) => s.duration)]
    .map((d) => Number(d))
    .find((d) => Number.isFinite(d) && d > 0);
  const durationSeconds =
    stated === undefined || GUESSED_LENGTH.test(result.stderr) ? await packetLength(file, demuxer) : stated;

  if (durationSeconds !== undefined && durationSeconds < 1) {
    throw new UnsupportedRecording('This recording is shorter than a second.');
  }
  if (durationSeconds !== undefined && durationSeconds > config.upload.maxSeconds) {
    throw new UnsupportedRecording(tooLongMessage(durationSeconds));
  }
  return { demuxer, durationSeconds };
}

/**
 * The length of the first audio stream from the timestamps of its packets:
 * the whole file is read, but nothing is decoded. Undefined if that does not
 * give one; the conversion measures it anyway.
 */
async function packetLength(file: string, demuxer: string): Promise<number | undefined> {
  let end = 0;
  let partial = '';
  const take = (line: string) => {
    // "pts_time,duration_time", either of which can be N/A.
    const [pts, duration] = line.split(',').map(Number);
    if (pts === undefined || !Number.isFinite(pts)) return;
    end = Math.max(end, pts + (duration !== undefined && Number.isFinite(duration) ? duration : 0));
  };
  try {
    const result = await run(
      config.upload.ffprobePath,
      [
        '-v', 'error',
        '-protocol_whitelist', 'file',
        '-format_whitelist', DEMUXERS,
        '-max_pixels', MAX_PIXELS,
        '-f', demuxer,
        '-select_streams', 'a:0',
        '-show_entries', 'packet=pts_time,duration_time',
        '-of', 'csv=p=0',
        fileUrl(file),
      ],
      SCAN_TIMEOUT_MS,
      async (child) => {
        // A line at a time: a long recording has hundreds of thousands.
        for await (const chunk of child.stdout!) {
          const lines = (partial + (chunk as Buffer).toString('utf8')).split('\n');
          partial = lines.pop() ?? '';
          if (partial.length > 4_096) throw new Error('ffprobe printed a line with no end');
          lines.forEach(take);
        }
        take(partial);
      },
    );
    if (result.timedOut || result.code !== 0) return undefined;
  } catch (err) {
    if (err instanceof FfmpegMissing) throw err;
    return undefined;
  }
  return end > 0 ? end : undefined;
}

/**
 * Convert an uploaded file into the microphone's format -- raw 16 kHz mono
 * s16le -- at `dest`, through a temporary file renamed into place, so `dest`
 * is either absent, the old file, or complete.
 *
 * The time limit grows with the recording; the size cap is the longest
 * recording accepted, so a file that decodes to more than that is refused
 * (RecordingTooLong) rather than filling the disk -- or being cut short.
 */
export async function toPcm(
  file: string,
  found: Probe,
  dest: string,
  onProgress?: (seconds: number) => void,
): Promise<{ bytes: number }> {
  // Checked again here: the demuxer is passed to ffmpeg as an argument.
  if (!Object.values(ACCEPTED).includes(found.demuxer)) throw new UnsupportedRecording(NOT_ACCEPTED);
  const maxBytes = Math.ceil(config.upload.maxSeconds) * bytesPerSecond;
  // Decoding runs at many times real time; this allows for a slow, shared CPU.
  // A length not known yet is taken as the longest accepted.
  const timeoutMs = 120_000 + (found.durationSeconds ?? config.upload.maxSeconds) * 100;
  const tmp = `${dest}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;

  let written = 0;
  try {
    const result = await run(
      config.upload.ffmpegPath,
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel', 'error',
        // Input options: local files only, these demuxers only, this one.
        '-protocol_whitelist', 'file',
        '-format_whitelist', DEMUXERS,
        '-max_pixels', MAX_PIXELS,
        // One decoder thread. Under the address-space cap, a decoder with a
        // thread per core (FLAC, on a 16-core machine) failed to allocate
        // frames, dropped them and still exited 0: audio silently missing.
        '-threads', '1',
        '-f', found.demuxer,
        '-i', fileUrl(file),
        // Output: the first audio stream, as the microphone sends it.
        '-map', '0:a:0',
        '-vn', '-sn', '-dn',
        '-ac', String(AUDIO.channels),
        '-ar', String(AUDIO.sampleRate),
        '-c:a', 'pcm_s16le',
        // No -t: a recording longer than the limit is refused below, not cut.
        '-f', 's16le',
        'pipe:1',
      ],
      timeoutMs,
      (child) =>
        pipeline(
          child.stdout!,
          new Transform({
            transform(chunk: Buffer, _enc, done) {
              written += chunk.length;
              if (written > maxBytes) {
                done(new RecordingTooLong(`ffmpeg wrote more than ${maxBytes} bytes`));
                return;
              }
              onProgress?.(written / bytesPerSecond);
              done(null, chunk);
            },
          }),
          fs.createWriteStream(tmp),
        ),
    );
    if (result.timedOut) throw new Error(`ffmpeg did not finish within ${Math.round(timeoutMs / 1000)}s`);
    if (result.code !== 0) {
      throw new Error(`ffmpeg failed (exit ${result.code ?? result.signal}): ${result.stderr.trim()}`);
    }
    // A decoder that runs out of memory drops frames and carries on, so exit 0
    // is not enough: audio missing from the middle would be priced and
    // processed as if it were the whole recording.
    if (result.outOfMemory) {
      throw new Error(`ffmpeg ran out of memory while decoding: ${result.stderr.trim()}`);
    }
    if (written < bytesPerSecond) {
      throw new UnsupportedRecording('This recording has less than a second of sound in it.');
    }
    await fsp.rename(tmp, dest);
    return { bytes: written };
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

const OUT_OF_MEMORY = /Cannot allocate memory|get_buffer\(\) failed/;

function formatLength(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}
