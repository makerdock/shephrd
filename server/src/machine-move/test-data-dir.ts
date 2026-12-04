import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Import first in a test: each test file gets a data dir of its own. Files run as parallel processes, and creating one
 * fresh database from several at once can race ("database is locked"); a bare `node --test` also can't reach ~/.shephrd.
 */
process.env.SHEPHRD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-move-'));
