import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

// createIdea records the idea in the store, which opens SHEPHRD_DATA_DIR at import: give this file its own.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-naming-test-'));
process.env.SHEPHRD_DATA_DIR = dataDir;
after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const { createIdea, slugForName } = await import('./create.ts');
const { aiNamer, haikuAsk, heuristicName, namePrompt, readNameReply } = await import('./naming.ts');
const { parseIdeaMd } = await import('./idea-md.ts');

type Ask = (prompt: string, signal: AbortSignal) => Promise<string>;
const replying = (reply: string, calls: string[] = []): Ask => async (prompt) => {
  calls.push(prompt);
  return reply;
};
const ideasDir = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-naming-ideas-')));
const titleOf = (root: string) => parseIdeaMd(fs.readFileSync(path.join(root, 'IDEA.md'), 'utf8'), path.basename(root)).name;

describe('idea names', () => {
  it('a given name is kept as it is, and the model is never asked', async () => {
    const calls: string[] = [];
    const dir = ideasDir();
    const made = await createIdea(dir, { description: 'I want to build a tool whcih is used to track AEO', name: 'my AEO thing' }, [], Date.now(), aiNamer(replying('{"name":"Beacon","slug":"beacon"}', calls)));
    assert.equal(made.name, 'my AEO thing');
    assert.equal(made.id, 'my-aeo-thing');
    assert.equal(titleOf(made.root), 'my AEO thing');
    assert.deepEqual(calls, []);
  });

  it('without a name, one AI call names the folder, IDEA.md and the brief', async () => {
    const calls: string[] = [];
    const dir = ideasDir();
    const description = 'I want to build a tool whcih is used to track how brands show up in AI answers (AEO).';
    const made = await createIdea(dir, { description, name: null }, [], Date.now(), aiNamer(replying('Sure!\n{"name": "Mention Radar", "slug": "mention-radar"}', calls)));
    assert.equal(calls.length, 1);
    assert.ok(calls[0]!.includes(description));
    assert.equal(made.name, 'Mention Radar');
    assert.equal(made.id, 'mention-radar');
    assert.equal(titleOf(made.root), 'Mention Radar');
    assert.match(fs.readFileSync(path.join(made.root, 'docs/brief/DESCRIPTION.md'), 'utf8'), /^# Mention Radar\n/);
  });

  it('an AI name that collides gets the next free slug', async () => {
    const dir = ideasDir();
    fs.mkdirSync(path.join(dir, 'ledgerly'));
    const namer = aiNamer(replying('{"name":"Ledgerly","slug":"ledgerly"}'));
    const one = await createIdea(dir, { description: 'Split rent with roommates', name: null }, [], Date.now(), namer);
    const two = await createIdea(dir, { description: 'Split bills with friends', name: null }, [], Date.now(), namer);
    assert.equal(one.id, 'ledgerly-2');
    assert.equal(two.id, 'ledgerly-3');
    assert.equal(two.name, 'Ledgerly');
  });

  it('a timeout falls back to the cleaned-up description within the limit, and aborts the call', async () => {
    let aborted = false;
    const hang: Ask = (_p, signal) =>
      new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        });
      });
    const dir = ideasDir();
    const t = Date.now();
    const made = await createIdea(dir, { description: 'I want to build a tool whcih is used to track AEO visibility', name: null }, [], Date.now(), aiNamer(hang, 50));
    assert.ok(Date.now() - t < 2_000);
    assert.ok(aborted);
    assert.equal(made.name, 'Track AEO visibility');
    assert.equal(made.id, 'track-aeo-visibility');
  });

  it('an error or a reply that is not a short name falls back too', async () => {
    const fail: Ask = async () => {
      throw new Error('not logged in');
    };
    for (const ask of [fail, replying('Here are some ideas: Pebble, Stone'), replying('{"name":"A tool that tracks your AEO score daily"}'), replying('{"name":"../etc"}')]) {
      const got = await aiNamer(ask, 1_000)('Pebble journal. A pocket journal of one line a day.');
      assert.deepEqual(got, { name: 'Pebble journal', slug: null, source: 'heuristic' });
    }
  });

  it('the heuristic drops the filler and stops before a relative clause', () => {
    assert.equal(heuristicName('I want to build a tool whcih is used to track AEO'), 'Track AEO');
    assert.equal(heuristicName("I'd like to make a simple app that reminds me to water plants"), 'Reminds me to water plants');
    assert.equal(heuristicName('Idea: a pet sitter marketplace for busy owners'), 'Pet sitter marketplace for busy owners');
    assert.equal(heuristicName("Let's build a Chrome extension which adds AI facecams"), 'Adds AI facecams');
    assert.equal(heuristicName('Pebble journal. A pocket journal of one line a day.'), 'Pebble journal');
    assert.equal(heuristicName('We need a CRM for plumbers that texts customers'), 'CRM for plumbers');
    assert.equal(heuristicName('I want to build a tool whcih is used to track how brands show up in AI answers'), 'Track how brands show up');
    assert.equal(heuristicName('   '), 'New idea');
  });

  it('reads replies strictly and slugs match the name', () => {
    assert.deepEqual(readNameReply('{"name":"Fern Friend","slug":"fern-friend"}'), { name: 'Fern Friend', slug: 'fern-friend' });
    assert.equal(readNameReply('{"name":"One Two Three Four"}'), null);
    assert.equal(readNameReply('{"name":"a/b"}'), null);
    assert.equal(readNameReply('no json'), null);
    assert.equal(slugForName('Fern Friend', 'fernfriend'), 'fernfriend');
    assert.equal(slugForName('Fern Friend', 'something-else'), 'fern-friend');
    assert.equal(slugForName('Fern Friend', null), 'fern-friend');
    assert.match(namePrompt('x'), /1 to 3 words/);
  });

  it('never reaches a real model under the test runner', async () => {
    await assert.rejects(haikuAsk('hi', new AbortController().signal), /test runner/);
  });
});
