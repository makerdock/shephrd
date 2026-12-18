import assert from 'node:assert/strict';
import { test } from 'node:test';
import { config } from '../config.ts';
import { DEFAULT_ENRICH_SETTINGS, ENRICH_HEADING, ENRICH_MAX_CHARS, cleanAddendum, enrichPrompt, enrichQueryOptions, parseEnrichSettings, withEnrichment, type EnrichInput, type EnrichRunner, type EnrichSalvager } from './enrich.ts';

const input: EnrichInput = { prompt: 'Move the pager.\n  Keep   spacing!\n', kind: 'feature', outcome: 'pr', workspaceName: 'shephrd', cwd: '/tmp' };
const quiet = { log: () => {} };

test('the addendum is appended and the original prompt is preserved verbatim', async () => {
  const runner: EnrichRunner = async () => '**Relevant code**: mac/Pager.swift';
  const add = await enrichPrompt(input, { runner, ...quiet });
  const out = withEnrichment(input.prompt, add);
  assert.ok(out.startsWith(input.prompt));
  assert.match(out, new RegExp(`${ENRICH_HEADING}\\n_Advisory`));
  assert.match(out, /mac\/Pager\.swift/);
});

test('the runner sees the prompt, the model and the ledger', async () => {
  let seen = '';
  let model = '';
  await enrichPrompt({ ...input, recent: [{ id: 'req_1', text: 'Esc exists', status: 'done', prs: [{ url: '', number: 273, title: null }] }] }, { runner: async (a) => ((seen = a.user), (model = a.model), 'x'), ...quiet });
  assert.match(seen, /Keep {3}spacing/);
  assert.match(seen, /req_1 \[done\] Esc exists \(PR #273\)/);
  assert.equal(model, 'claude-sonnet-5-5');
});

test('errors, empty answers and a missing SDK fall back to the original prompt and log one line', async () => {
  const lines: string[] = [];
  const log = (l: string) => lines.push(l);
  assert.equal(await enrichPrompt(input, { runner: async () => { throw new Error('no sdk'); }, log }), null);
  assert.equal(await enrichPrompt(input, { runner: async () => '  ', log }), null);
  assert.equal(lines.length, 2);
  assert.equal(withEnrichment(input.prompt, null), input.prompt);
});

test('a hung run times out and aborts the runner', async () => {
  let aborted = false;
  const lines: string[] = [];
  const runner: EnrichRunner = ({ signal }) => new Promise(() => signal.addEventListener('abort', () => (aborted = true)));
  const add = await enrichPrompt(input, { runner, settings: { ...DEFAULT_ENRICH_SETTINGS, timeoutSeconds: 0.05 }, log: (l) => lines.push(l) });
  assert.equal(add, null);
  assert.equal(aborted, true);
  assert.match(lines[0] ?? "", /timed out/);
});

test('a spawn that failed stops the pass: the runner is aborted, nothing is salvaged, null', async () => {
  const ac = new AbortController();
  const lines: string[] = [];
  let aborted = false;
  let salvaged = false;
  const runner: EnrichRunner = ({ signal, notes }) => (notes.push('found'), new Promise(() => signal.addEventListener('abort', () => (aborted = true))));
  const pass = enrichPrompt(input, { runner, salvager: async () => ((salvaged = true), 'x'), signal: ac.signal, log: (l) => lines.push(l) });
  ac.abort();
  assert.equal(await pass, null);
  assert.deepEqual([aborted, salvaged], [true, false]);
  assert.match(lines[0] ?? '', /\[enrich\] stopped after .*cancelled/);
});

test('disabled in settings never runs the runner', async () => {
  let ran = false;
  const add = await enrichPrompt(input, { settings: { ...DEFAULT_ENRICH_SETTINGS, enabled: false }, runner: async () => ((ran = true), 'x'), ...quiet });
  assert.equal(add, null);
  assert.equal(ran, false);
});

test('output is capped on a line boundary and a self-added heading is dropped', () => {
  const long = Array.from({ length: 400 }, (_, i) => `line ${i} of context`).join('\n');
  const out = cleanAddendum(long)!;
  assert.ok(out.length <= ENRICH_MAX_CHARS + 20);
  assert.match(out, /\(truncated\)$/);
  assert.equal(cleanAddendum('## Context Shephrd found\n\nbody'), 'body');
});

test('settings parse keeps valid fields only', () => {
  assert.deepEqual(parseEnrichSettings({ enabled: false, model: ' m ', timeoutSeconds: 90, junk: 1 }), { enabled: false, model: 'm', timeoutSeconds: 90 });
  assert.deepEqual(parseEnrichSettings({ timeoutSeconds: 1 }), {});
  assert.equal(parseEnrichSettings([]), null);
});

test('the SDK pass uses the machine login: no API key, herdr identity stripped, read-only tools, bounded turns', async () => {
  process.env.HERDR_PANE_ID = 'p1';
  const o = enrichQueryOptions({ system: 's', cwd: '/tmp', model: 'm', abortController: new AbortController() });
  assert.equal('apiKey' in o, false);
  assert.equal(o.env.HERDR_PANE_ID, undefined);
  assert.deepEqual(o.tools, ['Read', 'Grep', 'Glob', 'Bash']);
  assert.equal(o.maxTurns, config.enrichMaxTurns);
  assert.equal(config.enrichMaxTurns >= 4, true);
  assert.equal(o.persistSession, false);
  assert.equal((await o.canUseTool('Bash', { command: 'git log -3' })).behavior, 'allow');
  for (const command of ['git push origin HEAD', 'git fetch', 'rm -rf x', 'echo hi > f', 'gh pr merge 1']) assert.equal((await o.canUseTool('Bash', { command })).behavior, 'deny', command);
  assert.equal((await o.canUseTool('Edit', {})).behavior, 'deny');
});

test('max turns with findings in hand is salvaged into an addendum, and success is logged with size and duration', async () => {
  const lines: string[] = [];
  const runner: EnrichRunner = async ({ notes }) => {
    notes.push('[tool call] Grep enrich', '[tool result]\nserver/src/workspace-agent/enrich.ts:116');
    throw new Error('Claude Code returned an error result: Reached maximum number of turns (12)');
  };
  let seenNotes = '';
  const salvager: EnrichSalvager = async ({ notes }) => ((seenNotes = notes.join('\n')), '**Relevant code**: server/src/workspace-agent/enrich.ts:116');
  const add = await enrichPrompt(input, { runner, salvager, log: (l) => lines.push(l) });
  assert.match(add ?? '', /enrich\.ts:116/);
  assert.match(seenNotes, /Grep enrich/);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^\[enrich\] ok \(salvaged after: .*maximum number of turns.*\): \d+ bytes in [\d.]+s$/);
});

test('a timeout with findings is salvaged too; without findings it is skipped; a failed salvage is skipped', async () => {
  const slow = (push: boolean): EnrichRunner => ({ signal, notes }) => new Promise(() => { if (push) notes.push('found x'); signal.addEventListener('abort', () => {}); });
  const settings = { ...DEFAULT_ENRICH_SETTINGS, timeoutSeconds: 0.05 };
  const lines: string[] = [];
  const log = (l: string) => lines.push(l);
  assert.equal(await enrichPrompt(input, { settings, runner: slow(true), salvager: async () => 'salvaged body', log }), 'salvaged body');
  let salvaged = false;
  assert.equal(await enrichPrompt(input, { settings, runner: slow(false), salvager: async () => ((salvaged = true), 'x'), log }), null);
  assert.equal(salvaged, false);
  assert.equal(await enrichPrompt(input, { settings, runner: slow(true), salvager: async () => { throw new Error('boom'); }, log }), null);
  assert.match(lines.at(-1)!, /salvage failed: boom/);
});

test('the system prompt caps tool calls', () => {
  let sys = '';
  return enrichPrompt(input, { runner: async (a) => ((sys = a.system), 'x'), log: () => {} }).then(() => assert.match(sys, /at most 5 tool calls/));
});
