import './test-isolate.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PRODWATCH_DEFAULT_SETTINGS, type Anomaly, type ServerEvent } from '@shephrd/shared';
import { listActions } from '../audit.ts';
import type { GhResult, GhRunner } from '../github/gh.ts';
import { redact, redactPersonal } from '../redact.ts';
import { db } from '../store/db.ts';
import { createJournalAdapter } from './adapters/shephrd-journal.ts';
import { anomalyCard, BUTTONS } from './card.ts';
import { buildIssue, IssueOpener, leftoverSecret } from './issue.ts';
import { ProdWatchPipeline } from './pipeline.ts';
import { getResearch } from './pipeline-store.ts';
import { ProdwatchQuery } from './query.ts';
import { ProdWatchScanner } from './scanner.ts';
import { getAnomaly, listAnomalies, listSources, setSettings, upsertSource } from './store.ts';

/**
 * docs/plans/prod-watch.md "Verification": a security grep. Fake secrets, an email and IP addresses ride a journal-style
 * error burst through every stage (anomaly → `[prodwatch]` brief → research prompt → card → issue → fix brief → SSE →
 * audit → console), and none of the literals may appear in anything prod watch stores, sends, shows or logs.
 */

const T0 = Date.parse('2026-12-05T10:00:00Z');
const WS = 'wsec';
const REPO = 'acme/shop';

/** Each literal as it would be pasted; `parts` are the pieces that must not survive either (the secret half of a typed token, the local part of an email). */
const SECRETS = {
  openai: 'sk-proj-QWERTYUIOPASDFGHJKLZXCV0123456789',
  bearer: 'Bearer zq9XyWvUtSrQpOnMlKjIhGfEdCbA',
  github: 'ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6',
  slack: 'xoxb-1234567890-abcdefghijklmnop',
  composio: 'ak_ComposioFakeKey1234567890abcdefgh',
  email: 'jane.doe@customer-corp.example.com',
  ipv4: '203.0.113.77',
  ipv6: '2001:db8:85a3::8a2e:370:7334',
};
const PARTS = ['QWERTYUIOPASDFGHJKLZXCV', 'zq9XyWvUtSrQpOnMlKjIhGfEdCbA', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6', 'abcdefghijklmnop', 'ComposioFakeKey1234567890', 'jane.doe', 'customer-corp.example.com', '8a2e:370:7334'];
const LITERALS = [...Object.values(SECRETS), ...PARTS];

const line = (i: number) =>
  `Uncaught exception: Error: charge ${4000 + i} failed for ${SECRETS.email} from ${SECRETS.ipv4} and ${SECRETS.ipv6} OPENAI_API_KEY=${SECRETS.openai} Authorization: ${SECRETS.bearer} gh=${SECRETS.github} slack=${SECRETS.slack} composio=${SECRETS.composio}`;
const BURST =
  [1, 2, 3, 4, 5, 6]
    .flatMap((i) => [
      { MESSAGE: line(i), PRIORITY: '3', __CURSOR: `s=a;i=${i * 2}`, __REALTIME_TIMESTAMP: String((T0 / 1000 + i) * 1_000_000) },
      { MESSAGE: `    at charge (/srv/shephrd/server/src/pay.ts:${40 + i}:7)`, PRIORITY: '3', __CURSOR: `s=a;i=${i * 2 + 1}`, __REALTIME_TIMESTAMP: String((T0 / 1000 + i) * 1_000_000) },
    ])
    .map((e) => JSON.stringify(e))
    .join('\n') + '\n';
const QUERY_LINES = Array.from({ length: 3 }, (_, i) => `2026-12-05 10:00:0${i} ${line(i)}`).join('\n');

/** Every console method, captured, so a log line carrying a literal fails the test. */
function captureConsole() {
  const out: string[] = [];
  const saved: Record<string, unknown> = {};
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    saved[m] = console[m];
    console[m] = (...args: unknown[]) => void out.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  }
  return {
    out,
    restore: () => {
      for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) console[m] = saved[m] as never;
    },
  };
}

const ok = (stdout: string): GhResult => ({ code: 0, stdout, stderr: '' });

