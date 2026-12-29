import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { linuxSimFooter } from './linuxsim.ts';

const root = path.resolve(import.meta.dirname, '../../..');

test('linuxSimFooter: first choice for running the iPhone app, helper only, NoMac for anything that compiles', () => {
  const t = linuxSimFooter();
  assert.match(t, /docs\/linuxsim\.md/);
  assert.match(t, /FIRST, before NoMac/);
  assert.match(t, /call `mobile\/scripts\/linuxsim\.sh` and nothing else/);
  assert.match(t, /cannot compile Swift/);
  assert.match(t, /`mobile\/scripts\/linuxsim\.sh down` as your last call/);
});

test('the helper and the doc exist and agree with the footer on the verdict lines', () => {
  const script = fs.readFileSync(path.join(root, 'mobile/scripts/linuxsim.sh'), 'utf8');
  const doc = fs.readFileSync(path.join(root, 'docs/linuxsim.md'), 'utf8');
  for (const word of ['LINUXSIM_OK', 'LINUXSIM_BUSY']) {
    assert.ok(script.includes(word) && doc.includes(word) && linuxSimFooter().includes(word), word);
  }
  // The box is made with no credentials attached: it runs third-party code (x86sim).
  assert.match(script, /box-lib\.sh/);
  assert.match(fs.readFileSync(path.join(root, 'mobile/scripts/box-lib.sh'), 'utf8'), /--no-vault --secrets none/);
});
