/**
 * Cloud Sessions in Shephrd: the herdr side of `lifecycle.ts` and `bridge.ts`.
 *
 * spawn: box (caps → create from snapshot → prework: branch, brief, Claude Code in tmux) → a normal Session tab in the
 *        Workspace, stamped like a local one plus `shephrd_runner=cloud` / `shephrd_box`, whose pane runs
 *        `instabox ssh <box> -- tmux new-session -A -s agent` → herdr told the pane runs Claude, `working` → bridge.
 * close: `lifecycle.close` (refuses unpushed work unless discarding), then the tab; `sessions.ts closeSession` calls it.
 * boot:  re-track every stamped cloud pane, start the bridge, read spend, and reap orphaned boxes every 30 min.
 *
 * Nothing listens for the box: delivery is a loopback request from this server to its own routes (with `X-Shephrd`
 * and the mirror pane as `X-Shephrd-Pane`), so `guard.ts` and `scope.ts` apply exactly as for a local Session.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Orchestrator, SessionOutcome, WorkKind, Workspace } from '@shephrd/shared';
import { config } from '../config.ts';
import { closeTab, createTab, getSnapshot, reportAgent, sendKeys, sendText, stampPane } from '../herdr/client.ts';
import { BOX_TOKEN, BRANCH_TOKEN, KIND_TOKEN, OUTCOME_TOKEN, PARENT_TOKEN, REQUEST_TOKEN, RUNNER_TOKEN } from '../herdr/model.ts';
import { CloudBridge } from './bridge.ts';
import { type Loopback, httpLoopback } from './calls.ts';
import { InstaboxProvider } from './instabox.ts';
import { type CloseBoxOutcome, CloudBoxes, CloudError } from './lifecycle.ts';
import { ATTACH_COMMAND } from './prework.ts';
import type { BoxProvider } from './provider.ts';
import { originRepo } from './repo.ts';
import { redact } from './secrets.ts';

/** What a cloud Session's first message ends with (the local `REPORTING_FOOTER`, for a box). */
export const CLOUD_FOOTER = [
  '',
  '---',
  'You are a cloud Session started by the Workspace agent in Shephrd, in your own sandbox box on your own branch (already checked out). Work only on this branch; never push to main.',
  'Deliver through GitHub: commit, `git push -u origin HEAD`, and open the PR with `gh pr create`. Nothing on this box is copied back, so unpushed work is lost when the Session closes.',
  'Report back with the shephrd MCP tool `report_to_workspace` when you start, when you are blocked on a decision, when you open a PR, and when you are done. The shephrd tools work from a box (hierarchy, recall, list_open_cards, ask_decision and the rest): each call is queued and answered by Shephrd, usually within a few seconds. If one returns `pending: true`, Shephrd has not answered yet; carry on and do not repeat it. request_secret, publish_artifact and start_project are not available from a box yet.',
  'When the work is delivered, end with a short summary of what changed and where (branch, PR).',
].join('\n');

/** POSIX single-quote an argv for the pane's shell. */
export const shellLine = (argv: string[]) => argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ');

let instance: { boxes: CloudBoxes; bridge: CloudBridge } | null = null;

const offsetsFile = () => path.join(config.dataDir, 'cloud', 'offsets.json');
function loadOffsets(): Record<string, number> {
  try {
    return JSON.parse(readFileSync(offsetsFile(), 'utf8')) as Record<string, number>;
  } catch {
    return {};
  }
}

/** The loopback delivery: this server's own route, as the mirror pane. */
/**
 * One request to this server's own API as the mirror pane, GET or POST, with the status and JSON body back (a non-2xx
 * is an answer, not an exception). `route` comes from `calls.ts` / `OUTBOX_ROUTES`, never from a box.
 */
export const loopback: Loopback = httpLoopback(() => config.port);

/** The process-wide cloud runner (Instabox), made on first use. Tests build their own `CloudBoxes` / `CloudBridge`. */
export function cloud(provider: BoxProvider = new InstaboxProvider()) {
  if (instance) return instance;
  const offsets = loadOffsets();
  const bridge = new CloudBridge(provider, {
    loopback,
    reportState: (pane, state) => reportAgent(pane, 'claude', state),
    offsets: {
      load: (b) => offsets[b] ?? 0,
      save: (b, o) => {
        offsets[b] = o;
        try {
          mkdirSync(path.dirname(offsetsFile()), { recursive: true });
          writeFileSync(offsetsFile(), JSON.stringify(offsets));
        } catch (err) {
          console.error('[cloud] saving outbox offsets:', (err as Error).message);
        }
      },
    },
  });
  instance = { boxes: new CloudBoxes(provider), bridge };
  return instance;
}

export interface CloudSpawnInput {
  ws: Workspace;
  title: string;
  kind: WorkKind;
  /** What it ends in; stamped `shephrd_outcome`. Default `pr`. */
  outcome?: SessionOutcome;
  branch: string;
  base: string;
  repo: string;
  requestId: string;
  brief: string;
}

export interface CloudSpawned {
  tabId: string;
  paneId: string;
  box: string;
  warning: string | null;
}

