import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PreworkInputError, describeUnpushed, outboxReadScript, parseOutboxRead, parseUnpushed, preworkScript, unpushedScript } from './prework.ts';
import { shellLine } from './session.ts';

const ok = { repo: 'makerdock/shephrd', branch: 'feat/docs-tweak-1a2b', base: 'main', brief: "Fix it'; rm -rf / #\n$(curl evil)" };

test('the brief is base64 in the script, never raw shell', () => {
  const s = preworkScript(ok);
  assert.ok(!s.includes('rm -rf /'));
  assert.ok(!s.includes('$(curl evil)'));
  assert.ok(s.includes(Buffer.from(ok.brief).toString('base64')));
  assert.match(s, /git switch --quiet -c 'feat\/docs-tweak-1a2b' 'origin\/main'/);
  assert.match(s, /SHEPHRD_PREWORK_OK/);
});

test('branch, repo and base are validated before they reach the script', () => {
  assert.throws(() => preworkScript({ ...ok, branch: "feat/x'; rm -rf ~" }), PreworkInputError);
  assert.throws(() => preworkScript({ ...ok, branch: 'main' }), PreworkInputError);
  assert.throws(() => preworkScript({ ...ok, repo: 'a/b/c' }), PreworkInputError);
  assert.throws(() => preworkScript({ ...ok, repo: "a/b'c" }), PreworkInputError);
  assert.throws(() => preworkScript({ ...ok, base: '--upload-pack=x' }), PreworkInputError);
  assert.throws(() => unpushedScript('../etc'), PreworkInputError);
});

test('the outbox read script and its parse', () => {
  assert.match(outboxReadScript(10), /tail -c \+11/);
  assert.deepEqual(parseOutboxRead('42\n{"a":1}\n'), { size: 42, chunk: '{"a":1}\n' });
  assert.deepEqual(parseOutboxRead('0\n'), { size: 0, chunk: '' });
  assert.equal(parseOutboxRead('nope\n'), null);
  assert.equal(parseOutboxRead(''), null);
});

test('unpushed facts: parsed, and anything unreadable is never "safe"', () => {
  assert.deepEqual(describeUnpushed(parseUnpushed('{"readable":true,"uncommitted":0,"unpushed":0,"upstream":1,"branch":"feat/x"}')), []);
  assert.deepEqual(describeUnpushed(parseUnpushed('{"readable":true,"uncommitted":1,"unpushed":1,"upstream":0}')), ['1 uncommitted file', '1 unpushed commit (branch never pushed)']);
  assert.equal(describeUnpushed(parseUnpushed('')).length, 1);
  assert.equal(describeUnpushed(parseUnpushed('garbage')).length, 1);
  assert.equal(describeUnpushed(parseUnpushed('{"readable":false}')).length, 1);
  // A missing or negative count counts as one, not zero.
  assert.deepEqual(describeUnpushed(parseUnpushed('{"readable":true,"uncommitted":-1,"upstream":1}')), ['1 uncommitted file', '1 unpushed commit']);
});

test('shellLine quotes anything a shell would interpret', () => {
  assert.equal(shellLine(['instabox', 'ssh', 'm_1', '--', '-t', 'tmux']), 'instabox ssh m_1 -- -t tmux');
  assert.equal(shellLine(['echo', "it's $(x)"]), `echo 'it'\\''s $(x)'`);
});
