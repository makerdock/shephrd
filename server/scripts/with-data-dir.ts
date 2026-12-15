/**
 * Runs a command with `SHEPHRD_DATA_DIR` set to a new temp folder and deletes the folder when the command ends, with the
 * command's exit code (128 + the signal's number when one killed it). `npm test` and `npm run parity:report` run through it.
 *
 *   node scripts/with-data-dir.ts node --test ...
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [cmd, ...args] = process.argv.slice(2);
if (!cmd) {
  console.error('usage: with-data-dir.ts <command> [arguments]');
  process.exit(64);
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shd-'));
const done = (code: number) => {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch (e) {
    console.error(`could not delete ${dir}: ${(e as Error).message}`);
  }
  process.exit(code);
};
const child = spawn(cmd, args, { stdio: 'inherit', env: { ...process.env, SHEPHRD_DATA_DIR: dir } });
// The folder outlives the command: a signal is passed on, and the clean-up waits for the command to end.
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(s, () => child.kill(s));
child.on('error', (e) => {
  console.error(e.message);
  done(127);
});
child.on('exit', (code, signal) => done(code ?? 128 + os.constants.signals[signal!]));
