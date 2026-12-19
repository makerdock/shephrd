// Import FIRST in a figma test file. `store/db.ts` opens its SQLite file when it is imported, from SHEPHRD_DATA_DIR, and the
// canvas store writes under it too: a test run directly (`node --test file`, outside `npm test`'s data dir) used to write to
// the real ~/.shephrd, and fixed Workspace ids then collided on the second run. Each figma test file gets a data dir of its own,
// deleted when its process exits.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'figma-test-'));
process.env.SHEPHRD_DATA_DIR = dir;
process.on('exit', () => {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* a child still writing there must not turn a passing file red */
  }
});
