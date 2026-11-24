import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { ServerEvent } from '@shephrd/shared';
import { REDACTED, countSecrets, redact, redactDeep, redactStored } from './redact.ts';
import { Activity } from './workspace-agent/activity.ts';
import { recall, remember } from './workspace-agent/ledger.ts';
import { wireReports } from './workspace-agent/reports.ts';
import { addPost, listPosts } from './feed/store.ts';
import { db } from './store/db.ts';
import { purgeDataFiles, purgeDatabase, runPurgeOnce } from './store/purge-secrets.ts';
import { redactJsonBodies, sseFrame } from './http/redact-out.ts';

// Runs under `npm test` (a temp SHEPHRD_DATA_DIR). Every token here is fake and built at run time, so no real-looking
// secret sits in the source: `fake(prefix, n)` is the prefix plus n filler characters.
const fake = (prefix: string, n = 40, fill = 'Xy7') => prefix + fill.repeat(Math.ceil(n / fill.length)).slice(0, n);

const SHAPES: { name: string; secret: string; text: (s: string) => string; keeps: string }[] = [
  { name: 'Claude OAuth token', secret: fake('sk-ant-' + 'oat01-', 60), text: (s) => `CLAUDE_CODE_OAUTH_TOKEN=${s} claude -p "hi"`, keeps: 'sk-ant-oat01-…' },
  { name: 'Anthropic API key', secret: fake('sk-ant-' + 'api03-', 60), text: (s) => `curl -H "x-api-key: ${s}" https://api.example`, keeps: 'sk-ant-api03-…' },
  { name: 'GitHub classic token', secret: fake('gh' + 'p_', 36), text: (s) => `git clone https://${s}@github.com/o/r`, keeps: 'ghp_…' },
  { name: 'GitHub app token', secret: fake('gh' + 's_', 36), text: (s) => `echo ${s} | gh auth login --with-token`, keeps: 'ghs_…' },
  { name: 'GitHub fine-grained PAT', secret: fake('github_' + 'pat_', 60), text: (s) => `token ${s}`, keeps: 'github_pat_…' },
  { name: 'AWS access key id', secret: 'AK' + 'IA' + 'Q'.repeat(16), text: (s) => `aws configure set aws_access_key_id ${s}`, keeps: 'AKIAQQ…' },
  { name: 'AWS secret (assignment)', secret: fake('', 40, 'wJa/K7+'), text: (s) => `AWS_SECRET_ACCESS_KEY=${s} aws s3 ls`, keeps: 'AWS_SECRET_ACCESS_KEY=' },
  { name: 'Composio API key', secret: fake('a' + 'k_', 24), text: (s) => `Composio key ${s} saved`, keeps: 'ak_…' },
  { name: 'Slack bot token', secret: fake('xo' + 'xb-', 40, '12-ab'), text: (s) => `SLACK=${s}`, keeps: 'xoxb-…' },
  { name: 'Bearer token', secret: fake('', 32, 'eyJ.a_'), text: (s) => `fetch(u, { headers: { Authorization: "Bearer ${s}" } })`, keeps: 'Bearer ' },
  { name: 'Authorization: Basic', secret: fake('', 24, 'dXN='), text: (s) => `curl -H 'Authorization: Basic ${s}'`, keeps: 'Authorization: Basic ' },
  { name: '*_TOKEN= assignment', secret: fake('', 30, 'a1B2'), text: (s) => `export NPM_TOKEN=${s}`, keeps: 'NPM_TOKEN=' },
  { name: '*_KEY= assignment', secret: fake('', 30, 'k9Z'), text: (s) => `STRIPE_SECRET_KEY="${s}" node app.js`, keeps: 'STRIPE_SECRET_KEY="' },
  { name: 'PASSWORD= assignment', secret: fake('', 14, 'pw0!'), text: (s) => `DB_PASSWORD=${s} psql`, keeps: 'DB_PASSWORD=' },
  { name: '--token flag', secret: fake('', 32, 'T0k'), text: (s) => `vercel deploy --token ${s} --prod`, keeps: '--token ' },
  { name: '--password= flag', secret: fake('', 16, 'Pw9'), text: (s) => `mysql --password=${s} -u root`, keeps: '--password=' },
  {
    name: 'PEM private key',
    secret: fake('MIIEvQIBADANBgkqhkiG9w0BAQEFAASC', 120, 'AbC+/'),
    text: (s) => `cat <<EOF\n-----BEGIN PRIVATE KEY-----\n${s}\n-----END PRIVATE KEY-----\nEOF`,
    keeps: '-----BEGIN PRIVATE KEY-----',
  },
];

for (const shape of SHAPES) {
  test(`redacts a ${shape.name}`, () => {
    const text = shape.text(shape.secret);
    const out = redact(text);
    assert.ok(!out.includes(shape.secret), out);
    assert.ok(out.includes(REDACTED), out);
    assert.ok(out.includes(shape.keeps), `keeps "${shape.keeps}": ${out}`);
    assert.equal(redact(out), out, 'idempotent');
    assert.ok(countSecrets(text) >= 1);
    assert.equal(countSecrets(out), 0);
  });
}

