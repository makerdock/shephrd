import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { OpenWorkspaceResult } from '@shephrd/shared';
import { recordAction } from '../audit.ts';
import { Clones, type CloneDeps } from '../github/clone.ts';
import { Gh, GithubError, parseFullName } from '../github/gh.ts';
import { fleetHost } from '../github/routes.ts';
import { recallAsync } from '../memory/memory.ts';
import { which } from '../pa/acpx.ts';
import { agentReadPlaybook, agentUpdatePlaybook } from '../playbook/agent-tools.ts';
import { RootError, checkRepoUrl, openWorkspaceRequest } from '../workspaces/open.ts';
import { def, text, type OrchestratorToolDef } from '../workspace-agent/orchestrator-tools.ts';
import { getSettings } from '../prodwatch/store.ts';
import { checkInstruction, recordInstruction } from './limits.ts';
import { readSupervisorSettings } from './store.ts';
import type { SupervisorToolBuilder, SupervisorToolContext } from './tools.ts';

/**
 * The Supervisor's write tools (docs/adr/0006-supervisor-agent.md). Every one refuses in `read-only` mode, leaves an
 * audit row (audit.ts `recordAction`) whether it acted or not, and stays inside what the Workspace agent may already do:
 * it never creates repos, merges or deploys, and `create_workspace` runs the same checks as `POST /workspaces`.
 *
 * Not here: `answer_question`, `ask_decision` and `add_reminder`. The Workspace agent's versions write requests, cards and
 * reminders under a Workspace id (workspace-agent/chat-ask.ts, reminders.ts) that the Supervisor does not have, and its
 * reminders would wake a Workspace agent, so reusing them would be a hack. The clone consent card is the Supervisor's own
 * approval card (`SupervisorAgent.ask`, answered at `POST /supervisor/approval`); `recall` and the global playbook are here.
 */

/** Onboarding after a Workspace is opened: prod watch's detector runs for it on its own (plan: "Workspace added"). Nothing when prod watch is Off. */
const prodWatchNote = () => (getSettings().mode === 'off' ? {} : { prodWatch: `Prod watch will look for production data sources (Sentry, Vercel, …) in this Workspace (${getSettings().mode}); tell the user in one line.` });

const REQUEST_ID = /^[\w-]{1,40}$/;
/** How long `create_workspace` waits for a clone before telling the model it is still going. */
const CLONE_WAIT_MS = 10 * 60_000;

/** What a `message_workspace_agent` instruction asks of the Workspace agent: plan (read-only planner Session), build (default) or ask (an answer, no Session). */
export const INSTRUCTION_KINDS = ['plan', 'build', 'ask'] as const;
export type InstructionKind = (typeof INSTRUCTION_KINDS)[number];

const KIND_HEADER: Record<Exclude<InstructionKind, 'build'>, string> = {
  plan: '[kind: plan] Start a READ-ONLY planner Session (outcome plan, fleet-planner): it must not edit code or open a PR. Reply with the approaches and a recommended build plan.',
  ask: '[kind: ask] Answer from the repo and your Sessions; do not start a Session that builds.',
};

/** The text the Workspace agent receives. A plain `build` with no subject is the body as given (what the Supervisor always sent); `subject` is a passthrough for T8's reply check. */
export function instructionText(body: string, kind: InstructionKind, subject?: string): string {
  const head = [kind === 'build' ? null : KIND_HEADER[kind], subject ? `[subject: ${subject}]` : null].filter(Boolean);
  return head.length ? `${head.join('\n')}\n\n${body}` : body;
}

const refuseReadOnly = (what: string) => `The Supervisor is read-only: ${what} is a write, so it is refused. The user can turn writes on in Settings → Supervisor.`;

async function audited(what: string, target: string, run: () => Promise<{ outcome: 'ok' | 'refused'; detail: string; result: string }>) {
  try {
    const r = await run();
    await recordAction({ who: 'supervisor', what, target, outcome: r.outcome, detail: r.detail });
    return text(r.result);
  } catch (err) {
    const message = err instanceof RootError || err instanceof GithubError ? err.message : (err as Error).message;
    await recordAction({ who: 'supervisor', what, target, outcome: 'error', detail: message });
    return text(message);
  }
}

/** Whether the user's message of this turn names the repo (`owner/repo`, or its GitHub URL): then no consent card. */
export function userNamedRepo(userTurn: string | null, fullName: string): boolean {
  if (!userTurn) return false;
  const lower = userTurn.toLowerCase();
  const full = fullName.toLowerCase();
  return lower.includes(full) || lower.includes(`github.com/${full}`);
}

