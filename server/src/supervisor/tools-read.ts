import { z } from 'zod';
import type { Orchestrator, Workspace } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { Gh, matches } from '../github/gh.ts';
import { redact, redactDeep } from '../redact.ts';
import { db } from '../store/db.ts';
import { getTracker } from '../transcripts/claude.ts';
import { openCardSummaries } from '../workspace-agent/chat-ask.ts';
import { redactForeignPrs } from '../workspace-agent/health.ts';
import { agentSession, listRequests } from '../workspace-agent/ledger.ts';
import { def, text, type OrchestratorToolDef } from '../workspace-agent/orchestrator-tools.ts';
import { planPrInScope, workspaceRepos } from '../workspace-agent/scope.ts';
import '../workspace-agent/standups.ts';
import type { SupervisorToolBuilder, SupervisorToolContext } from './tools.ts';

/**
 * The Supervisor's read tools (T4, #263): what it can see across Workspaces, never what it can change. They read the
 * fleet state the context already carries and the same pure helpers the Workspace agent uses: PRs stay in their
 * Workspace's repo (scope.ts), Standups come from the cache with no model call, cards are the read-only open list
 * (chat-ask.ts), chat text goes through `redact()` and is capped. Nothing here spawns, sends or resolves.
 */

const MAX_TURNS = 40;
const DEFAULT_TURNS = 10;
const TURN_CHARS = 1200;
const REQUESTS_SHOWN = 15;
const REPOS_SHOWN = 30;

/** What the tools reach beyond the fleet; tests pass fakes (no gh, no network). */
export interface ReadToolDeps {
  /** The Workspace's GitHub repos (`owner/repo`, lower case). */
  repos: (root: string | null | undefined) => Promise<ReadonlySet<string>>;
  gh: () => Pick<Gh, 'owners' | 'repos'>;
  /** The reopenable Workspaces (`GET /workspaces/known`). */
  known: (fleet: Fleet) => { root: string; name: string; lastSeenAt: number }[];
}

const defaults: ReadToolDeps = {
  repos: workspaceRepos,
  gh: () => new Gh(),
  known: (fleet) => fleet.knownWorkspaces(),
};

const json = (v: unknown) => text(JSON.stringify(v));
const cap = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const sessionsOf = (w: Workspace): Orchestrator[] => w.orchestrators.filter((o) => o.level === 'project' && o.workspaceId === w.id);

function findWorkspace(fleet: Fleet, ref: string): Workspace | undefined {
  const needle = ref.trim().toLowerCase();
  return fleet.state.workspaces.find((w) => w.id === ref) ?? fleet.state.workspaces.find((w) => w.name.toLowerCase() === needle);
}

const unknownWorkspace = (fleet: Fleet, id: string) =>
  text(`No Workspace "${id}". Open ones: ${fleet.state.workspaces.map((w) => `${w.id} (${w.name})`).join(', ') || 'none'}.`);

function planProgress(o: Orchestrator) {
  const todos = o.plan?.waves.flatMap((w) => w.todos) ?? [];
  return o.plan ? { title: o.plan.title, status: o.plan.status, todosMerged: todos.filter((t) => t.status === 'merged').length, todos: todos.length } : null;
}

// ---- Standups: the cache only ---------------------------------------------------------------

interface CachedStandup {
  workspaceId: string;
  generatedAt: number;
  source: 'model' | 'facts';
  words: { done: string[]; doing: string[]; blocked: string[]; next: string[] };
}

/** The stored words for a Workspace (`workspace_standups`, a table standups.ts creates on import), or null. Reading never regenerates: no model call. */
function cachedStandup(workspaceId: string): CachedStandup | null {
  const row = db.prepare(`SELECT json FROM workspace_standups WHERE workspace_id = ?`).get(workspaceId) as { json: string } | undefined;
  return row ? (JSON.parse(row.json) as CachedStandup) : null;
}

