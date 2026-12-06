/**
 * The recording screen's words and sums for a pause (#27).
 *
 * Pure, and loaded by plain Node in web/scripts: imports carry their .ts
 * extension, and only erasable TypeScript is used.
 */
import { formatElapsed } from './time.ts';
import type { PauseReason } from '../types.ts';

/** 16 kHz mono 16-bit PCM. */
export const BYTES_PER_SECOND = 32_000;

/**
 * Seconds of audio captured, from the bytes passed on. This is the clock: time
 * spent paused, or with the mic taken, is not in the recording.
 */
export function secondsFromBytes(bytes: number): number {
  return bytes > 0 ? bytes / BYTES_PER_SECOND : 0;
}

/**
 * Causes that can clear by themselves. For these the recorder keeps the mic
 * (contract decision D1), so it sees the cause clear and can carry on alone.
 * The rest release the mic, as Pause does.
 */
export function keepsMic(reason: PauseReason): boolean {
  return reason === 'muted' || reason === 'suspended' || reason === 'interrupted';
}

/** The paused screen's headline for an automatic pause; null for the Pause button. */
export function pauseHeadline(reason: PauseReason): string | null {
  switch (reason) {
    case 'muted':
    case 'suspended':
    case 'interrupted':
      return 'Recording paused: the phone’s microphone was taken, probably by a call.';
    case 'ended':
      return 'Recording paused: the microphone stopped. Another app may have taken it, or a headset was disconnected.';
    case 'stalled':
      return 'Recording paused: no sound has reached the app for a few seconds.';
    case 'manual':
      return null;
  }
}

/** Under an automatic headline. */
export function savedUpToText(seconds: number): string {
  return `Everything up to ${formatElapsed(seconds)} is saved. Nothing is being recorded now.`;
}

/** The banner once an automatic pause has ended, given how long it lasted. */
export function continuedText(pausedMs: number): string {
  const minutes = Math.round(Math.max(0, pausedMs) / 60_000);
  return minutes < 1
    ? 'Recording continued. Less than a minute was not recorded.'
    : `Recording continued. About ${minutes} min were not recorded.`;
}

/** How many characters a pause id has (contract revision 3, R6). */
export const PAUSE_ID_LENGTH = 16;

/** 64 characters, so each random byte picks one evenly (`byte & 63`). */
const PAUSE_ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';

/**
 * A new pause's id: 16 random characters from [A-Za-z0-9_-]. It goes with
 * every request and every report of that one pause, so the server recognises
 * a retry, or a late request for a pause it already recorded from a resume.
 */
export function newPauseId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(PAUSE_ID_LENGTH));
  let id = '';
  for (let i = 0; i < bytes.length; i++) id += PAUSE_ID_ALPHABET.charAt((bytes[i] ?? 0) & 63);
  return id;
}

/** The message for a mic still in use when Continue recording is tapped. */
export const MIC_STILL_IN_USE =
  'The microphone is still in use. Finish the call, then tap Continue recording.';

/* ------------------------------------------------------- ?debug=1 log --- */

export interface DebugEntry {
  /** Wall time, ms. */
  at: number;
  text: string;
}

/** How many events the on-screen log keeps. */
export const DEBUG_LOG_SIZE = 30;

/** The log with one more entry, keeping the newest `max`. */
export function pushEvent(
  log: readonly DebugEntry[],
  entry: DebugEntry,
  max: number = DEBUG_LOG_SIZE,
): DebugEntry[] {
  const next = [...log, entry];
  return next.length > max ? next.slice(next.length - max) : next;
}

/** True when the page was opened with ?debug=1. */
export function debugEnabled(search: string): boolean {
  return new URLSearchParams(search).get('debug') === '1';
}

/** "14:05:09.250" for the log. */
export function logTime(at: number): string {
  const d = new Date(at);
  const two = (n: number) => n.toString().padStart(2, '0');
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}.${d
    .getMilliseconds()
    .toString()
    .padStart(3, '0')}`;
}
