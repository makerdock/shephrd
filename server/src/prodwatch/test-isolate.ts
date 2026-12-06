// Import FIRST in a prodwatch test file that writes the settings row or other singleton state: `store/db.ts` opens its
// SQLite file at import time from SHEPHRD_DATA_DIR, and `node --test` runs the test files in parallel processes that all
// share the data dir `npm test` made, so two files writing prod watch's one settings row race each other. A data dir of its own
// per file keeps each file's state its own.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SHEPHRD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'prodwatch-test-'));