test('leaves ordinary commands, code and env references alone', () => {
  for (const s of [
    'npm run test -- --watch',
    'git commit -m "fix: token refresh"',
    'const token = makeToken(user); return token;',
    'export GH_TOKEN=$GITHUB_TOKEN',
    'TOKEN=${{ secrets.GH }} gh pr list',
    'the sk-ant prefix and the word password',
  ]) {
    assert.equal(redact(s), s);
  }
});

test('redactStored keeps JSON valid and redactDeep keeps clean objects as-is', () => {
  const secret = fake('sk-ant-' + 'oat01-', 50);
  const stored = JSON.stringify({ text: `ran: X_TOKEN=${secret}`, nested: [{ cmd: `curl -H "Authorization: Bearer ${secret}"` }] });
  const clean = redactStored(stored);
  assert.ok(!clean.includes(secret));
  const parsed = JSON.parse(clean) as { text: string; nested: { cmd: string }[] };
  assert.ok(parsed.nested[0]!.cmd.includes('Bearer sk-ant-oat01-…[redacted]'));
  const plain = { a: 'hello', b: [1, 'two'] };
  assert.equal(redactDeep(plain), plain);
});

// ---- Ingestion ---------------------------------------------------------------------------------

function fakeFleet() {
  const o = { id: `w1:${randomUUID().slice(0, 6)}`, workspaceId: 'w1', name: 'demo', level: 'project', session: null, agents: [{ paneId: 'p1' }] };
  return { o, fleet: { refreshNow() {}, orchestratorOf: () => o } as unknown as ConstructorParameters<typeof Activity>[0] };
}

test('activity lines never carry a token (the reported bug)', () => {
  const secret = fake('sk-ant-' + 'oat01-', 60);
  const { o, fleet } = fakeFleet();
  const facts: string[] = [];
  const a = new Activity(fleet, (_w, _r, f) => facts.push(f));
  a.record({ event: 'PostToolUse', paneId: 'p1', tool: 'Bash', input: `CLAUDE_CODE_OAUTH_TOKEN=${secret} claude -p "go"` });
  a.record({ event: 'UserPromptSubmit', paneId: 'p1', prompt: `use ${secret} for auth` });
  a.record({ event: 'PostToolUse', paneId: 'p1', tool: 'Bash', input: `git commit -m "add GH_TOKEN=${fake('gh' + 'p_', 36)}"` });
  const lines = a.recent(o.id).map((l) => l.text);
  assert.equal(lines.length, 3);
  for (const l of [...lines, ...facts]) {
    assert.ok(!l.includes(secret) && !/gh[p]_Xy7/.test(l), l);
  }
  assert.match(lines[0]!, /^Bash CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-…\[redacted\]/);
  assert.ok(facts.some((f) => f.includes('committed')), 'the commit is still reported');
});

test('[report] facts and their memory are redacted before they are batched or stored', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const secret = fake('gh' + 'o_', 36);
    const reported: string[] = [];
    const fleet = { on() {}, state: { workspaces: [] }, orchestrators: () => [] } as unknown as Parameters<typeof wireReports>[0];
    const agents = { get: () => ({ report: (m: string) => reported.push(m) }) } as unknown as Parameters<typeof wireReports>[1];
    const note = wireReports(fleet, agents);
    const ws = `ws-${randomUUID().slice(0, 8)}`;
    note(ws, 't1', `Session "x" said: export GH_TOKEN=${secret} then pushed`);
    mock.timers.tick(60_000);
    assert.equal(reported.length, 1);
    assert.ok(!reported[0]!.includes(secret), reported[0]);
    const hits = recall('pushed', ws);
    assert.equal(hits.length, 1);
    assert.ok(!hits[0]!.text.includes(secret), hits[0]!.text);
  } finally {
    mock.timers.reset();
  }
});

test('recall memory and every DB write are redacted (store/db.ts)', () => {
  const ws = `ws-${randomUUID().slice(0, 8)}`;
  const secret = fake('sk-ant-' + 'api03-', 60);
  remember({ kind: 'reply', ref: 't1', workspaceId: ws, text: `deployed with ANTHROPIC_API_KEY=${secret} ok` });
  const hits = recall('deployed', ws);
  assert.ok(hits[0]!.text.includes('ANTHROPIC_API_KEY=sk-ant-api03-…[redacted]'), hits[0]!.text);
  // A store that does not redact itself (the feed) is still covered by the statement wrapper.
  addPost({ workspaceId: ws, kind: 'finished', paneId: null, orchestratorId: null, author: 'a', role: 'orchestrator', text: `Bearer ${fake('', 30)}`, detail: JSON.stringify({ cmd: `--token ${fake('', 30)}` }) });
  const raw = db.prepare(`SELECT text, detail FROM feed WHERE namespace_id = ?`).get(ws) as { text: string; detail: string };
  assert.equal(raw.text, 'Bearer [redacted]');
  assert.equal((JSON.parse(raw.detail) as { cmd: string }).cmd, '--token [redacted]');
  assert.equal(listPosts(ws)[0]!.text, 'Bearer [redacted]');
});

