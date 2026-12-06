/**
 * `npm run qa:prodwatch -w @shephrd/server`: the Prod watch proof run (docs/plans/prod-watch.md "Verification"), over a REAL
 * local HTTP server. One fake Workspace (the Shephrd repo itself) behind the real routers, the real `localOnly` guard, the real
 * scanner, pipeline, cards, audit and SQLite. Only three things are stand-ins, all injected through the seams the tests use:
 * the journal's runner (a synthetic error burst carrying fake secrets, an email and IPs), the Workspace agent (it captures
 * the `[prodwatch]` briefs; nothing spawns a Session) and herdr (absent: the Workspace list is fixed).
 *
 * Prints the transcript (ANSI colours; `PROOF_PLAIN=1` for none). Env: QA_PORT (default 4859; 4848 and 3000 are refused),
 * SHEPHRD_DATA_DIR (default: a new temp dir; the live data dir is refused). Exits 1 when a fake secret shows in the output.
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const port = Number(process.env.QA_PORT ?? 4859);
if ([4848, 3000].includes(port)) throw new Error(`refusing port ${port}: that is the live API or the web dev server`);
process.env.SHEPHRD_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-qa-prodwatch-'));
if (path.resolve(process.env.SHEPHRD_DATA_DIR) === path.join(os.homedir(), '.shephrd')) throw new Error('refusing the live data dir');

const { default: express } = await import('express');
const { PRODWATCH_DEFAULT_SETTINGS } = await import('@shephrd/shared');
type ServerEvent = import('@shephrd/shared').ServerEvent;
const { localOnly } = await import('../src/http/guard.ts');
const { listActions } = await import('../src/audit.ts');
const { createJournalAdapter } = await import('../src/prodwatch/adapters/shephrd-journal.ts');
const { anomalyRouter } = await import('../src/prodwatch/anomaly-routes.ts');
const { deliveryTap, reportTap } = await import('../src/prodwatch/pipeline.ts');
const { livePipeline } = await import('../src/prodwatch/pipeline-wire.ts');
const { prodwatchRouter, ensureJournalSource, shephrdWorkspaces } = await import('../src/prodwatch/routes.ts');
const { ProdWatchScanner } = await import('../src/prodwatch/scanner.ts');
const { prodwatchSettingsRouter } = await import('../src/prodwatch/settings-route.ts');
const { setSettings } = await import('../src/prodwatch/store.ts');
const { getRequest } = await import('../src/workspace-agent/ledger.ts');
const { openCardSummaries } = await import('../src/workspace-agent/chat-ask.ts');

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WS = 'ws-shephrd';

// ---- the synthetic journal burst ----------------------------------------------------------------------------------------
const FAKE = { openai: 'sk-proj-QWERTYUIOPASDFGHJKLZXCV0123456789', bearer: 'zq9XyWvUtSrQpOnMlKjIhGfEdCbA', email: 'jane.doe@customer-corp.example.com', ipv4: '203.0.113.77', ipv6: '2001:db8:85a3::8a2e:370:7334' };
const burstLine = (i: number) => `Uncaught exception: TypeError: Cannot read properties of undefined (reading 'id') for ${FAKE.email} from ${FAKE.ipv4} ${FAKE.ipv6} OPENAI_API_KEY=${FAKE.openai} Authorization: Bearer ${FAKE.bearer} (request ${4000 + i})`;
const BURST =
  Array.from({ length: 6 }, (_, i) => [
    { MESSAGE: burstLine(i), PRIORITY: '3', __CURSOR: `s=a;i=${i * 2}`, __REALTIME_TIMESTAMP: String((Date.now() + i) * 1000) },
    { MESSAGE: `    at Fleet.refresh (/srv/shephrd/server/src/fleet.ts:${210 + i}:9)`, PRIORITY: '3', __CURSOR: `s=a;i=${i * 2 + 1}`, __REALTIME_TIMESTAMP: String((Date.now() + i) * 1000) },
  ])
    .flat()
    .map((e) => JSON.stringify(e))
    .join('\n') + '\n';
const burst2Line = (i: number) => `Uncaught exception: RangeError: Maximum call stack size exceeded in queue.drain for ${FAKE.email} (job ${900 + i})`;
const BURST2 =
  Array.from({ length: 5 }, (_, i) => [
    { MESSAGE: burst2Line(i), PRIORITY: '3', __CURSOR: `s=b;i=${i * 2}`, __REALTIME_TIMESTAMP: String((Date.now() + i) * 1000) },
    { MESSAGE: `    at drain (/srv/shephrd/server/src/queue.ts:${60 + i}:5)`, PRIORITY: '3', __CURSOR: `s=b;i=${i * 2 + 1}`, __REALTIME_TIMESTAMP: String((Date.now() + i) * 1000) },
  ])
    .flat()
    .map((e) => JSON.stringify(e))
    .join('\n') + '\n';
let phase: 'quiet' | 'burst' | 'burst2' = 'quiet';
const journal = createJournalAdapter(async (args) => (args.includes('cat') ? Array.from({ length: 3 }, (_, i) => burstLine(i)).join('\n') : phase === 'burst' ? BURST : phase === 'burst2' ? BURST2 : ''));

// ---- the real server -----------------------------------------------------------------------------------------------------
const events: ServerEvent[] = [];
const briefs: { text: string; tag: string }[] = [];
const fleet = Object.assign(new EventEmitter(), { state: { workspaces: [{ id: WS, name: 'shephrd', root: repoRoot, orchestrators: [] }] }, orchestrators: () => [] });
fleet.on('event', (ev: ServerEvent) => events.push(ev));
const pipeline = livePipeline(fleet as never, { get: () => ({ report: (text: string, tag: string) => void briefs.push({ text, tag }) }) } as never);
const scanner = new ProdWatchScanner({
  adapters: () => new Map([['shephrd-journal', journal]]),
  emit: (ev) => fleet.emit('event', ev),
  ensureSources: (now) => void ensureJournalSource(shephrdWorkspaces(fleet.state.workspaces), now, 'linux'),
  onAdmitted: (a) => pipeline.onAdmitted(a),
  onResolved: (a) => pipeline.onResolved(a),
});
const app = express();
app.use(localOnly);
app.use(express.json());
app.use('/api', prodwatchSettingsRouter({ emit: (ev) => fleet.emit('event', ev) }), prodwatchRouter(fleet as never, { scanner, pipeline, start: false }), anomalyRouter(pipeline));
const server = await new Promise<import('node:http').Server>((resolve) => {
  const s = app.listen(port, '127.0.0.1', () => resolve(s));
});

// ---- the transcript ----------------------------------------------------------------------------------------------------
const plain = process.env.PROOF_PLAIN === '1';
const c = (code: string, s: string) => (plain ? s : `\x1b[${code}m${s}\x1b[0m`);
const out: string[] = [];
const say = (s = '') => {
  out.push(s);
  console.log(s);
};
const step = (n: number, title: string) => say(`\n${c('1;33', `━━ ${n}. ${title} `.padEnd(100, '━'))}`);
const note = (s: string) => say(c('2', `   ${s}`));
async function http(method: string, p: string, body?: unknown, show: (j: any) => unknown = (j) => j): Promise<any> {
  say(c('36', `$ curl -s${method === 'GET' ? '' : ` -X ${method} -H 'X-Shephrd: 1' -H 'Content-Type: application/json'${body === undefined ? '' : ` -d '${JSON.stringify(body)}'`}`} localhost:${port}/api${p}`));
  const res = await fetch(`http://127.0.0.1:${port}/api${p}`, { method, headers: { 'X-Shephrd': '1', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const j = await res.json();
  say(JSON.stringify(show(j), null, 2));
  if (!res.ok) say(c('31', `   HTTP ${res.status}`));
  return j;
}
const cardOf = (cardId: string | null) => {
  if (!cardId) return null;
  const r = getRequest(cardId.slice(4))!;
  return { card: cardId, headline: r.chat!.headline, choices: r.chat!.choices!.map((x) => x.label + (x.recommended ? ' (recommended)' : '')), context: r.chat!.context };
};
const compact = (j: any) => ({ mode: j.settings.mode, lastTickAt: j.state.lastTickAt ? 'set' : null, sources: j.state.sources.map((s: any) => ({ id: s.id, kind: s.kind, status: s.status })), anomalies: j.state.anomalies.map((a: any) => ({ id: a.id, state: a.state, severity: a.severity, count: a.count, summary: a.summary, evidenceRedacted: a.evidenceRedacted, cardId: a.cardId })) });

say(c('1;32', `Prod watch proof run: real server on 127.0.0.1:${port} · data dir ${process.env.SHEPHRD_DATA_DIR} · journal = injected fixture`));

step(1, 'Before: Prod watch is on its default, Detect-only, with the local journal as the one source');
setSettings({ mode: 'detect-only', caps: PRODWATCH_DEFAULT_SETTINGS.caps });
await scanner.tick();
await http('GET', '/prodwatch', undefined, compact);

step(2, 'A synthetic error burst lands in the journal; one scan tick later it is an anomaly (Detect-only: no brief, no Session)');
phase = 'burst';
const t0 = Date.now() + 130_000;
await scanner.tick(t0);
const anomalies = await http('GET', '/prodwatch', undefined, compact);
const id: string = anomalies.state.anomalies[0].id;
note(`[prodwatch] briefs sent to the Workspace agent so far: ${briefs.length}`);

step(3, 'Switch Prod watch On: the server sends the [prodwatch] brief and writes the card ("researching")');
await http('PUT', '/prodwatch/settings', { mode: 'on' });
await pipeline.tick();
await pipeline.idle();
say(c('35', `[prodwatch] brief to the Workspace agent (tag "${briefs[0]!.tag}"), evidence redacted and fenced as data:`));
say(briefs[0]!.text.split('\n').slice(0, 18).join('\n') + c('2', '\n   … (brief continues: research steps, the delivery format, no-secrets rules)'));
const researching = await http('GET', `/anomalies/${id}`, undefined, (a) => ({ id: a.id, state: a.state, cardId: a.cardId }));
say(c('35', 'The card in Needs-you:'));
say(JSON.stringify(cardOf(researching.cardId), null, 2));

step(4, 'The research Session delivers (through the same tap report_to_workspace uses): triaged, small, high confidence');
const requestText = JSON.parse(briefs[0]!.text.match(/`request: ("[^`]*")`/)![1]!) as string;
const triage = { cause: 'Fleet.refresh reads .id of an undefined herdr tab when a workspace has no tabs yet', confidence: 'high', size: 'small', evidence: ['TypeError at server/src/fleet.ts:210'], suspectFiles: ['server/src/fleet.ts'], proposedFix: 'Skip tabs with no id.' };
deliveryTap.delivered!({ requestId: 'req_proof_research', requestText, text: `prodwatch:${id}\nThe crash is in Fleet.refresh.\n\n\`\`\`json\n${JSON.stringify(triage)}\n\`\`\`` });
await pipeline.idle();
const triaged = await http('GET', `/anomalies/${id}`, undefined, (a) => ({ id: a.id, state: a.state, cardId: a.cardId }));
say(c('35', 'The same card, updated in place:'));
say(JSON.stringify(cardOf(triaged.cardId), null, 2));

step(5, 'Mode On + small: the fix brief goes to the Workspace agent by itself (a PR with tests; never merged). Start work again is a no-op');
say(c('35', 'fix brief (head):'));
say(briefs[1]!.text.split('\n').slice(0, 14).join('\n') + c('2', '\n   … (brief continues: failing test first, PR with proof, "Do NOT merge, deploy, revert")'));
await http('POST', `/anomalies/${id}/start-work`, {}, (a) => ({ id: a.id, state: a.state }));
note(`[prodwatch] briefs so far: ${briefs.length} (one research, one fix: the second click sent nothing)`);

step(6, 'The fix Session reports pr-opened: the anomaly is fix-ready and the card reads "Fix ready: review / merge"');
const fixRequestText = JSON.parse(briefs[1]!.text.match(/`request: ("[^`]*")`/)![1]!) as string;
reportTap.reported!({ status: 'pr-opened', requestText: fixRequestText, summary: 'PR #77: https://github.com/acme/shephrd/pull/77 (test fails before, passes after)', needs: '' });
await pipeline.idle();
const ready = await http('GET', `/anomalies/${id}`, undefined, (a) => ({ id: a.id, state: a.state, prUrl: a.prUrl }));
say(JSON.stringify(cardOf((await (await fetch(`http://127.0.0.1:${port}/api/anomalies/${id}`)).json()).cardId), null, 2));
note(`state ${ready.state}; nothing in Prod watch merges, deploys or reverts: the merge is your click on GitHub`);

step(7, 'A second burst, a different error: its card shows Start work. The user turned the mode down to Detect-only, so research does not start a fix by itself');
phase = 'burst2';
await scanner.tick(t0 + 300_000);
const second = (await http('GET', '/anomalies', undefined, (l: any[]) => l.map((x) => ({ id: x.id, state: x.state, summary: x.summary })))).find((x: any) => x.id !== id);
await pipeline.tick();
await pipeline.idle();
await http('PUT', '/prodwatch/settings', { mode: 'detect-only' });
const brief2 = briefs[briefs.length - 1]!;
const requestText2 = JSON.parse(brief2.text.match(/`request: ("[^`]*")`/)![1]!) as string;
deliveryTap.delivered!({ requestId: 'req_proof_research2', requestText: requestText2, text: `prodwatch:${second.id}\nThe drain loop re-enters itself.\n\n\`\`\`json\n${JSON.stringify({ cause: 'queue.drain calls itself when the queue is empty', confidence: 'high', size: 'small', evidence: ['RangeError at server/src/queue.ts:60'], suspectFiles: ['server/src/queue.ts'], proposedFix: 'Return early when the queue is empty.' })}\n\`\`\`` });
await pipeline.idle();
const triaged2 = await http('GET', `/anomalies/${second.id}`, undefined, (a) => ({ id: a.id, state: a.state, cardId: a.cardId }));
say(c('35', 'The card, with Start work as the recommended button:'));
say(JSON.stringify({ ...cardOf(triaged2.cardId), context: undefined }, null, 2));
const before = briefs.length;
await http('POST', `/anomalies/${second.id}/start-work`, {}, (a) => ({ id: a.id, state: a.state }));
await pipeline.idle();
note(`the click sent ${briefs.length - before} fix brief (outcome "pr"); Detect-only still allows the user's own click`);
say(c('35', 'fix brief (head):'));
say(briefs[briefs.length - 1]!.text.split('\n').slice(0, 6).join('\n'));

step(8, 'Audit rows and SSE: one row per action, names only; the prodwatch event fired on every change');
const audit = (await listActions(100)).filter((r) => r.who === 'prodwatch').reverse().map((r) => ({ what: r.what, target: r.target, outcome: r.outcome, detail: r.detail }));
say(JSON.stringify(audit, null, 2));
note(`SSE: ${events.filter((e) => e.type === 'prodwatch').length} "prodwatch" events published during this run`);

step(9, 'The security grep: none of the fake secrets, the email or the IPs is in anything printed above, any brief or any SSE event');
const everything = out.join('\n') + JSON.stringify([briefs, events, audit]);
const leaked = [FAKE.openai, FAKE.bearer, FAKE.email, 'jane.doe', FAKE.ipv4, FAKE.ipv6, '8a2e:370:7334', 'QWERTYUIOPASDFGHJKLZXCV'].filter((s) => everything.includes(s));
say(leaked.length ? c('1;31', `LEAKED: ${leaked.join(', ')}`) : c('1;32', `✓ 0 of 8 fake literals found (openai-style key, Bearer token, email, IPv4, IPv6, and their halves)`));
const redactedSample = anomalies.state.anomalies[0].evidenceRedacted[0].split('\n')[0];
note(`what the evidence says instead: ${redactedSample.slice(0, 200)}`);

await new Promise((r) => server.close(r));
process.exit(leaked.length ? 1 : 0);
