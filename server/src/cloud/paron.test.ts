import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { paronFooter } from './paron.ts';

const root = path.resolve(import.meta.dirname, '../../..');
const script = path.join(root, 'mobile/scripts/paron.sh');

test('paronFooter: one build command, and what it cannot do goes to NoMac', () => {
  const t = paronFooter();
  assert.match(t, /docs\/paron\.md/);
  assert.match(t, /call `mobile\/scripts\/paron\.sh build` and nothing else/);
  assert.match(t, /does not build the Mac app/);
  const doc = fs.readFileSync(path.join(root, 'docs/paron.md'), 'utf8');
  assert.ok(doc.includes('PARON_OK') && fs.readFileSync(script, 'utf8').includes('PARON_OK'));
});

/** A machine with no Xcode and a fake `instabox`, whose answers are the given shell `case` arms. */
function check(arms: string | null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-paron-'));
  const put = (name: string, body: string) => fs.writeFileSync(path.join(dir, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  put('uname', 'echo Linux');
  if (arms !== null) put('instabox', `case "$1 $2" in\n${arms}\n*) exit 1;; esac`);
  fs.symlinkSync(process.execPath, path.join(dir, 'node'));
  const r = spawnSync('/bin/bash', [script, 'check'], { encoding: 'utf8', env: { PATH: `${dir}:/usr/bin:/bin`, HOME: dir } });
  return [r.status, r.stdout.trim()];
}

test('check: one verdict line and exit code for each state of the box', () => {
  const me = '"whoami ") exit 0;;';
  assert.deepEqual(check(null), [69, 'PARON_NO_CLI']);
  assert.deepEqual(check(''), [77, 'PARON_NOT_SIGNED_IN']);
  assert.deepEqual(check(me), [78, 'PARON_NO_SNAPSHOT: paron-ios26-ready']);
  assert.deepEqual(check(`${me}\n"snapshot ls") echo '{"name": "paron-ios26-ready"}';;`), [0, 'PARON_OK snapshot']);
  assert.deepEqual(check(`${me}\n"get shephrd-paron") echo '{"state":"suspended"}';;`), [0, 'PARON_OK box suspended']);
});

test('the scripts parse, and the box gets no credentials', () => {
  for (const f of ['paron.sh', 'paron-box-setup.sh', 'box-lib.sh']) execFileSync('/bin/bash', ['-n', path.join(root, 'mobile/scripts', f)]);
  assert.match(fs.readFileSync(script, 'utf8'), /instabox create .*--no-vault --secrets none/);
});