test('redactPersonal: emails and IP addresses go, versions and times stay, and redact() itself is unchanged', () => {
  const t = `mail ${SECRETS.email} v4 ${SECRETS.ipv4} v6 ${SECRETS.ipv6} loop ::1 mapped ::ffff:192.0.2.1`;
  const out = redactPersonal(t);
  for (const bad of [SECRETS.email, SECRETS.ipv4, SECRETS.ipv6, '192.0.2.1', 'jane.doe']) assert.ok(!out.includes(bad), `${bad} survived: ${out}`);
  assert.match(out, /\[email\]/);
  assert.match(out, /\[ip\]/);
  assert.equal(redactPersonal(out), out, 'idempotent');
  // Not addresses: a release, an npm spec, a clock time, a version number, a MAC-less path.
  const keep = 'web@1.4.2 and pkg@2.0.0-beta.1 at 12:30:00 on v1.2.3 in src/a.ts:40:7';
  assert.equal(redactPersonal(keep), keep);
  // Redaction elsewhere is untouched: redact() still has no email/IP rule (changing it would alter other features' output).
  assert.equal(redact(`mail ${SECRETS.email} ${SECRETS.ipv4}`), `mail ${SECRETS.email} ${SECRETS.ipv4}`);
  assert.equal(redactPersonal(null), null);
  assert.equal(redactPersonal(''), '');
});

test('the issue final scan refuses a body that still holds an email or an IP address', () => {
  assert.equal(leftoverSecret('A clean body, web@1.4.2, line 12:30:00.'), null);
  for (const bad of [`contact ${SECRETS.email}`, `from ${SECRETS.ipv4}`, `from ${SECRETS.ipv6}`, `token ${SECRETS.github}`]) assert.ok(leftoverSecret(bad), bad);
  // buildIssue itself already strips them, so a real body passes the scan.
  const a: Anomaly = { id: 'an-x', workspaceId: WS, sourceId: 's', fingerprint: 'f', kind: 'new-error-group', severity: 'high', firstSeen: T0, lastSeen: T0, count: 2, state: 'triaged', cooldownUntil: T0, requestId: null, prUrl: null, issueUrl: null, cardId: null, summary: `New error for ${SECRETS.email}`, evidenceRedacted: [line(1)] };
  const { body } = buildIssue(a, { cause: `from ${SECRETS.ipv4} ${SECRETS.email}`, confidence: 'high', size: 'deep', evidence: [line(2)], suspectFiles: [], proposedFix: undefined } as never, { kind: 'shephrd-journal' });
  assert.equal(leftoverSecret(body), null);
  for (const bad of LITERALS) assert.ok(!body.includes(bad), `${bad} in the issue body`);
});

