import './test-isolate.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PRODWATCH_DEFAULT_SETTINGS, type Anomaly, type Workspace } from '@shephrd/shared';
import { listActions } from '../audit.ts';
import type { GhResult, GhRunner } from '../github/gh.ts';
import { SecretRequests } from '../secrets/requests.ts';
import { db } from '../store/db.ts';
import { Connector } from './connect.ts';
import { IssueOpener } from './issue.ts';
import { ProdWatchPipeline } from './pipeline.ts';
import { saveAnomaly, setSettings, upsertSource } from './store.ts';
import { startResearch } from './pipeline-store.ts';

/**
 * T19 audit check: connect, decline, undecline, disconnect, the auto-spawned research Session, the fix Session, the
 * issue and Start work each leave exactly ONE audit row, and no row carries a secret or a body.
 */

const T0 = Date.parse('2026-12-05T10:00:00Z');
const WS = { id: 'w-audit', name: 'Audit', root: '/work/audit', orchestrators: [] } as unknown as Workspace;
const KEY = 'sntrys_AUDITFAKE_token_0123456789abcdef';
const ok = (stdout: string): GhResult => ({ code: 0, stdout, stderr: '' });

const src = (id: string, kind: 'sentry' | 'shephrd-journal', status: 'detected' | 'connected' = 'detected') =>
  upsertSource({ id, workspaceId: WS.id, kind, status, evidence: [`package.json: ${kind}`], connection: status === 'connected' ? { via: 'local', ref: null } : null, cadenceMs: 60_000, lastScanAt: null, cursor: null, baseline: null, error: null, createdAt: T0 });

test('each user and server action leaves exactly one audit row, with no secret or body in it', async () => {
  db.exec(`DELETE FROM anomalies; DELETE FROM data_sources; DELETE FROM prodwatch_research; DELETE FROM prodwatch_cards; DELETE FROM prodwatch_budget;`);
  setSettings({ mode: 'on', caps: PRODWATCH_DEFAULT_SETTINGS.caps });

  // ---- connect / decline / undecline / disconnect
  const keys = new Map<string, string>([['prodwatch-sentry', KEY]]);
  const c = new Connector({
    workspaces: () => [WS],
    raiseCard: async () => ({ requestId: 'req_c', card: 'ask:req_c' }),
    resolveCard: () => {},
    composio: { key: () => null, isConnected: async () => false, connect: async () => 'https://connect.composio.dev/link/x' },
    secretRequests: new SecretRequests(),
    keyValue: (id) => keys.get(id) ?? null,
    emit: () => {},
  });
  const journal = src('ds-j', 'shephrd-journal');
  const sentry = src('ds-s', 'sentry');
  await c.connect(journal.id, 'auto'); // local: connects at once
  await c.decline(sentry.id);
  await c.undecline(sentry.id);
  await c.connect(sentry.id, 'secret'); // the key is already saved: connects at once
  await c.disconnect(sentry.id);

  // ---- research auto-spawn, issue creation, Start work (fix Session)
  const gh: GhRunner = async (args) =>
    args[0] === 'repo' ? ok(JSON.stringify({ nameWithOwner: 'acme/shop', visibility: 'PRIVATE' })) : args[1] === 'list' ? ok('[]') : ok('https://github.com/acme/shop/issues/3\n');
  const p = new ProdWatchPipeline({
    now: () => T0,
    raiseCard: async () => ({ requestId: 'req_p', card: 'ask:req_p' }),
    sendBrief: () => {},
    issues: new IssueOpener({ gh, repoOf: async () => 'acme/shop', rootOf: () => '/work/audit' }),
  });
  p.publish = () => {};
  const a: Anomaly = { id: 'an-audit1', workspaceId: WS.id, sourceId: journal.id, fingerprint: 'fp-audit', kind: 'new-error-group', severity: 'high', firstSeen: T0, lastSeen: T0, count: 5, state: 'open', cooldownUntil: T0 + 86_400_000, requestId: null, prUrl: null, issueUrl: null, cardId: null, summary: 'New error: boom', evidenceRedacted: ['TypeError: boom\n    at f (client.ts:1)'] };
  saveAnomaly(a);
  p.onAdmitted(a); // → research-spawn
  await p.idle();
  startResearch(a.id, T0);
  p.delivered({ requestId: 'req_r', requestText: `prodwatch:${a.id}`, text: `prodwatch:${a.id}\nok\n\n\`\`\`json\n${JSON.stringify({ cause: 'SECRET-BODY-CAUSE race in the queue', confidence: 'high', size: 'deep', evidence: ['SECRET-BODY-EVIDENCE'], suspectFiles: ['server/src/queue.ts'], proposedFix: 'x' })}\n\`\`\`` }); // → research-delivered + issue-open
  await p.idle();
  p.startWork(a.id); // → start-work + fix-spawn
  p.startWork(a.id); // a second click changes nothing
  await p.idle();
  await new Promise((r) => setImmediate(r));

  const rows = (await listActions(500)).filter((r) => r.who === 'prodwatch');
  const count = (what: string, target: string) => rows.filter((r) => r.what === what && r.target === target && r.outcome === 'ok').length;
  const dbg = rows.map((r) => `${r.what}@${r.target}`).join(', ');
  assert.equal(count('connect', `${WS.id}:shephrd-journal`), 1, dbg);
  assert.equal(count('connect', `${WS.id}:sentry`), 1, dbg);
  assert.equal(count('decline', `${WS.id}:sentry`), 1, dbg);
  assert.equal(count('undecline', `${WS.id}:sentry`), 1, dbg);
  assert.equal(count('disconnect', `${WS.id}:sentry`), 1, dbg);
  assert.equal(count('research-spawn', WS.id), 1, dbg);
  assert.equal(count('issue-open', WS.id), 1, dbg);
  assert.equal(count('start-work', WS.id), 1, dbg);
  assert.equal(count('fix-spawn', WS.id), 1, dbg);

  // Nothing in a row but a short fact: no key, no cause or evidence body, no card text.
  const dump = JSON.stringify(rows);
  for (const bad of [KEY, 'SECRET-BODY-CAUSE', 'SECRET-BODY-EVIDENCE', 'boom', 'queue.ts']) assert.ok(!dump.includes(bad), `${bad} in an audit row`);
  assert.ok(rows.every((r) => r.detail.length <= 200), 'details stay short');
});
