import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isOpaqueReasoning, mayBeOpaqueReasoning } from './opaque.ts';

const blob = 'gAAAAABoZk3qX9vT1mP0aLw7Yc2R5sNb8UeHj4Dg6FiOtKzVxQ+/'.repeat(6) + '==';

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
});