async function standupOf(deps: ReadToolDeps, w: Workspace) {
  const row = cachedStandup(w.id);
  if (!row) return { workspaceId: w.id, name: w.name, standup: null };
  const repos = await deps.repos(w.root);
  const own = (s: string) => redactForeignPrs(s, repos);
  const { done, doing, blocked, next } = row.words;
  return redactDeep({
    workspaceId: w.id,
    name: w.name,
    standup: { done: done.map(own), doing: doing.map(own), blocked: blocked.map(own), next: next.map(own), generatedAt: row.generatedAt, source: row.source },
  });
}

// ---- The tools -------------------------------------------------------------------------------

export function makeReadTools(ctx: SupervisorToolContext, deps: ReadToolDeps = defaults): OrchestratorToolDef[] {
  const { fleet } = ctx;
  return [
    def(
      'list_workspaces',
      'Every open Workspace: id, name, root, GitHub repo, its Workspace agent\'s state, how many Sessions it has, how many open "Needs you" cards, and when anything last happened. Start here; use read_workspace for the detail.',
      {},
      async () => {
        const rows = await Promise.all(
          fleet.state.workspaces.map(async (w) => {
            const sessions = sessionsOf(w);
            const repos = [...(await deps.repos(w.root))];
            return {
              id: w.id,
              name: w.name,
              root: w.root,
              repos,
              workspaceAgent: w.workspaceAgent.status,
              sessions: sessions.length,
              sessionsNeedingYou: sessions.filter((o) => o.needsYou).length,
              openCards: openCardSummaries(fleet, w.id).cards.length,
              lastActivityAt: Math.max(w.workspaceAgent.lastActivityAt, ...sessions.map((o) => o.lastActivityAt)),
            };
          }),
        );
        return json(rows);
      },
    ),
    def(
      'read_workspace',
      'One Workspace in detail: its Sessions with plan progress, its PRs (only ones in its own repo), open "Needs you" cards, open requests and its latest Standup (cached).',
      { id: z.string().describe('The Workspace id or name from list_workspaces.') },
      async ({ id }) => {
        const w = findWorkspace(fleet, id);
        if (!w) return unknownWorkspace(fleet, id);
        const repos = await deps.repos(w.root);
        const sessions = sessionsOf(w);
        const prs = sessions
          .flatMap((o) => [...(o.plan?.pullRequests ?? []), ...(o.plan?.finalPr ? [o.plan.finalPr] : [])].map((p) => ({ ...p, session: o.name })))
          .filter((p, i, all) => planPrInScope(p, repos) && all.findIndex((q) => q.number === p.number && q.url === p.url) === i)
          .map((p) => ({ number: p.number, title: p.title, url: p.url, state: p.state, session: p.session }));
        const requests = listRequests(w.id, 30)
          .filter((r) => r.status === 'open' || r.status === 'in-progress' || r.status === 'review')
          .slice(0, REQUESTS_SHOWN)
          .map((r) => ({ id: r.id, text: cap(r.text, 300), status: r.status, outcome: r.outcome ?? 'pr', prs: r.prs.filter((p) => planPrInScope(p, repos)).map((p) => p.url) }));
        return json(
          redactDeep({
            id: w.id,
            name: w.name,
            root: w.root,
            repos: [...repos],
            workspaceAgent: w.workspaceAgent.status,
            sessions: sessions.map((o) => ({ id: o.id, name: o.name, status: o.status, phase: o.phase ?? null, needsYou: o.needsYou, branch: o.session?.branch ?? null, plan: planProgress(o), lastActivityAt: o.lastActivityAt })),
            prs,
            openCards: openCardSummaries(fleet, w.id).cards,
            openRequests: requests,
            standup: (await standupOf(deps, w)).standup,
          }),
        );
      },
    ),
    def(
      'read_workspace_agent',
      'The last chat turns of a Workspace agent (what the user and it said), redacted and shortened. Use it to see what an agent was told or answered before you instruct it.',
      {
        id: z.string().describe('The Workspace id or name.'),
        limit: z.number().int().min(1).max(MAX_TURNS).default(DEFAULT_TURNS).describe(`How many turns, newest last (max ${MAX_TURNS}).`),
      },
      async ({ id, limit }) => {
        const w = findWorkspace(fleet, id);
        if (!w) return unknownWorkspace(fleet, id);
        const session = agentSession(w.id);
        const tracker = session ? getTracker(session.sessionId, session.root) : null;
        if (!tracker) return json({ workspaceId: w.id, name: w.name, status: w.workspaceAgent.status, turns: [] });
        await tracker.refresh();
        const turns = tracker.messages
          .filter((m) => m.text.trim())
          .slice(-Math.min(Math.max(limit, 1), MAX_TURNS))
          .map((m) => ({ role: m.role, at: m.ts, text: cap(redact(m.text), TURN_CHARS) }));
        return json({ workspaceId: w.id, name: w.name, status: w.workspaceAgent.status, turns });
      },
    ),
    def(
      'standup',
      'The latest cached Standup (done / doing / blocked / next) of one Workspace, or of every open Workspace without `id`. Read from the cache: it never starts a model call, and a Workspace with no card yet shows `standup: null`.',
      { id: z.string().optional().describe('A Workspace id or name; leave out for all.') },
      async ({ id }) => {
        if (id) {
          const w = findWorkspace(fleet, id);
          return w ? json(await standupOf(deps, w)) : unknownWorkspace(fleet, id);
        }
        return json(await Promise.all(fleet.state.workspaces.map((w) => standupOf(deps, w))));
      },
    ),
    def(
      'list_open_cards',
      'The open "Needs you" cards in every Workspace (newest first per Workspace). Read-only: you cannot resolve them; tell the user or instruct the Workspace agent.',
      {},
      async () =>
        json(
          redactDeep(
            fleet.state.workspaces
              .map((w) => {
                const { cards } = openCardSummaries(fleet, w.id);
                return { workspaceId: w.id, name: w.name, cards };
              })
              .filter((w) => w.cards.length),
          ),
        ),
    ),
    def(
      'list_known_workspaces',
      'Repos Shephrd has had a Workspace on that are not open now (what the app lists as reopenable): root, name, last seen.',
      {},
      async () => json(deps.known(fleet).map((k) => ({ root: k.root, name: k.name, lastSeenAt: k.lastSeenAt }))),
    ),
    def(
      'list_repos',
      `GitHub repos the server's gh login can see. Without \`owner\`: the owners (you and your orgs, with access state). With \`owner\`: that owner's repos, most recently pushed first (at most ${REPOS_SHOWN}; narrow with \`query\`).`,
      {
        owner: z.string().optional().describe('A GitHub login from the owners list.'),
        query: z.string().optional().describe('Filter an owner\'s repos by name or description.'),
      },
      async ({ owner, query }) => {
        try {
          const gh = deps.gh();
          if (!owner) {
            const o = await gh.owners();
            return json({ status: o.status, viewer: o.viewer, owners: o.owners.map((x) => ({ login: x.login, kind: x.kind, access: x.access })) });
          }
          const all = await gh.repos(owner);
          const hits = all.repos.filter((r) => matches(r, (query ?? '').trim().slice(0, 100)));
          return json({ owner, total: hits.length, truncated: all.truncated || hits.length > REPOS_SHOWN, repos: hits.slice(0, REPOS_SHOWN).map((r) => ({ fullName: r.fullName, description: r.description ? cap(r.description, 160) : null, private: r.private, pushedAt: r.pushedAt })) });
        } catch (err) {
          return text((err as Error).message);
        }
      },
    ),
  ];
}

export const readTools: SupervisorToolBuilder = (ctx) => makeReadTools(ctx);
