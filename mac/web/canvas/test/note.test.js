import test from 'node:test';
import assert from 'node:assert/strict';
import { makeNote } from '../src/note.js';

const setup = (ms = 20) => { const shown = []; const note = makeNote((text, flags) => shown.push({ text, ...flags }), { ms }); return { note, shown, last: () => shown.at(-1) }; };

test('a plain note hides itself after its time', async () => {
  const t = setup(20);
  t.note.show('refused');
  assert.equal(t.last().text, 'refused');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(t.last().text, '');
});

test('a sticky note survives every state that follows, and a click dismisses it', async () => {
  const t = setup(20);
  t.note.show('An edit you made meanwhile no longer fits and was not kept.', { sticky: true });
  t.note.show(''); // the next state: saving
  t.note.show(''); // saved
  assert.match(t.last().text, /not kept/);
  assert.equal(t.last().sticky, true);
  await new Promise((r) => setTimeout(r, 50));
  assert.match(t.last().text, /not kept/, 'no timer takes it away');
  assert.equal(t.note.click(), 'dismissed');
  assert.equal(t.last().text, '');
  t.note.show('');
  assert.equal(t.last().text, '', 'and it stays gone');
});

test('a retry note shows over a sticky one; once it clears the sticky one is back', () => {
  const t = setup();
  t.note.show('lost edit', { sticky: true });
  t.note.show('could not reach the server. Click to retry.', { retry: true });
  assert.match(t.last().text, /retry/);
  assert.equal(t.note.click(), 'retry');
  t.note.show('');
  assert.equal(t.last().text, 'lost edit');
  assert.equal(t.last().sticky, true);
});

test('a note that is not sticky or retry: click does nothing', () => {
  const t = setup();
  t.note.show('refused');
  assert.equal(t.note.click(), null);
});