/** `owner/repo` from a `fullName`, or a github.com URL (`checkRepoUrl`'s checks first). */
export function repoFullName(input: { fullName?: string; repoUrl?: string }): string {
  if (input.fullName) {
    const parsed = parseFullName(input.fullName);
    if (!parsed) throw new RootError(400, 'fullName must look like owner/repo.');
    return `${parsed.owner}/${parsed.name}`;
  }
  const { url } = checkRepoUrl(input.repoUrl);
  const m = /^(?:https:\/\/github\.com\/|ssh:\/\/(?:[^@/]+@)?github\.com\/)([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(url);
  const parsed = m && parseFullName(`${m[1]}/${m[2]}`);
  if (!parsed) throw new RootError(400, 'Only github.com repositories can be cloned here.');
  return `${parsed.owner}/${parsed.name}`;
}

async function cloneAndOpen(ctx: SupervisorToolContext, fullName: string): Promise<{ workspaceId: string; dest: string }> {
  const host = fleetHost(ctx.fleet);
  const gh = new Gh();
  const clones = new Clones({ codeDir: host.codeDir, open: host.openWorkspace, openRepo: host.openRepo, url: (n) => gh.cloneUrl(n), gh: () => which('gh'), log: (l) => console.log(l), ...ctx.cloneDeps });
  const job = clones.start(fullName);
  const deadline = Date.now() + CLONE_WAIT_MS;
  while (job.state === 'cloning' || job.state === 'opening') {
    if (Date.now() > deadline) throw new Error(`Cloning ${fullName} is still running; check the Workspaces list later.`);
    await new Promise((r) => setTimeout(r, 200));
  }
  if (job.state === 'failed' || !job.workspaceId) throw new Error(job.error ?? `Couldn’t clone ${fullName}.`);
  return { workspaceId: job.workspaceId, dest: job.dest };
}

function needed<T>(dep: T | undefined, name: string): T {
  if (dep === undefined) throw new Error(`The Supervisor's write tools are not wired (${name} is missing).`);
  return dep;
}

export const writeTools: SupervisorToolBuilder = (ctx) => {
  const caps = () => ctx.caps?.() ?? readSupervisorSettings().caps;
  const readOnly = (what: string) => (ctx.mode() === 'read-only' ? refuseReadOnly(what) : null);
  const tools: OrchestratorToolDef[] = [
    def(
      'create_workspace',
      'Open a Workspace on a repo that already exists: either `root` (an existing git repo folder inside the user\'s home) or a GitHub repo to clone into the code folder (`fullName` "owner/repo", or its github.com `repoUrl`). Never creates a repository. Cloning a repo the user did not name in this message first asks them to confirm on a card. Returns the `workspaceId`.',
      {
        root: z.string().optional().describe('An existing git repo folder (absolute, or ~/…).'),
        fullName: z.string().optional().describe('GitHub owner/repo to clone.'),
        repoUrl: z.string().optional().describe('A github.com HTTPS or SSH URL to clone.'),
      },
      async (a) => {
        const given = [a.root, a.fullName, a.repoUrl].filter((x) => x !== undefined).length;
        const target = a.root ?? a.fullName ?? a.repoUrl ?? '(none)';
        const refused = readOnly('create_workspace');
        if (refused) return audited('create_workspace', target, async () => ({ outcome: 'refused', detail: 'read-only', result: refused }));
        return audited('create_workspace', target, async () => {
          if (given !== 1) throw new RootError(400, 'Give exactly one of root, fullName or repoUrl.');
          if (ctx.turn && ctx.turn.used >= caps().perTurn) {
            return { outcome: 'refused', detail: 'per-turn cap', result: `cap reached: ${caps().perTurn} instructions in one turn. Tell the user what is left and let them decide.` };
          }
          if (a.root !== undefined) {
            // The same call, and so the same checks, as POST /workspaces (http/routes.ts).
            const out: OpenWorkspaceResult = await openWorkspaceRequest({ root: a.root }, (root) => ctx.fleet.openWorkspace(root));
            if (ctx.turn) ctx.turn.used++;
            return { outcome: 'ok', detail: `opened ${out.workspaceId}`, result: JSON.stringify({ workspaceId: out.workspaceId, ...prodWatchNote() }) };
          }
          const fullName = repoFullName(a);
          if (!userNamedRepo((ctx.userTurn?.() ?? null), fullName)) {
            const yes = await needed(ctx.confirm, 'confirm')(`Clone ${fullName} and open it as a Workspace?`, `The Supervisor proposes cloning https://github.com/${fullName} into your code folder.`);
            if (!yes) return { outcome: 'refused', detail: 'the user declined the clone', result: `The user declined cloning ${fullName}. Do not ask again unless they bring it up.` };
          }
          const { workspaceId, dest } = await cloneAndOpen(ctx, fullName);
          if (ctx.turn) ctx.turn.used++;
          return { outcome: 'ok', detail: `cloned ${fullName} to ${dest}`, result: JSON.stringify({ workspaceId, ...prodWatchNote() }) };
        });
      },
    ),
    def(
      'message_workspace_agent',
      'Instruct a Workspace agent, in the user\'s name, to do ordinary work in its repo (it briefs a Session). It arrives tagged `[from the Supervisor]`, and its answer comes back to you as `[report] <Workspace> replied: …` — wait for that rather than asking again. It never grants approval for merges, deploys or new repos. Pass `kind: \'plan\'` when you lack context: the Workspace agent starts a read-only planner Session and its reply carries the approaches. Returns the `requestId` the reply will carry.',
      {
        id: z.string().describe('The Workspace id (from the context block).'),
        text: z.string().describe('What the user wants done, self-contained.'),
        requestId: z.string().optional().describe('Your own id for this instruction, to match its reply.'),
        kind: z.enum(INSTRUCTION_KINDS).optional().describe("'plan': start a read-only planner Session and report approaches (no code). 'build' (default): do the work. 'ask': answer without building."),
        subject: z.string().optional().describe('A short label of what this instruction is about (one task), echoed on its reply.'),
      },
      async (a) => {
        const requestId = a.requestId ?? `sup-${randomUUID().slice(0, 8)}`;
        const refused = readOnly('message_workspace_agent');
        return audited('message_workspace_agent', a.id, async () => {
          if (refused) return { outcome: 'refused', detail: 'read-only', result: refused };
          if (!REQUEST_ID.test(requestId)) throw new Error('requestId may only hold letters, digits, - and _ (40 at most).');
          const body = a.text.trim();
          if (!body) throw new Error('text is required.');
          const kind: InstructionKind = a.kind ?? 'build';
          if (!INSTRUCTION_KINDS.includes(kind)) throw new Error(`kind must be one of ${INSTRUCTION_KINDS.join(', ')}.`);
          const subject = a.subject?.trim().replace(/\s+/g, ' ');
          if (subject !== undefined && subject.length > 120) throw new Error('subject may be 120 characters at most.');
          const ws = ctx.fleet.state.workspaces.find((w) => w.id === a.id);
          if (!ws) throw new Error(`No Workspace ${a.id}.`);
          if (!ws.root) throw new Error(`${ws.name} has no folder, so it has no Workspace agent.`);
          const agents = needed(ctx.agents, 'agents');
          if (ctx.turn) {
            const why = checkInstruction(ws.id, ws.profile?.name ?? ws.name, caps(), ctx.turn, Date.now(), (id, rid) => ctx.agents?.get(id).instructionPending?.(rid) ?? true);
            if (why) return { outcome: 'refused', detail: why, result: why };
          }
          agents.get(ws.id).instruct(instructionText(body, kind, subject || undefined), requestId, subject || undefined);
          if (ctx.turn) recordInstruction(ws.id, requestId, ctx.turn, Date.now(), subject || undefined);
          return { outcome: 'ok', detail: `request ${requestId} (${kind}${subject ? `, ${subject}` : ''}): ${body.slice(0, 200)}`, result: JSON.stringify({ ok: true, requestId, kind, workspace: ws.name }) };
        });
      },
    ),
    def(
      'recall',
      'Search local long-term memory (the user\'s preferences and decisions, project facts, delivered outcomes, Session reports, PRs) across every Workspace.',
      { query: z.string() },
      async (a) => text(JSON.stringify(await recallAsync(a.query, null, 10))),
    ),
    def(
      'read_playbook',
      'Read the global playbook (how the user wants their agents to work) and its last changes.',
      {},
      async () => {
        try {
          return text(JSON.stringify(agentReadPlaybook(null, 'global')));
        } catch (err) {
          return text((err as Error).message);
        }
      },
    ),
    def(
      'update_playbook',
      'Record a lasting preference the user stated ("from now on…", "always…") in the global playbook, or undo one of its changes. Usually `append-rule` under `User rules`. Not for one-off instructions; you cannot replace or reset the playbook.',
      {
        op: z.enum(['set-section', 'append-rule', 'remove-rule', 'undo']),
        section: z.string().optional().describe('Heading without `## `, e.g. "User rules".'),
        body: z.string().optional().describe('set-section: the section\'s whole new body.'),
        rule: z.string().optional().describe('append-rule / remove-rule: the bullet text, without `- `.'),
        changeId: z.string().optional().describe('undo: the change id from read_playbook.'),
        reason: z.string().optional().describe("Required except for undo: the user's words."),
      },
      async (a) => {
        const refused = readOnly('update_playbook');
        return audited('update_playbook', `global:${a.op}`, async () => {
          if (refused) return { outcome: 'refused', detail: 'read-only', result: refused };
          const out = agentUpdatePlaybook(null, { ...a, scope: 'global' });
          return { outcome: 'ok', detail: `${a.op}${a.rule ? `: ${a.rule.slice(0, 200)}` : ''}`, result: JSON.stringify(out) };
        });
      },
    ),
  ];
  return tools;
};
