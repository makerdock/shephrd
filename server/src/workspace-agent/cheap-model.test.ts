import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { cheapModelBinary, warmCheapModel } from './cheap-model.ts';

describe('warming the cheap model at start', () => {
  it('finds the CLI binary the Agent SDK launches', () => {
    const bin = cheapModelBinary();
    assert.ok(bin, 'the SDK ships a binary for this platform');
    assert.match(bin, /@anthropic-ai\/claude-agent-sdk-[a-z0-9]+-[a-z0-9]+(-musl)?\/claude(\.exe)?$/);
    assert.ok(fs.statSync(bin).isFile());
  });

  it('no binary for a platform → null', () => {
    assert.equal(cheapModelBinary('plan9', 'mips'), null);
  });

  it('launches that binary once with --version (no model call) and reports the time', async () => {
    const calls: [string, string[]][] = [];
    const ms = await warmCheapModel(async (file, args) => {
      calls.push([file, args]);
    }, '/x/claude');
    assert.deepEqual(calls, [['/x/claude', ['--version']]]);
    assert.equal(typeof ms, 'number');
  });

  it('never throws: a failed launch still resolves, and no binary does nothing', async () => {
    assert.equal(typeof (await warmCheapModel(async () => Promise.reject(new Error('boom')), '/x/claude')), 'number');
    let ran = false;
    assert.equal(await warmCheapModel(async () => void (ran = true), null), null);
    assert.equal(ran, false);
  });

  it('the real launch runs and returns', async () => {
    const ms = await warmCheapModel();
    assert.equal(typeof ms, 'number');
  });
});
