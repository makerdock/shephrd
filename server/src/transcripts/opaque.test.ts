import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isOpaqueReasoning, mayBeOpaqueReasoning, readableReasoning } from './opaque.ts';

const blob = 'gAAAAABoZk3qX9vT1mP0aLw7Yc2R5sNb8UeHj4Dg6FiOtKzVxQ+/'.repeat(6) + '==';
/** The start of the payload that leaked, as one token. */
const leaked = 'rt1.0.3OQbhmtXDG9UB5GhxWhqymUMTIPGoVxlP5qBDYQDwlK3az726ePHGr4Wp/2Qln3siVNmCef3hRKZhTaJT1OjbyEmQhoNX5ZMpx6Br7+/lc8EJM9d/ul02YHivEYYkkUw3T/';

describe('isOpaqueReasoning', () => {
  it('flags a long base64 run, wrapped or not', () => {
    assert.equal(isOpaqueReasoning(blob), true);
    assert.equal(isOpaqueReasoning(blob.match(/.{1,64}/g)!.join('\n')), true);
  });
  it('flags a payload with a dotted version prefix, whole or as a partial stream', () => {
    const versioned = 'rt1.0.3OQbhmtXDG9UB5GhxWhqymUMTIPGoVxlP5qBDYQDwlK3az726ePHGr4Wp/' + blob;
    assert.equal(isOpaqueReasoning(versioned), true);
    assert.equal(mayBeOpaqueReasoning(versioned.slice(0, 20)), true);
    assert.equal(mayBeOpaqueReasoning(versioned), true);
  });
  it('keeps readable text, short tokens and code', () => {
    for (const t of ['', 'Let me check the build log first.', 'Thinking', 'abc123', 'The path is server/src/transcripts/eve.ts and it is fine.', '**Plan**\n\n- read the file\n- fix it']) {
      assert.equal(isOpaqueReasoning(t), false, t);
    }
  });
  it('a partial stream may be opaque until it reads as prose', () => {
    for (const t of ['', '  ', 'gAAAAABoZk3qX9vT1mP0', blob, blob.match(/.{1,64}/g)!.join('\n'), 'Thinking', 'a_long_identifier_before_any_space next']) {
      assert.equal(mayBeOpaqueReasoning(t), true, t);
    }
    for (const t of ['Let me ', 'thinking…', 'a_long_identifier_before_any_space is the', "I'll", 'server/src/x.ts:', '**Plan**']) {
      assert.equal(mayBeOpaqueReasoning(t), false, t);
    }
  });
  it('a dotted path, file name or sentence is judged as readable, at any length', () => {
    for (const t of ['server/src/transcripts/some-long-folder-name/eve.test.ts', 'eve.ts', 'Done.', '1.', 'STRUCTURE_SERVER.md']) {
      assert.equal(isOpaqueReasoning(t), false, t);
      assert.equal(mayBeOpaqueReasoning(t), false, t);
    }
  });
  it('the versioned payload is held at every length it can stream to', () => {
    for (let n = 'rt1'.length; n <= leaked.length; n++) assert.equal(mayBeOpaqueReasoning(leaked.slice(0, n)), true, leaked.slice(0, n));
    assert.equal(isOpaqueReasoning(leaked), true);
  });
});

describe('readableReasoning', () => {
  const wrapped = blob.match(/.{1,64}/g)!.join('\n');
  it('takes a payload out and keeps the words around it', () => {
    for (const [text, want] of [
      [`Let me check ${leaked}`, 'Let me check '],
      [`Let me check the log.\n\n${blob}`, 'Let me check the log.\n\n'],
      [`Let me check\n${wrapped}`, 'Let me check\n'],
      [`**Plan**${leaked}`, '**Plan**'],
      [`Let me check ${leaked} and then go on`, 'Let me check and then go on'],
      [leaked, ''],
    ] as const) {
      assert.equal(readableReasoning(text), want);
      assert.equal(readableReasoning(text, true), want, 'streaming');
    }
  });
  it('leaves readable text as it is, at every length it can stream to', () => {
    for (const t of [
      '',
      'Let me check the build log first.',
      'The path is server/src/transcripts/some-long-folder-name/eve.test.ts and it is fine.\n',
      '**Plan**\n\n- read `docs/overview/STRUCTURE_SERVER.md`\n- run `npm test`, then `isOpaqueReasoning(text)`',
      'Branch fix_hide_opaque_reasoning_blobs_in_the_workspace_chat at 4e57bb0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f.',
      'It reads process.env.SHEPHRD_CLOUD_DELETE_AFTER_H and mayBeOpaqueReasoningWhileStreaming.',
      'See https://github.com/makerdock/shephrd/issues/462#gAAAAABoZk3qX9vT1mP0aLw7Yc2R5sNb8UeHj4Dg6F',
    ]) {
      assert.equal(readableReasoning(t), t);
      for (let n = 0; n <= t.length; n++) assert.equal(readableReasoning(t.slice(0, n), true), t.slice(0, n));
    }
  });
  it('holds an encoded-looking tail while it grows, and gives a short one back', () => {
    assert.equal(readableReasoning(`Let me check ${leaked.slice(0, 12)}`, true), 'Let me check ');
    assert.equal(readableReasoning('The id is aB3dE5fG7hJ9', true), 'The id is ');
    assert.equal(readableReasoning('The id is aB3dE5fG7hJ9 ', true), 'The id is aB3dE5fG7hJ9 ');
    assert.equal(readableReasoning('The id is aB3dE5fG7hJ9'), 'The id is aB3dE5fG7hJ9');
  });
});
