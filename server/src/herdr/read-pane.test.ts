import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { readPane } from './client.ts';
import { startupAnswer } from '../workspace-agent/sessions.ts';

// Runs under `npm test`. Never touches the user's herdr: a fake herdr on a temp socket answers `pane.read` per source.

const dir = fs.mkdtempSync(path.join(os.tmpdir().length > 60 ? '/tmp' : os.tmpdir(), 'shr-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
let n = 0;

const screen = (name: string) => fs.readFileSync(new URL(`../prompts/fixtures/screens/${name}`, import.meta.url), 'utf8');

/** A fake herdr whose `pane.read` returns `bySource[source]`, recording the sources asked for. */
async function fakeHerdr(bySource: Record<string, string>): Promise<{ sock: string; asked: string[]; close(): void }> {
  const sock = path.join(dir, `h${++n}.sock`);
  const asked: string[] = [];
  const srv = net.createServer((c) => {
    c.setEncoding('utf8');
    c.on('data', (d: string) => {
      const req = JSON.parse(d.split('\n')[0]!) as { id: string; method: string; params: { source: string } };
      asked.push(req.params.source);
      c.write(JSON.stringify({ id: req.id, result: { read: { text: bySource[req.params.source] ?? '' } } }) + '\n');
    });
  });
  await new Promise<void>((r) => srv.listen(sock, () => r()));
  return { sock, asked, close: () => srv.close() };
}

describe('readPane', () => {
  it("regression: Codex's startup screen on the alternate screen has no scrollback: it reads what is visible", async () => {
    // herdr's `recent_unwrapped` was "" for a Codex pane on "Folder access" (w1C3:p3), so the idea's startup answer and
    // stuck card never saw the prompt and its mockups sat at "Working".
    const h = await fakeHerdr({ recent_unwrapped: '', visible: screen('codex-trust.txt') });
    const text = await readPane('w1:p3', 40, h.sock);
    h.close();
    assert.deepEqual(h.asked, ['recent_unwrapped', 'visible']);
    assert.deepEqual(startupAnswer(text), { prompt: 'trust', keys: ['enter'] });
  });

  it('a pane with scrollback reads it, and nothing else', async () => {
    const h = await fakeHerdr({ recent_unwrapped: screen('claude-trust.txt'), visible: 'not this' });
    const text = await readPane('w1:p2', 40, h.sock);
    h.close();
    assert.deepEqual(h.asked, ['recent_unwrapped']);
    assert.equal(text, screen('claude-trust.txt'));
  });
});

describe('isHerdrDisconnect', () => {
  it('is true for a write EPIPE, a reset and a closed connection, false for other errors', async () => {
    const { HerdrError, isHerdrDisconnect } = await import('./client.ts');
    assert.equal(isHerdrDisconnect(new HerdrError('socket', 'write EPIPE', 'EPIPE')), true);
    assert.equal(isHerdrDisconnect(new HerdrError('socket', 'read ECONNRESET', 'ECONNRESET')), true);
    assert.equal(isHerdrDisconnect(new HerdrError('closed', 'herdr closed the connection during x')), true);
    assert.equal(isHerdrDisconnect(new HerdrError('socket', 'nope', 'ENOENT')), false);
    assert.equal(isHerdrDisconnect(new Error('write EPIPE')), false);
  });
});
