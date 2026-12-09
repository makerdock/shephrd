import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isOpaqueReasoning } from './opaque.ts';

const blob = 'gAAAAABoZk3qX9vT1mP0aLw7Yc2R5sNb8UeHj4Dg6FiOtKzVxQ+/'.repeat(6) + '==';

describe('isOpaqueReasoning', () => {
  it('flags a long base64 run, wrapped or not', () => {
    assert.equal(isOpaqueReasoning(blob), true);
    assert.equal(isOpaqueReasoning(blob.match(/.{1,64}/g)!.join('\n')), true);
  });
  it('keeps readable text, short tokens and code', () => {
    for (const t of ['', 'Let me check the build log first.', 'Thinking', 'abc123', 'The path is server/src/transcripts/eve.ts and it is fine.', '**Plan**\n\n- read the file\n- fix it']) {
      assert.equal(isOpaqueReasoning(t), false, t);
    }
  });
});
