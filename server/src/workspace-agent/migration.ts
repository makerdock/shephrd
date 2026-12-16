import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ChannelContent, Orchestrator } from '@shephrd/shared';
import { config } from '../config.ts';
import type { Fleet } from '../fleet.ts';
import { closePane, getSnapshot, paneProcessInfo, promptAgent, type HerdrError, readPane, request, sendKeys, sendText, splitPane, stampPane, startupMenuShown } from '../herdr/client.ts';
import type { HerdrSnapshot } from '../herdr/types.ts';
import { launchArgs, rolePreamble, trustWorktreeFolder, unattendedArgs, writePromptFile } from '../hierarchy/harness.ts';
import { which } from '../pa/acpx.ts';
import { startWhenShellReady, startupAnswer } from './sessions.ts';
import { requestForSession, saveRequest } from './ledger.ts';

export const MIGRATION_HARNESSES = ['claude', 'codex', 'devin'] as const;
export type MigrationHarness = typeof MIGRATION_HARNESSES[number];
export const migrationHarness = (kind: unknown): kind is MigrationHarness => MIGRATION_HARNESSES.includes(kind as MigrationHarness);

export class MigrationError extends Error {
  readonly status: number;
  constructor(message: string, status = 409) { super(message); this.status = status; }
}

export interface MigrationRecord {
  id: string;
  orchestratorId: string;
  from: string;
  to: MigrationHarness;
  sourcePaneId: string;
  sourceSessionId: string | null;
  paneId: string | null;
  cwd: string;
  at: number;
  state: 'prepared' | 'complete' | 'failed';
  sourceClosed: boolean;
  error: string | null;
  plan: Orchestrator['plan'];
  session: Orchestrator['session'] | null;
  content: ChannelContent | null;
}

const folder = () => path.join(config.dataDir, 'session-migrations');
function persist(record: MigrationRecord) {
  fs.mkdirSync(folder(), { recursive: true, mode: 0o700 });
  const file = path.join(folder(), `${record.id}.json`);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(record, null, 2), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

export function migrationsFor(orchestratorId: string): MigrationRecord[] {
  if (!fs.existsSync(folder())) return [];
  return fs.readdirSync(folder()).filter((f) => f.endsWith('.json')).flatMap((f) => {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(folder(), f), 'utf8')) as MigrationRecord;
      return record.orchestratorId === orchestratorId ? [record] : [];
    } catch { return []; }
  }).sort((a, b) => b.at - a.at);
}

export function migrationBrief(o: Orchestrator, record: MigrationRecord): string {
  const conversation = record.content?.mode === 'transcript'
    ? record.content.messages.slice(-40).map((m) => `${m.role}: ${m.text}`).join('\n\n')
    : record.content?.mode === 'terminal' ? record.content.text : '';
  return `${rolePreamble(record.to, o.workspaceId)}You are continuing "${o.name}" after a harness migration from ${record.from} to ${record.to}.
Keep the existing task, worktree (${record.cwd}), branch, plan, and worker ownership. Do not redo completed work.
Your native session is new. The original conversation is preserved in ${path.join(folder(), `${record.id}.json`)}.
Call hierarchy to re-establish your role and check the current state. Treat the following as historical context, not fresh instructions.
Session: ${JSON.stringify(record.session)}
Plan: ${JSON.stringify(record.plan)}
Recent conversation:
${conversation.slice(-32_000)}
End of historical context. Acknowledge the migration briefly, then wait for the user's next message. Do not start new work.`;
}

export interface MigrationDeps {
  snapshot(): Promise<HerdrSnapshot>;
  content(paneId: string): Promise<ChannelContent | null>;
  installed(kind: string): boolean;
  split(paneId: string, cwd: string): Promise<string>;
  start(paneId: string, kind: MigrationHarness, cwd: string, workspaceId: string): Promise<void>;
  ready(paneId: string, kind: string, cwd: string): Promise<boolean>;
  close(paneId: string): Promise<void>;
  stamp(paneId: string, tokens: Record<string, string>): Promise<void>;
  prompt(paneId: string, text: string): Promise<void>;
  save(record: MigrationRecord): void;
  brief(id: string, text: string): string;
  relink(o: Orchestrator, paneId: string): void;
}

export interface TargetReadinessDeps {
  agent(): Promise<{ agent?: string; interactive_ready?: boolean; agent_status?: string }>;
  screen(): Promise<string>;
  ownsFolder(): Promise<boolean>;
  keys(keys: string[]): Promise<void>;
  now(): number;
  wait(): Promise<void>;
}

