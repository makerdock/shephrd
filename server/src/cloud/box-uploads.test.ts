import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { BOX_UPLOADS_DIR, boxUploadScript, shipUploads, uploadRefs } from './box-uploads.ts';

const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'box-uploads-')));
const ws = 'wC';
fs.mkdirSync(path.join(dataDir, 'uploads', ws), { recursive: true });
const png = Buffer.from('\x89PNG fake image bytes');
const name = 'a1b2c3d4e5f60718.png';
fs.writeFileSync(path.join(dataDir, 'uploads', ws, name), png);
const serverPath = path.join(dataDir, 'uploads', ws, name);

test('finds only well-formed upload paths under this server’s uploads dir', () => {
  const text = `see ${serverPath} and ${serverPath} again, ${dataDir}/uploads/${ws}/../../etc/passwd, ${dataDir}/uploads/${ws}/notes.png, /etc/uploads/${ws}/${name}`;
  assert.deepEqual(uploadRefs(text, dataDir).map((r) => r.path), [serverPath]);
});

/** A fake exec that runs the script in real bash, with the box's uploads dir redirected into a temp folder. */
function fakeBox(root: string, opts: { fail?: boolean } = {}) {
  const calls: string[] = [];
  return {
    calls,
    exec: async (_box: string, script: string) => {
      calls.push(script);
      if (opts.fail) return { code: 1, stdout: '', stderr: 'disk full' };
      const r = spawnSync('/bin/bash', ['-s'], { input: script, encoding: 'utf8' });
      return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
    },
  };
}

test('copies the file into the box and rewrites the path in the text', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'box-root-'));
  const box = fakeBox(root);
  const out = await shipUploads(box, 'm_1', `Fix this:\n\n${serverPath}`, { dataDir, root });
  assert.equal(out, `Fix this:\n\n${root}/${ws}/${name}`);
  assert.ok(!out.includes(dataDir), 'the server path is gone');
  assert.deepEqual(fs.readFileSync(path.join(root, ws, name)), png);
  assert.equal(fs.statSync(path.join(root, ws, name)).mode & 0o777, 0o600);
  assert.equal(box.calls.length, 1);
  assert.ok(!box.calls[0]!.includes(dataDir), 'the script names no path of the server');
});

test('a text with no upload is returned untouched and runs nothing', async () => {
  const box = fakeBox('/nonexistent');
  assert.equal(await shipUploads(box, 'm_1', 'plain brief, /root/.shephrd/other/x.png', { dataDir }), 'plain brief, /root/.shephrd/other/x.png');
  assert.equal(box.calls.length, 0);
});

test('a failed or refused copy keeps the path, says so, and never throws', async () => {
  const errs: string[] = [];
  const err = console.error;
  console.error = (...a: unknown[]) => void errs.push(a.join(' '));
  try {
    const failed = await shipUploads(fakeBox('/x', { fail: true }), 'm_1', `look: ${serverPath}`, { dataDir, root: '/x' });
    assert.ok(failed.startsWith(`look: ${serverPath}`));
    assert.match(failed, /could not copy an attached file into this box: a1b2c3d4e5f60718\.png \(disk full\)/);
    // A missing file, and one over the size cap.
    const gone = `${dataDir}/uploads/${ws}/ffffffffffffffff.png`;
    assert.match(await shipUploads(fakeBox('/x'), 'm_1', gone, { dataDir }), /file not found/);
    const big = `${dataDir}/uploads/${ws}/0000000000000001.png`;
    fs.writeFileSync(big, Buffer.alloc(9 * 1024 * 1024));
    assert.match(await shipUploads(fakeBox('/x'), 'm_1', big, { dataDir }), /over 8 MB/);
    assert.ok(errs.length >= 3);
  } finally {
    console.error = err;
  }
});

test('a symlink out of the uploads folder is not shipped', async () => {
  const secret = path.join(dataDir, 'secret.txt');
  fs.writeFileSync(secret, 'nope');
  const link = path.join(dataDir, 'uploads', ws, '1111111111111111.txt');
  fs.symlinkSync(secret, link);
  const out = await shipUploads(fakeBox('/x'), 'm_1', link, { dataDir, root: '/x' });
  assert.match(out, /not a stored upload/);
});

test('the script takes only pattern-checked names and its default home is the box tmp', () => {
  assert.throws(() => boxUploadScript('wC', '../x.png', png));
  assert.throws(() => boxUploadScript("w'; rm -rf /", name, png));
  assert.match(boxUploadScript('wC', name, png), new RegExp(`mkdir -p '${BOX_UPLOADS_DIR}/wC'`));
});

test('a Message typed into a box (promptBox) gets its uploads copied and its paths rewritten', async () => {
  const { config } = await import('../config.ts');
  const { promptBox } = await import('./prompt.ts');
  const wsDir = path.join(config.dataDir, 'uploads', 'wPromptTest');
  fs.mkdirSync(wsDir, { recursive: true });
  const file = path.join(wsDir, '0123456789abcdef.png');
  fs.writeFileSync(file, 'img');
  const scripts: string[] = [];
  const provider = {
    exec: async (_b: string, script: string) => {
      scripts.push(script);
      return { code: 0, stdout: script.includes('SHEPHRD_UPLOAD_EOF') ? 'SHEPHRD_UPLOAD_OK\n' : 'SHEPHRD_PROMPT {"ok":true,"how":"transcript"}\n', stderr: '' };
    },
  };
  try {
    await promptBox(provider as never, 'm_p', `look at ${file}`);
    assert.equal(scripts.length, 2);
    assert.ok(scripts[0]!.includes('SHEPHRD_UPLOAD_EOF'), 'the file goes in first');
    const arg = Buffer.from(/printf %s '([A-Za-z0-9+/=]+)' > "\$t\/arg"/.exec(scripts[1]!)![1]!, 'base64').toString('utf8');
    assert.match(arg, /"text":"look at \/data\/tmp\/shephrd-uploads\/wPromptTest\/0123456789abcdef\.png"/);
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});
