/**
 * Runs every test script with the network blocked, child processes included,
 * and fails if any of them tried to reach the network -- even when the attempt
 * was caught and the script itself passed.
 *
 *   npm test        (builds dist/ first)
 *
 * The blocker is no-network.mjs, preloaded through NODE_OPTIONS so that the
 * server smoke.mjs starts as a separate process gets it too. Each blocked
 * attempt is appended to a log here and listed at the end.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS = ['units.mjs', 'pipeline.mjs', 'spend.mjs', 'upload.mjs', 'smoke.mjs'];

const blocker = pathToFileURL(path.join(here, 'no-network.mjs')).href;
const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minutes-network-'));
const log = path.join(logDir, 'blocked.log');

const env = { ...process.env };
// A bucket exported in the shell must never reach a test.
delete env.GCS_BUCKET;
// Nor anything in a developer's .env (a real project id, a bucket, limits):
// the server's .env loader skips both files when this is set.
env.MINUTES_IGNORE_DOTENV = '1';
env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ''} --import=${blocker}`.trim();
env.NO_NETWORK_LOG = log;

let failed = [];
for (const script of SCRIPTS) {
  const started = Date.now();
  const result = spawnSync(process.execPath, [path.join(here, script)], {
    cwd: path.join(here, '..'),
    env,
    stdio: 'inherit',
  });
  const status = result.status ?? result.signal;
  console.log(`[test] ${script}: exit ${status} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  if (result.status !== 0) failed.push(script);
}

const blocked = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim() : '';
fs.rmSync(logDir, { recursive: true, force: true });
if (blocked) {
  console.log(`\n[test] network access was attempted and blocked:\n${blocked}`);
  failed.push('network');
}
console.log(failed.length ? `\n[test] FAILED: ${failed.join(', ')}` : '\n[test] all scripts passed, no network access');
process.exit(failed.length ? 1 : 0);