/** Start a cloud Session's box and its mirror tab. On any failure nothing is left behind (box deleted, tab closed). */
export async function spawnCloud(input: CloudSpawnInput): Promise<CloudSpawned> {
  const { boxes, bridge } = cloud();
  const { box, warning } = await boxes.start({
    sessionId: input.requestId,
    workspaceId: input.ws.id,
    repo: input.repo,
    branch: input.branch,
    base: input.base,
    brief: input.brief,
  });
  let tab: { tabId: string; paneId: string } | null = null;
  try {
    // The pane's cwd is the Workspace root only so herdr has somewhere to start the shell; nothing runs there.
    tab = await createTab(input.ws.id, input.ws.root, `☁︎ ${input.title}`.slice(0, 48));
    await stampPane(tab.paneId, {
      [PARENT_TOKEN]: input.ws.id,
      [REQUEST_TOKEN]: input.requestId,
      [KIND_TOKEN]: input.kind,
      [OUTCOME_TOKEN]: input.outcome ?? 'pr',
      [BRANCH_TOKEN]: input.branch,
      [RUNNER_TOKEN]: 'cloud',
      [BOX_TOKEN]: box.id,
    });
    await waitForShell(tab.paneId);
    await sendText(tab.paneId, shellLine(boxes.provider.attachArgv(box.id, ATTACH_COMMAND)));
    await sendKeys(tab.paneId, ['enter']);
    await reportAgent(tab.paneId, 'claude', 'working');
  } catch (err) {
    if (tab) await closeTab(tab.tabId).catch(() => {});
    await boxes.provider.remove(box.id).catch((e) => console.error(`[cloud] couldn't delete ${box.id}:`, redact((e as Error).message)));
    throw err instanceof CloudError ? err : new CloudError(502, `Starting the cloud Session's tab failed: ${(err as Error).message}`);
  }
  bridge.track(box.id, tab.paneId, 'working');
  bridge.start();
  return { tabId: tab.tabId, paneId: tab.paneId, box: box.id, warning };
}

/** herdr opens the tab's shell a moment after `tab.create`; text typed before it is up can be lost. */
async function waitForShell(paneId: string) {
  for (let i = 0; i < 20; i++) {
    const snap = await getSnapshot().catch(() => null);
    if (snap?.panes.some((p) => p.pane_id === paneId)) return;
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** Close a cloud Session's box before its tab goes (`sessions.ts closeSession`). */
export async function closeCloud(o: Orchestrator, opts: { discard: boolean }): Promise<CloseBoxOutcome> {
  const box = o.session?.cloud?.box;
  if (!box) return { closed: true, deleted: false };
  const repo = (await repoOf(o)) ?? '';
  const { boxes, bridge } = cloud();
  if (!repo && !opts.discard) return { closed: false, reason: "the cloud Session's repo couldn't be worked out, so its unpushed work can't be checked. Close with discard: true to delete the box anyway." };
  const out = await boxes.close(box, repo || 'unknown/unknown', opts);
  if (out.closed) bridge.untrack(box);
  return out;
}

/** The repo a cloud Session's box cloned: its Workspace's `origin` (the pane's cwd is the Workspace root). */
const repoOf = (o: Orchestrator) => originRepo(o.session?.path || '');

/** Mark a cloud pane as working when something is sent to it, so the bridge polls it at once. No-op for local panes. */
export function cloudActed(paneId: string) {
  instance?.bridge.markWorking(paneId);
}

/** Server boot: pick up every cloud pane, start the bridge, take a spend reading, and reap orphans every 30 min. */
export function startCloud(fleet: { orchestrators(): Orchestrator[] }) {
  const run = async () => {
    const os = fleet.orchestrators().filter((o) => o.session?.cloud);
    if (!os.length && !instance) return;
    const { boxes, bridge } = cloud();
    for (const o of os) bridge.track(o.session!.cloud!.box, o.leadPaneId, o.status === 'working' ? 'working' : o.status === 'blocked' ? 'blocked' : 'idle');
    bridge.start();
    await boxes.check().catch(() => {});
    await reap(fleet).catch((err) => console.error('[cloud] reaper:', redact((err as Error).message)));
  };
  setTimeout(() => void run(), 10_000).unref?.();
  setInterval(() => void run(), 30 * 60_000).unref?.();
}

/**
 * Orphans: Shephrd's boxes whose Session has no tab any more. A paused or stopped orphan is deleted (nobody can reach
 * it); a running one is left for its 24h backstop, since something may still be pushing.
 */
async function reap(fleet: { orchestrators(): Orchestrator[] }) {
  if (!instance) return;
  const live = new Set(fleet.orchestrators().map((o) => o.session?.cloud?.box).filter(Boolean));
  for (const b of await instance.boxes.alive()) {
    if (live.has(b.id) || b.state === 'running' || b.state === 'creating') continue;
    console.error(`[cloud] reaping orphaned box ${b.id} (${b.state}, session ${b.meta.shephrd_session ?? '?'})`);
    await instance.boxes.provider.remove(b.id).catch((err) => console.error(`[cloud] reap ${b.id}:`, redact((err as Error).message)));
    instance.bridge.untrack(b.id);
  }
}