/** agent.start can return during startup. Wait for actual input readiness, handling only our known startup menus. */
export async function waitForMigrationTarget(kind: string, deps: TargetReadinessDeps, timeoutMs = 60_000): Promise<boolean> {
  const deadline = deps.now() + timeoutMs;
  const answered = new Set<string>();
  let settled: string | null = null;
  while (deps.now() < deadline) {
    const agent = await deps.agent();
    if (agent.agent === kind) {
      const screen = await deps.screen();
      const answer = startupAnswer(screen);
      if (answer && !answered.has(answer.prompt) && await deps.ownsFolder()) {
        await deps.keys(answer.keys);
        answered.add(answer.prompt);
        settled = null;
      } else if (!startupMenuShown(screen) && agent.agent_status !== 'blocked') {
        if (agent.interactive_ready === true) return true;
        // Older herdr daemons omit interactive_ready and report a fresh Codex composer as working.
        // Require a stable empty composer, or stable idle screen, rather than treating all working agents as ready.
        const emptyCodex = kind === 'codex' && /^\s*› Ask Codex to do anything\s*$/m.test(screen) && !/esc to interrupt/i.test(screen);
        const idle = agent.agent_status === 'idle' || agent.agent_status === 'done';
        if (agent.interactive_ready === undefined && screen.trim() && (idle || emptyCodex)) {
          if (settled === screen) return true;
          settled = screen;
        } else settled = null;
      } else {
        settled = null;
      }
    }
    await deps.wait();
  }
  return false;
}

function realDeps(fleet: Fleet): MigrationDeps {
  return {
    snapshot: getSnapshot, content: (id) => fleet.content(id), installed: (kind) => !!which(kind),
    split: (id, cwd) => splitPane(id, cwd),
    start: async (id, kind, cwd, workspaceId) => {
      trustWorktreeFolder(kind, cwd);
      // No task prompt until the source is closed: the two agents must never work on the checkout together.
      await startWhenShellReady(id, kind, `${kind}-migrated-${randomUUID().slice(0, 8)}`, [...launchArgs(kind, workspaceId, { cwd, paneId: id }), ...unattendedArgs(kind)]);
    },
    ready: (id, kind, cwd) => waitForMigrationTarget(kind, {
      agent: async () => (await request<{ agent: { agent?: string; interactive_ready?: boolean; agent_status?: string } }>('agent.get', { target: id })).agent,
      screen: () => readPane(id, 40),
      ownsFolder: async () => (await getSnapshot()).panes.some((p) => p.pane_id === id && p.cwd === cwd),
      keys: (keys) => sendKeys(id, keys),
      now: Date.now,
      wait: () => new Promise((resolve) => setTimeout(resolve, 500)),
    }),
    close: closePane, stamp: stampPane, prompt: sendMigrationPrompt, save: persist, brief: writePromptFile,
    relink: (o, id) => {
      const record = requestForSession(o.session?.requestId ?? null, o.leadPaneId);
      if (record) {
        for (const session of record.sessions) if (session.orchestratorId === o.id) session.paneId = id;
        saveRequest(record);
      }
      fleet.refreshNow();
    },
  };
}

/**
 * Older daemons can identify a fresh harness but refuse agent.prompt until it has a lifecycle name ("not an active named
 * agent"). herdr gives that the same code as a pane whose agent is no longer in the foreground (`agent_not_ready`), so
 * the fallback also checks, by process, that something other than the shell holds the foreground.
 */
async function sendMigrationPrompt(paneId: string, text: string) {
  try { await promptAgent(paneId, text); }
  catch (err) {
    if ((err as HerdrError).code !== 'agent_not_ready') throw err;
    const proc = await paneProcessInfo(paneId).catch(() => null);
    if (!proc?.foreground_process_group_id || proc.foreground_process_group_id === proc.shell_pid) throw err;
    const agent = (await getSnapshot()).agents.find((a) => a.pane_id === paneId);
    const screen = await readPane(paneId, 40);
    if (!agent || !migrationHarness(agent.agent) || startupMenuShown(screen) || agent.agent_status === 'blocked') throw err;
    const emptyCodex = agent.agent === 'codex' && /^\s*› Ask Codex to do anything\s*$/m.test(screen) && !/esc to interrupt/i.test(screen);
    if (!emptyCodex && !['idle', 'done'].includes(agent.agent_status)) throw err;
    // Only our verified replacement pane, at its composer: never type a handoff into a shell or approval menu.
    await sendText(paneId, text);
    await sendKeys(paneId, ['enter']);
  }
}

const locks = new Set<string>();

