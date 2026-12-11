import express, { type Request, type Response } from 'express';
import type {
  AgentCapabilities,
  CapabilitiesEvent,
  CapabilityHarness,
  CapabilityInventory,
  LanDevice,
  ServerEvent,
  Workspace,
  WorkspaceCapabilities,
  WorkspaceCapabilityPolicy,
} from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { capabilityInventory, clearInventoryCache, type InventoryOptions } from './inventory.ts';
import { withCodexMirrorNotes } from './codex-mirror.ts';
import { PolicyError, getPolicy, resolve, setPolicy, type PolicyTarget } from './policy.ts';
import { configuredCapabilities, getAgentCapabilities, onCapabilities } from './status.ts';
import { composerSkills } from './skill-catalog.ts';
import { link, planLink, unlink } from './skills-link.ts';

/**
 * Agent tools routes (docs/API.md "Agent tools"), mounted on the API router at `/api` (never under `/api/mcp`, so no
 * agent can reach the policy write through its supervisor tools):
 *
 * - `GET /capabilities` (`?refresh=1` rebuilds): the inventory, with every open Workspace's root as a project dir.
 * - `GET|PUT /workspaces/:id/capabilities`: the policy and the inventory it applies to. PUT stores it with `setPolicy`
 *   (which validates every name) and records who: `user` from the Mac, `device:<id>` from a full-scope LAN device.
 * - `GET /agents/:paneId/capabilities`: the status registry's entry, else one resolved now from the config and the
 *   policy (`source: 'config'`). `paneId` may be `workspace-agent:<workspaceId>`.
 * - `GET /workspaces/:id/composer-skills`: the composer's skill autocomplete list (skill-catalog.ts).
 * - `GET|POST|DELETE /capabilities/skills-link`: the plan, link, unlink (skills-link.ts).
 *
 * Writes go through `http/guard.ts` (X-Shephrd: 1) on localhost. On the LAN only the GETs are on the phone allowlist
 * (lan/app.ts), so PUT/POST/DELETE need a `full`-scope device. Names only, like every capabilities module.
 */

export interface CapabilitiesRouterOptions {
  /** Inventory options without `projectDirs` (filled from the Workspaces' roots). Tests pass a temp HOME. */
  inventory?: Omit<InventoryOptions, 'projectDirs'>;
  /** skills-link's HOME and data dir (tests); the user's and `config.dataDir` by default. */
  home?: string;
  dataDir?: string;
}

/** The part of the Fleet these routes read. */
export type CapabilitiesFleet = Pick<Fleet, 'state' | 'orchestratorOf'>;

const HARNESSES: readonly CapabilityHarness[] = ['claude', 'codex', 'devin'];
const WORKSPACE_AGENT = 'workspace-agent:';

/** Who is writing: a LAN device (lan/app.ts set `res.locals.device`), else the user at the Mac. */
function caller(res: Response): string {
  const d = res.locals.device as LanDevice | undefined;
  return d ? `device:${d.id}` : 'user';
}

/** Tell every Agent tools listener's change to `emit` as a `capabilities` event (the SSE stream). Returns the unsubscribe. */
export function forwardCapabilities(emit: (ev: ServerEvent) => void): () => void {
  return onCapabilities((agent) => {
    const ev: CapabilitiesEvent = { type: 'capabilities', agent };
    emit(ev);
  });
}

