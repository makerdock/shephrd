import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runCli } from './instabox.ts';

test('a CLI that exits without reading stdin is a result, not a crash (EPIPE)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'instabox-epipe-'));
  const bin = path.join(dir, 'instabox');
  fs.writeFileSync(bin, '#!/bin/sh\necho \'{"login":"x"}\'\nexit 0\n', { mode: 0o755 });
  const previous = process.env.SHEPHRD_INSTABOX_BIN;
  process.env.SHEPHRD_INSTABOX_BIN = bin;
  try {
    // 1 MB is far past the pipe buffer, so the write is still going when the CLI has exited.
    for (let i = 0; i < 5; i++) {
      const r = await runCli(['whoami', '--json'], { stdin: 'x'.repeat(1 << 20), timeoutMs: 10_000 });
      assert.equal(r.code, 0);
      assert.match(r.stdout, /login/);
    }
  } finally {
    if (previous === undefined) delete process.env.SHEPHRD_INSTABOX_BIN;
    else process.env.SHEPHRD_INSTABOX_BIN = previous;
  }
});
