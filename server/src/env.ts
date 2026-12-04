import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

/**
 * Read `.env` from the repo root and from server/, into process.env.
 *
 * The README tells people to copy .env.example to .env at the repo root, but
 * the server used to read only the .env in whatever folder it was started from
 * -- server/ under `npm run dev` -- so the root file was silently ignored and
 * `npm run check` said the project was not set. Both places are read now.
 *
 * What is already in the environment wins: that is how Cloud Run and the tests
 * set things. Where both files set a key, the root file wins, since it is the
 * one the README describes.
 *
 * MINUTES_IGNORE_DOTENV=1 skips both files. The test runner sets it so that a
 * developer's real project id, bucket or limits never reach a test.
 */

// src/ under tsx and dist/ once built are both one level below server/.
const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.resolve(here, '..');
const ROOT_DIR = path.resolve(here, '../..');

let loaded = false;

/** Safe to call more than once; only the first call reads the files. */
export function loadEnv(): void {
  if (loaded) return;
  loaded = true;
  if (process.env.MINUTES_IGNORE_DOTENV === '1') return;

  const values: Record<string, string> = {};
  // server/ first, so the root file's values land on top.
  for (const file of [path.join(SERVER_DIR, '.env'), path.join(ROOT_DIR, '.env')]) {
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue; // Neither file is required.
    }
    Object.assign(values, dotenv.parse(text));
  }
  for (const [key, value] of Object.entries(values)) {
    // Set to an empty string counts as set: the tests blank GCS_BUCKET that way
    // so that no file can put a bucket back.
    if (process.env[key] === undefined) process.env[key] = value;
  }
}