export function capabilitiesRouter(fleet: CapabilitiesFleet, opts: CapabilitiesRouterOptions = {}) {
  const r = express.Router();

  const workspace = (id: string): Workspace | undefined => fleet.state.workspaces.find((w) => w.id === id);
  const inventoryFor = (roots: (string | null)[]): CapabilityInventory =>
    // With the Codex mirror's drift notes (servers it won't pass on because they hold secrets) in `errors`.
    withCodexMirrorNotes(capabilityInventory({ ...opts.inventory, projectDirs: roots.filter((x): x is string => !!x).sort() }));
  const ofWorkspace = (ws: Workspace, policy: WorkspaceCapabilityPolicy = getPolicy(ws.id)): WorkspaceCapabilities => ({
    workspaceId: ws.id,
    policy,
    inventory: inventoryFor([ws.root]),
  });

  r.get('/capabilities', (req, res) => {
    if (req.query.refresh === '1') clearInventoryCache();
    res.json(inventoryFor(fleet.state.workspaces.map((w) => w.root)));
  });

  // The composer's `/` autocomplete: name, one line and source for every skill the Workspace agent can use (skill-catalog.ts).
  r.get('/workspaces/:id/composer-skills', (req, res) => {
    const ws = workspace(req.params.id);
    if (!ws) return void res.status(404).json({ error: 'no such Workspace' });
    res.json(composerSkills({ id: ws.id, root: ws.root }, opts.inventory));
  });

  r.get('/workspaces/:id/capabilities', (req, res) => {
    const ws = workspace(req.params.id);
    if (!ws) return void res.status(404).json({ error: 'no such Workspace' });
    res.json(ofWorkspace(ws));
  });

  r.put('/workspaces/:id/capabilities', express.json({ limit: '64kb' }), (req, res) => {
    const ws = workspace(req.params.id);
    if (!ws) return void res.status(404).json({ error: 'no such Workspace' });
    const body: unknown = req.body;
    const b = body as { mcp?: unknown; skills?: unknown } | null;
    if (!b || typeof b !== 'object' || Array.isArray(b) || typeof b.mcp !== 'object' || !b.mcp || typeof b.skills !== 'object' || !b.skills) {
      return void res.status(400).json({ error: 'expected {mcp: {deny, optIn}, skills: {deny}}' });
    }
    try {
      res.json(ofWorkspace(ws, setPolicy(ws.id, body as WorkspaceCapabilityPolicy, caller(res))));
    } catch (err) {
      if (err instanceof PolicyError) return void res.status(400).json({ error: err.message });
      res.status(500).json({ error: (err as Error).message });
    }
  });

  r.get('/agents/:paneId/capabilities', (req, res) => {
    const paneId = req.params.paneId;
    const known = getAgentCapabilities(paneId) ?? configured(paneId);
    if (!known) return void res.status(404).json({ error: 'agent not found' });
    res.json(known);
  });

  /** A `source: 'config'` entry for an agent the registry hasn't heard from yet, or null for an unknown one. */
  function configured(paneId: string): AgentCapabilities | null {
    let ws: Workspace | undefined;
    let harness: string;
    let target: PolicyTarget;
    if (paneId.startsWith(WORKSPACE_AGENT)) {
      // The headless Workspace agent runs on the Claude Agent SDK, with the user's own (Workspace agent) policy.
      ws = workspace(paneId.slice(WORKSPACE_AGENT.length));
      harness = 'claude';
      target = 'workspace-agent';
    } else {
      const o = fleet.orchestratorOf(paneId);
      // Only an orchestrator's own (unstamped) agents; a Worker's tools are its spawner's business.
      const agent = o?.agents.find((a) => a.paneId === paneId);
      if (!o || !agent) return null;
      ws = workspace(o.workspaceId);
      harness = agent.kind;
      target = o.level === 'workspace' ? 'workspace-agent' : 'session';
    }
    if (!ws) return null;
    if (harness === 'opencode') {
      // No MCP/skill config Shephrd reads for OpenCode: an honest empty entry rather than a 404.
      return { paneId, workspaceId: ws.id, harness, mcps: [], skills: [], pluginErrors: [], observedAt: Date.now(), source: 'config' };
    }
    if (!(HARNESSES as readonly string[]).includes(harness)) return null;
    const inventory = inventoryFor([ws.root]);
    const resolved = resolve(getPolicy(ws.id), inventory, target);
    return configuredCapabilities(paneId, ws.id, harness as CapabilityHarness, inventory, resolved);
  }

  const skillsLink = (fn: typeof planLink) => (_req: Request, res: Response) => {
    try {
      res.json(fn(opts.home, opts.dataDir));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  };
  r.get('/capabilities/skills-link', skillsLink(planLink));
  r.post('/capabilities/skills-link', skillsLink(link));
  r.delete('/capabilities/skills-link', skillsLink(unlink));

  return r;
}
