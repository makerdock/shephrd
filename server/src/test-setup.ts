/**
 * Preloaded into every test file (`node --test --import ./src/test-setup.ts`, see package.json `test`): a test never runs
 * with the box's or the Mac's Shephrd identity. Hooks and MCP servers the tests spawn read `SHEPHRD_CLOUD` / `SHEPHRD_*`
 * and a home directory: inherited from a cloud Session's box they wrote the fixtures' questions, secret requests and
 * artifacts to the real `~/.shephrd/outbox.jsonl`, where they showed up as live Needs-you cards.
 *
 * So: every `SHEPHRD_*` variable goes except `SHEPHRD_DATA_DIR`, which is then set to a folder of this file's own, and `HOME` is a temp dir
 * of its own. Tests that need a variable set it themselves, after this.
 *
 * Each test file is its own process, and everything it makes under `os.tmpdir()` (that home, its `mkdtemp` folders, its
 * children's files: they inherit `TMPDIR`) lands in one folder deleted when the process exits. `/tmp` is RAM on the server,
 * and a full run used to leave hundreds of folders there. Only a killed process leaves its folder behind.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

for (const k of Object.keys(process.env)) if (k.startsWith('SHEPHRD_') && k !== 'SHEPHRD_DATA_DIR') delete process.env[k];
delete process.env.NOMAC_API_KEY; // the box's NoMac key: a test never reads the real account's credit
// Closing a Session in a test never looks for its folders in the real /tmp. scratch/*.test.ts turn it on over temp roots.
process.env.SHEPHRD_SCRATCH_CLEANUP = '0';
// A short name: a macOS temp folder is already 48 characters, a socket path may have 104, and the herdr tests fall back to /tmp past 60.
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sht-'));
process.env.TMPDIR = base;
process.on('exit', () => {
  try {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  } catch {} // a child still writing there must not turn a passing file red
});
process.env.HOME = path.join(base, 'home');
fs.mkdirSync(process.env.HOME);
process.env.USERPROFILE = process.env.HOME;
// One data dir per test file. `scripts/with-data-dir.ts` gives the whole run one, and every file (its own process, running in
// parallel) then shared one SQLite db: a card, request or dismissal one file made showed up in another's list. Under `base`,
// it goes with the rest of the file's scratch at exit. (Files that point SHEPHRD_DATA_DIR elsewhere themselves still can.)
process.env.SHEPHRD_DATA_DIR = path.join(base, 'data');
fs.mkdirSync(process.env.SHEPHRD_DATA_DIR);
