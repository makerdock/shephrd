import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { config } from '../config.ts';
import { differsFromGood, hasGood, hasPrevious, recordGood, restoreGood, revertToPrevious } from './last-good.ts';

describe('last good orchestrator config', () => {
  config.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-lastgood-'));
  const harness = () => path.join(config.dataDir, 'orchestrator-harness.json');
  it('has nothing to restore until a config ran a good turn', () => {
    assert.equal(hasGood(), false);
    assert.equal(restoreGood(), false);
  });
  it('records both files, notices a change, and restores them 0600', () => {
    fs.writeFileSync(harness(), '{"driver":"sdk"}');
    fs.writeFileSync(path.join(config.dataDir, 'orchestrator-model.json'), '{"token":"t"}');
    recordGood();
    assert.equal(differsFromGood(), false);
    fs.writeFileSync(harness(), '{"driver":"acpx","harness":"codex"}');
    fs.rmSync(path.join(config.dataDir, 'orchestrator-model.json'));
    assert.equal(differsFromGood(), true);
    assert.equal(restoreGood(), true);
    assert.equal(fs.readFileSync(harness(), 'utf8'), '{"driver":"sdk"}');
    assert.equal(fs.readFileSync(path.join(config.dataDir, 'orchestrator-model.json'), 'utf8'), '{"token":"t"}');
    assert.equal(fs.statSync(harness()).mode & 0o777, 0o600);
    assert.equal(differsFromGood(), false);
  });
  it('keeps the config a new one replaced, and Revert brings it back once', () => {
    fs.writeFileSync(harness(), '{"driver":"acpx","harness":"codex"}');
    recordGood(); // a turn finished on the codex config
    assert.equal(hasPrevious(), true);
    fs.writeFileSync(harness(), '{"driver":"eve","harness":"eve"}');
    assert.equal(revertToPrevious(), true);
    assert.equal(fs.readFileSync(harness(), 'utf8'), '{"driver":"sdk"}');
    assert.equal(differsFromGood(), false, 'the reverted config is the last good one');
    assert.equal(revertToPrevious(), false, 'nothing further back');
  });
});