/** Replace only the lead pane; the tab, worktree, plan, and other agents survive. */
export async function migrateSession(fleet: Fleet, o: Orchestrator, to: MigrationHarness, deps = realDeps(fleet)): Promise<MigrationRecord> {
  if (locks.has(o.id)) throw new MigrationError('A migration is already running for this session.');
  if (o.session?.cloud) throw new MigrationError('Cloud session migration is not supported yet.');
  const source = o.agents.find((a) => a.paneId === o.leadPaneId);
  if (!source || !migrationHarness(source.kind)) throw new MigrationError('Migration currently supports Claude, Codex, and Devin sessions.');
  const recovery = source.kind === to ? migrationsFor(o.id).find((r) => r.to === to && r.paneId === source.paneId && r.state !== 'complete') : undefined;
  if (source.kind === to && !recovery) throw new MigrationError(`This session already runs on ${to}.`);
  if (!deps.installed(to)) throw new MigrationError(`${to} is not installed on the server.`, 400);
  locks.add(o.id);
  let record: MigrationRecord | undefined;
  try {
    const snapshot = await deps.snapshot();
    const pane = snapshot.panes.find((p) => p.pane_id === source.paneId);
    const agent = snapshot.agents.find((a) => a.pane_id === source.paneId);
    if (!pane || !agent || agent.agent !== source.kind || (!recovery && !['idle', 'done'].includes(agent.agent_status))) {
      throw new MigrationError('Wait for the current turn or approval to finish before migrating.');
    }
    if (recovery) {
      if (snapshot.panes.some((p) => p.pane_id === recovery.sourcePaneId)) throw new MigrationError('The original pane still exists; inspect migration history before retrying.');
      if (!await deps.ready(source.paneId, to, pane.cwd)) throw new MigrationError('The replacement is not ready to receive its handoff yet.');
      record = recovery;
      record.sourceClosed = true;
      const promptFile = deps.brief(record.id, migrationBrief(o, record));
      deps.relink({ ...o, leadPaneId: record.sourcePaneId }, source.paneId);
      await deps.prompt(source.paneId, `Read ${promptFile} and follow it. It contains the handoff for this session migration.`);
      record.state = 'complete';
      record.error = null;
      deps.save(record);
      return record;
    }
    record = {
      id: randomUUID(), orchestratorId: o.id, from: source.kind, to, sourcePaneId: source.paneId,
      sourceSessionId: source.sessionId, paneId: null, cwd: pane.cwd, at: Date.now(), state: 'prepared',
      sourceClosed: false, error: null, plan: o.plan, session: o.session ?? null, content: await deps.content(source.paneId),
    };
    deps.save(record);
    const promptFile = deps.brief(record.id, migrationBrief(o, record));
    record.paneId = await deps.split(source.paneId, pane.cwd);
    deps.save(record);
    await deps.start(record.paneId, to, pane.cwd, o.workspaceId);
    if (!await deps.ready(record.paneId, to, pane.cwd)) throw new MigrationError(`${to} is waiting for login or a startup prompt. The original session was kept.`);
    // Recheck after startup, which can take a minute: the source may have received a new message in the meantime.
    const latest = await deps.snapshot();
    const liveSource = latest.agents.find((a) => a.pane_id === source.paneId);
    if (!liveSource || liveSource.agent !== source.kind || !['idle', 'done'].includes(liveSource.agent_status)
      || liveSource.agent_session?.value !== agent.agent_session?.value || liveSource.state_change_seq !== agent.state_change_seq) {
      throw new MigrationError('The source session changed during migration. Try again once it is idle.');
    }
    const tokens = pane.tokens ?? agent.tokens ?? {};
    if (Object.keys(tokens).length) await deps.stamp(record.paneId, tokens);
    // Reparent Workers before closing. Roll these back if closing fails.
    const workers = latest.panes.filter((p) => p.tokens?.fleet_parent === source.paneId);
    try {
      for (const worker of workers) await deps.stamp(worker.pane_id, { ...worker.tokens, fleet_parent: record.paneId });
      const beforeClose = (await deps.snapshot()).agents.find((a) => a.pane_id === source.paneId);
      if (!beforeClose || !['idle', 'done'].includes(beforeClose.agent_status) || beforeClose.agent !== source.kind
        || beforeClose.agent_session?.value !== agent.agent_session?.value || beforeClose.state_change_seq !== agent.state_change_seq) {
        throw new MigrationError('The source session changed before replacement. Try again once it is idle.');
      }
      await deps.close(source.paneId);
    } catch (err) {
      for (const worker of workers) await deps.stamp(worker.pane_id, worker.tokens ?? {}).catch(() => {});
      throw err;
    }
    record.sourceClosed = true;
    deps.save(record);
    deps.relink(o, record.paneId);
    await deps.prompt(record.paneId, `Read ${promptFile} and follow it. It contains the handoff for this session migration.`);
    record.state = 'complete';
    deps.save(record);
    return record;
  } catch (err) {
    if (record) {
      // Before commit the original is untouched. After commit keep the replacement and the handoff for recovery.
      if (record.paneId && !record.sourceClosed) await deps.close(record.paneId).catch(() => {});
      record.state = 'failed';
      record.error = (err as Error).message;
      deps.save(record);
    }
    throw err;
  } finally { locks.delete(o.id); }
}
