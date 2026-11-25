/**
 * Every way of creating an idea without a name the user typed goes through the namer (#151's AI name): `POST /api/ideas`
 * and `start_idea_from_description` (`newIdea`), the Mac and iPhone composers (the same route, with a name field that
 * may echo the description), and a jotted note (`jot_idea`, `POST /api/ideas/notes`) started later (`startNote`). The
 * last one used to pass the note's title (the whole jotted line) as the name, so the idea was named after its
 * description. Runs over a temp ideas folder and a herdr socket that isn't there (the agent never starts; the idea is
 * still made), with a stub namer: no model, no live herdr.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-naming-paths-')));
// The ideas folder must sit inside HOME (home.ts): make the temp folder HOME for this file.
process.env.HOME = tmp;
process.env.SHEPHRD_DATA_DIR = path.join(tmp, 'data');
process.env.SHEPHRD_IDEAS_DIR = path.join(tmp, 'ideas');
process.env.HERDR_SOCKET_PATH = path.join(tmp, 'no-herdr.sock');
process.env.SHEPHRD_HERDR_AUTOSTART = '0';
fs.mkdirSync(process.env.SHEPHRD_DATA_DIR);

const { newIdea } = await import('./agent.ts');
const { jotIdea, startNote } = await import('./notes.ts');
const { autoFilledName } = await import('./create.ts');
type Namer = import('./naming.ts').IdeaNamer;

const fleet = { sync: async () => {} };
const THE_BUG = 'a iphone game that leverages accelerometer and teches guys to how to take photos by have a to take photo of a 3d model';

/** A namer that records what it was asked and answers `name`. */
const stub = (name: string, slug: string) => {
  const calls: string[] = [];
  const namer: Namer = async (d) => {
    calls.push(d);
    return { name, slug, source: 'ai' };
  };
  return { namer, calls };
};

describe('every idea created without a typed name is AI-named', () => {
  it('POST /api/ideas and start_idea_from_description without a name (newIdea)', async () => {
    const s = stub('Tilt Shot', 'tilt-shot');
    const out = await newIdea(fleet, { description: THE_BUG }, s.namer);
    assert.equal(s.calls.length, 1);
    assert.equal(out.idea.name, 'Tilt Shot');
    assert.equal(out.idea.id, 'tilt-shot');
  });

  it('start_idea_from_description or a composer whose "name" is the description echoed back', async () => {
    const s = stub('Angle Coach', 'angle-coach');
    const out = await newIdea(fleet, { description: `${THE_BUG}\n\nMore detail here.`, name: THE_BUG.slice(0, 80) }, s.namer);
    assert.equal(s.calls.length, 1, 'an auto-filled name is not a name the user typed');
    assert.equal(out.idea.name, 'Angle Coach');
  });

  it('the Mac / iPhone composer keeps a name the user typed', async () => {
    const s = stub('Nope', 'nope');
    const out = await newIdea(fleet, { description: 'Fern Friend: a plant watering reminder for busy people.', name: 'Fern Friend' }, s.namer);
    assert.equal(s.calls.length, 0);
    assert.equal(out.idea.name, 'Fern Friend');
    assert.equal(out.idea.id, 'fern-friend');
  });

  it('jot_idea / POST /api/ideas/notes, then Start checklist (startNote): the bug in the report', async () => {
    const note = jotIdea({ title: THE_BUG });
    const s = stub('Pose Pilot', 'pose-pilot');
    const out = await startNote(fleet, note.id, s.namer);
    assert.equal(s.calls.length, 1, 'the jotted line is the description, not a name');
    assert.equal(out.idea.name, 'Pose Pilot');
    assert.equal(out.idea.id, 'pose-pilot');
    assert.notEqual(out.idea.id, 'a-iphone-game-that-leverages-accelerometer-and-t');
  });

  it('a jotted note with a short title keeps it as the name', async () => {
    const note = jotIdea({ title: 'Moss Map', note: 'Find moss near you.' });
    const s = stub('Nope', 'nope');
    const out = await startNote(fleet, note.id, s.namer);
    assert.equal(s.calls.length, 0);
    assert.equal(out.idea.name, 'Moss Map');
  });

  it('autoFilledName: long echoes of the description only', () => {
    assert.equal(autoFilledName(THE_BUG, THE_BUG), true);
    assert.equal(autoFilledName('a iphone game that leverages accelerometer and teches guys to how to take photos by ha…', THE_BUG), true);
    assert.equal(autoFilledName('Fern Friend', 'Fern Friend: a plant watering reminder.'), false);
    assert.equal(autoFilledName('Pocket Ledger for Roommates', 'Split rent with roommates'), false);
    assert.equal(autoFilledName('Split rent with roommates fairly', 'split rent with roommates fairly, every month'), true);
  });
});