test('security: no fake secret, email or IP survives burst → anomaly → brief → research → card → issue → fix brief → SSE → audit → logs', async () => {
  const con = captureConsole();
  try {
    db.exec(`DELETE FROM anomalies; DELETE FROM data_sources; DELETE FROM prodwatch_research; DELETE FROM prodwatch_budget;`);
    const events: ServerEvent[] = [];
    const briefs: { workspaceId: string; text: string }[] = [];
    const cards: unknown[] = [];
    const ghCalls: string[][] = [];
    const clock = { now: T0 };
    let seq = 0;
    const gh: GhRunner = async (args) => {
      ghCalls.push(args);
      if (args[0] === 'repo') return ok(JSON.stringify({ nameWithOwner: REPO, visibility: 'PRIVATE' }));
      if (args[0] === 'issue' && args[1] === 'list') return ok('[]');
      if (args[0] === 'issue' && args[1] === 'create') return ok(`https://github.com/${REPO}/issues/9\n`);
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };
    const pipeline = new ProdWatchPipeline({
      now: () => clock.now,
      raiseCard: async (_w, body) => {
        cards.push(body);
        return { requestId: `req_${++seq}`, card: `ask:req_${seq}` };
      },
      sendBrief: (workspaceId, text) => void briefs.push({ workspaceId, text }),
      issues: new IssueOpener({ gh, repoOf: async () => REPO, rootOf: () => '/work/shop' }),
      log: (m) => console.error(m),
    });
    pipeline.publish = () => void events.push({ type: 'prodwatch', state: scanner.state() } as ServerEvent);
    const adapter = createJournalAdapter(async (args) => (args.includes('cat') ? QUERY_LINES : BURST));
    let n = 0;
    const scanner: ProdWatchScanner = new ProdWatchScanner({
      adapters: () => new Map([['shephrd-journal', adapter]]),
      now: () => clock.now,
      newId: () => `an-sec${++n}`,
      emit: (ev) => void events.push(ev),
      onAdmitted: (a) => pipeline.onAdmitted(a),
      onResolved: (a) => pipeline.onResolved(a),
    });
    upsertSource({ id: 'ds-sec', workspaceId: WS, kind: 'shephrd-journal', status: 'connected', evidence: [], connection: { via: 'local', ref: null }, cadenceMs: 120_000, lastScanAt: null, cursor: null, baseline: null, error: null, createdAt: T0 });
    setSettings({ mode: 'on', caps: PRODWATCH_DEFAULT_SETTINGS.caps });

    // burst → anomaly → [prodwatch] brief (research prompt)
    await scanner.tick(clock.now);
    await pipeline.idle();
    const a = listAnomalies()[0]!;
    assert.ok(a, 'the burst raised an anomaly');
    assert.equal(a.state, 'researching');
    assert.equal(briefs.length, 1);
    assert.match(briefs[0]!.text, /Error: charge/, 'the (cleaned) evidence is in the brief');

    // the research Session's prodwatch_query read
    const requestText = JSON.parse(briefs[0]!.text.match(/`request: ("[^`]*")`/)![1]!) as string;
    const logs = await new ProdwatchQuery(() => new Map([['shephrd-journal', adapter]]), () => clock.now).run({ anomalyId: a.id }, { workspaceId: WS, requestText });
    assert.match(logs.data, /Error: charge/);

    // research delivery (deep, with the secrets in the model's own words) → private repo → issue created by itself
    const triage = { cause: `charge fails for ${SECRETS.email} at ${SECRETS.ipv4}; ${SECRETS.openai}`, confidence: 'high', size: 'deep', evidence: [line(9), SECRETS.bearer, SECRETS.ipv6], suspectFiles: ['server/src/pay.ts'], proposedFix: `drop ${SECRETS.github}` };
    pipeline.delivered({ requestId: 'req_r', requestText, text: `prodwatch:${a.id}\nFound it. ${SECRETS.slack}\n\n\`\`\`json\n${JSON.stringify(triage)}\n\`\`\`` });
    await pipeline.idle();
    assert.equal(getAnomaly(a.id)!.state, 'issue-opened');
    const create = ghCalls.find((c) => c[0] === 'issue' && c[1] === 'create')!;
    assert.ok(create, 'the issue was created');
    assert.ok(getResearch(a.id)!.triage);

    // Start work on the issue-opened card → the fix brief
    pipeline.startWork(a.id);
    await pipeline.idle();
    assert.equal(briefs.length, 2);
    assert.match(briefs[1]!.text, / fix: /);

    await new Promise((r) => setImmediate(r));
    const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map((t) => ({ table: t.name, rows: db.prepare(`SELECT * FROM "${t.name}"`).all() }));
    const everywhere = {
      briefs,
      cards,
      events,
      ghCalls,
      logs,
      anomalies: listAnomalies(),
      sources: listSources(),
      research: getResearch(a.id),
      audit: await listActions(500),
      state: scanner.state(),
      tables,
      console: con.out,
    };
    const dump = JSON.stringify(everywhere);
    for (const bad of LITERALS) assert.ok(!dump.includes(bad), `${bad} leaked`);
    // Also in the one place that is not JSON-escaped: the issue body as gh got it.
    const raw = create.join('\n') + briefs.map((b) => b.text).join('\n') + con.out.join('\n');
    for (const bad of LITERALS) assert.ok(!raw.includes(bad), `${bad} leaked (raw)`);
    // Sanity: the checks are not vacuous, the stages did carry cleaned text and the SSE event fired.
    assert.ok(events.some((e) => e.type === 'prodwatch'));
    assert.match(dump, /\[email\]/);
    assert.match(dump, /\[ip\]/);
  } finally {
    con.restore();
  }
});

test('the card offers Start work only once research has triaged the anomaly', () => {
  const a: Anomaly = { id: 'an-card', workspaceId: WS, sourceId: 's', fingerprint: 'f', kind: 'new-error-group', severity: 'high', firstSeen: T0, lastSeen: T0, count: 2, state: 'triaged', cooldownUntil: T0, requestId: null, prUrl: null, issueUrl: null, cardId: null, summary: 'boom', evidenceRedacted: ['x'] };
  const labels = (phase: Parameters<typeof anomalyCard>[2]) => (anomalyCard(a, { kind: 'shephrd-journal' }, phase).choices as { label: string }[]).map((c) => c.label);
  const triage = { cause: 'c', confidence: 'high' as const, size: 'small' as const, evidence: [], suspectFiles: [] };
  for (const phase of [{ kind: 'researching' }, { kind: 'fix-started' }, { kind: 'fix-ready', prUrl: null }] as const) assert.ok(!labels(phase).includes(BUTTONS.startWork), phase.kind);
  for (const phase of [{ kind: 'triaged', triage }, { kind: 'issue-opened', issueUrl: null }, { kind: 'fix-failed', reason: 'x' }] as const) assert.ok(labels(phase as never).includes(BUTTONS.startWork), phase.kind);
});