// ---- Render ------------------------------------------------------------------------------------

test('SSE frames are redacted', () => {
  const secret = fake('sk-ant-' + 'oat01-', 60);
  const ev = { type: 'messages', paneIds: ['p1'], sessionId: 's', messages: [{ id: 'm', role: 'assistant', text: `running CLAUDE_CODE_OAUTH_TOKEN=${secret}` }] } as unknown as ServerEvent;
  const frame = sseFrame(ev);
  assert.ok(frame.startsWith('data: ') && frame.endsWith('\n\n'));
  assert.ok(!frame.includes(secret));
  const body = JSON.parse(frame.slice(6)) as { messages: { text: string }[] };
  assert.equal(body.messages[0]!.text, 'running CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-…[redacted]');
});

test('JSON responses (Mac app and LAN routes) are redacted', () => {
  const secret = fake('xo' + 'xp-', 40, '9-ab');
  let sent: unknown;
  const res = { json: (b: unknown) => ((sent = b), res) } as unknown as Parameters<typeof redactJsonBodies>[1];
  let called = false;
  redactJsonBodies({} as Parameters<typeof redactJsonBodies>[0], res, () => (called = true));
  assert.ok(called);
  res.json({ hits: [{ text: `slack ${secret}` }] });
  assert.deepEqual(sent, { hits: [{ text: 'slack xoxp-…[redacted]' }] });
});

// ---- Purge -------------------------------------------------------------------------------------

test('purge redacts rows written before redaction existed, FTS memory included, and runs once', () => {
  const secret = fake('sk-ant-' + 'oat01-', 60);
  const legacy = new DatabaseSync(':memory:');
  legacy.exec(`
    CREATE TABLE requests (id TEXT PRIMARY KEY, json TEXT NOT NULL);
    CREATE TABLE feed (id INTEGER PRIMARY KEY, text TEXT, n INTEGER);
    CREATE VIRTUAL TABLE memory USING fts5(text, kind UNINDEXED);
  `);
  legacy.prepare(`INSERT INTO requests VALUES (?, ?)`).run('r1', JSON.stringify({ text: `ran X_TOKEN=${secret}`, prompt: 'ok' }));
  legacy.prepare(`INSERT INTO feed (text, n) VALUES (?, ?), (?, ?)`).run(`0m ago: Bash CLAUDE_CODE_OAUTH_TOKEN=${secret} claude`, 1, 'clean line', 2);
  legacy.prepare(`INSERT INTO memory (text, kind) VALUES (?, ?)`).run(`report: Bearer ${secret}`, 'report');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-purge-'));
  try {
    fs.mkdirSync(path.join(tmp, 'triage'));
    fs.mkdirSync(path.join(tmp, 'worktrees'));
    fs.writeFileSync(path.join(tmp, 'triage', 'checks.jsonl'), `${JSON.stringify({ facts: `GH_TOKEN=${secret}` })}\n{"ok":1}\n`);
    fs.writeFileSync(path.join(tmp, 'worktrees', 'x.log'), `--token ${secret}\n`);

    const tables = purgeDatabase(legacy);
    assert.deepEqual(Object.keys(tables).sort(), ['feed', 'memory', 'requests']);
    assert.deepEqual(tables.feed, { rows: 1, secrets: 1 });
    const all = [
      ...(legacy.prepare(`SELECT json AS t FROM requests`).all() as { t: string }[]),
      ...(legacy.prepare(`SELECT text AS t FROM feed`).all() as { t: string }[]),
      ...(legacy.prepare(`SELECT text AS t FROM memory`).all() as { t: string }[]),
    ].map((r) => r.t);
    assert.ok(all.every((t) => !t.includes(secret)), all.join('\n'));
    assert.equal((JSON.parse(all[0]!) as { text: string }).text, 'ran X_TOKEN=sk-ant-oat01-…[redacted]');
    // FTS still finds the redacted row.
    assert.equal((legacy.prepare(`SELECT count(*) AS n FROM memory WHERE memory MATCH 'report'`).get() as { n: number }).n, 1);

    const files = purgeDataFiles(tmp);
    assert.deepEqual(files, { [path.join('triage', 'checks.jsonl')]: { lines: 1, secrets: 1 } });
    assert.ok(!fs.readFileSync(path.join(tmp, 'triage', 'checks.jsonl'), 'utf8').includes(secret));
    assert.ok(fs.readFileSync(path.join(tmp, 'worktrees', 'x.log'), 'utf8').includes(secret), 'git worktrees are not Shephrd records');

    assert.ok(runPurgeOnce(legacy, tmp), 'first run purges');
    assert.equal(runPurgeOnce(legacy, tmp), null, 'second run is a no-op');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
