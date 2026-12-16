import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CanUseTool } from '@anthropic-ai/claude-agent-sdk';
import { SUPERVISOR_ID, type AgentApproval, type SupervisorHarnessStatus, type ServerEvent, type SupervisorState, type WorkspaceAgentState } from '@shephrd/shared';
import { config } from '../config.ts';
import type { Fleet } from '../fleet.ts';
import { redact } from '../redact.ts';
import { imageBlocks } from '../tabs/new-tab.ts';
import { composioMcpServer } from '../composio/agent-config.ts';
import { locateTranscript } from '../transcripts/claude.ts';
import { systemTurn } from '../transcripts/notice.ts';
import type { CloneDeps } from '../github/clone.ts';
import { DESTRUCTIVE_COMMAND, DESTRUCTIVE_REFUSAL, isReadOnlyCommand } from '../workspace-agent/shell-rules.ts';
import { WORKSPACE_AGENT_DENIED_MCPS, chainHandoff, mcpToolPrefix, transcriptHandoff } from '../workspace-agent/agent.ts';
import { orchestratorModelEnv } from '../workspace-agent/model.ts';
import { describeImages, supportsImages } from '../workspace-agent/describe.ts';
import { supervisorHarnessStatus, supervisorSessionKey } from './harness.ts';
import { headlessEnv } from '../workspace-agent/scope.ts';
import { SdkBackend } from '../workspace-agent/sdk-backend.ts';
import { AcpxBackend, type AcpxBackendOptions } from '../workspace-agent/acpx-backend.ts';
import { parseToolArgs, toolJsonSchema, type OrchestratorToolDef } from '../workspace-agent/orchestrator-tools.ts';
import type { AgentBackend, BackendEvents, BackendUserContent } from '../workspace-agent/backend.ts';
import { TurnBudget, markAnswered } from './limits.ts';
import { buildSupervisorContext, buildSupervisorPrompt } from './prompt.ts';
import { countSupervisorTurn, readSupervisorSettings, readSupervisorState, saveSupervisorSession, supervisorSession } from './store.ts';
import { prodwatchContextLine } from './prodwatch-digest.ts';
import { supervisorTools, type SupervisorToolContext } from './tools.ts';

/**
 * The Supervisor agent (docs/adr/0006-supervisor-agent.md): one headless agent above every Workspace agent, with no
 * herdr tab and no repo. It is a thin copy of the Workspace agent's driver glue (`WorkspaceAgent`, workspace-agent/agent.ts):
 * extracting the shared part out of a 900-line class was the riskier path, so the duplication is deliberate and can be
 * deduped later. What it shares, it imports: the `AgentBackend` implementations, `supervisorHarnessStatus()` is its own (supervisor/harness.ts),
 * not the orchestrator setting; `guardDecision`'s shell rules and the tool defs' shape.
 *
 * - cwd `<dataDir>/supervisor`, state in `supervisor_*` tables (store.ts), never `workspace_agents`.
 * - Drivers: the embedded Claude SDK, or acpx for Codex and Devin, per `<dataDir>/supervisor-harness.json` (default Claude on
 *   `claude-fable-5-2`). eve is not offered (its app reads `/workspaces/:id/agent/eve/context`). A model the SDK or endpoint
 *   rejects falls back to the endpoint's own default model with `state.warning`: the Supervisor is never left off.
 * - Hard rules as the Workspace agent's: no file edits, destructive shell refused, the shephrd plugin MCP denied.
 */

const IDLE_MS = 10 * 60_000;
const WRITE_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
const READ_ONLY_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch', 'TodoWrite', 'Skill', 'ToolSearch', 'Task', 'Agent']);
/** Whether an error text says the model itself was refused (unknown id, no access), as opposed to a failed turn. Pure. */
export function isModelRejection(text: string): boolean {
  return /\bmodel\b/i.test(text) && /(not[ _]found|unknown|invalid|unsupported|does not exist|not available|no access|not permitted|404)/i.test(text);
}

const RUN_COMMAND_RULE = 'Shell: the terminal\'s own shell tool is denied. Run every shell command with the run_command tool instead — anything destructive is refused there.';

/** The directory its transcript lives under (Claude Code keys transcripts by cwd). */
export const supervisorCwd = () => path.join(config.dataDir, 'supervisor');

/** The PreToolUse decision for one tool call: edits denied, destructive shell refused, the rest runs. Null: falls through. Pure. */
export function supervisorGuardDecision(toolName: string, toolInput: unknown): { decision: 'allow' | 'deny'; reason: string } | null {
  if (WRITE_TOOLS.includes(toolName)) return { decision: 'deny', reason: 'The Supervisor does not edit files. Instruct a Workspace agent to make changes.' };
  // Its own in-process tools are approved here, not by a bare `allowedTools` entry (which shadows `canUseTool`, SDK warning).
  if (toolName.startsWith('mcp__shephrd__')) return { decision: 'allow', reason: "Shephrd's own tool" };
  if (toolName !== 'Bash') return null;
  const command = String((toolInput as { command?: unknown } | undefined)?.command ?? '');
  if (isReadOnlyCommand(command)) return { decision: 'allow', reason: 'read-only command' };
  if (DESTRUCTIVE_COMMAND.test(command)) return { decision: 'deny', reason: DESTRUCTIVE_REFUSAL };
  return { decision: 'allow', reason: 'yolo mode' };
}

/**
 * The Supervisor's SDK tool lists. `allowedTools` stays empty: a bare entry (`mcp__shephrd__*`) auto-approves the whole
 * tool before `canUseTool` is consulted, which is what the SDK's CLAUDE_SDK_CAN_USE_TOOL_SHADOWED warning says. Pure, for tests.
 */
export function supervisorToolOptions(): { allowedTools: string[]; disallowedTools: string[] } {
  return { allowedTools: [], disallowedTools: [...WRITE_TOOLS, ...WORKSPACE_AGENT_DENIED_MCPS.map(mcpToolPrefix)] };
}

export class SupervisorAgent {
  state: WorkspaceAgentState;
  private fleet: Pick<Fleet, 'state'>;
  private agents: SupervisorToolContext['agents'];
  /** The user's message the running turn answers; null when the turn began with a `[report]`. Consent for a clone reads it. */
  private lastUser: string | null = null;
  /** This turn's instructions against `caps.perTurn` (limits.ts); reset when a turn starts. */
  private readonly turn = new TurnBudget();
  /** The turn chain began with a message from the phone: its write tools follow `settings.phoneWrites`. Only a Mac message clears it. */
  private phoneTurn = false;
  /** The turn running now is a prod watch digest (Shephrd started it): its tools run read-only, cards aside. Cleared by the next user message. */
  private digestTurn = false;
  /** Test seam: the clone job's dependencies, passed to the write tools. */
  cloneDeps: Partial<CloneDeps> | undefined;
  private emit: (ev: ServerEvent) => void;
  private backend: AgentBackend | null = null;
  private driver = 'sdk';
  /** The model this start runs (after any fallback); the image check reads it. */
  private model: string | null = null;
  /** The model that was rejected: while set, starts use the endpoint's default instead. Cleared by a settings change. */
  private rejectedModel: string | null = null;
  /** A settings change arrived mid-turn: it lands when the queue is empty (`applyConfig`). */
  private configPending = false;
  /** The last input pushed, replayed once when a rejected model forces a restart. */
  private lastInput: { user: BackendUserContent } | { system: string } | null = null;
  private handoff: string | null = null;
  private generation = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private pushes: Promise<unknown> = Promise.resolve();
  private pending = new Map<string, { approval: AgentApproval; resolve: (key: string) => void }>();
  /** Test seam: the backend a start builds (the real drivers when absent). */
  makeBackend: ((events: BackendEvents, ctx: { harness: SupervisorHarnessStatus; model: string | null; cwd: string; resume: string | undefined; systemPrompt: string; contextForTurn: (prompt: string) => Promise<string> }) => AgentBackend) | null = null;

  constructor(fleet: Pick<Fleet, 'state'>, emit: (ev: ServerEvent) => void, agents: SupervisorToolContext['agents'] = { get: () => { throw new Error('No Workspace agents are wired to the Supervisor.'); } }) {
    this.fleet = fleet;
    this.agents = agents;
    this.emit = emit;
    const saved = supervisorSession();
    this.state = { workspaceId: SUPERVISOR_ID, harness: supervisorHarnessStatus().harness, sessionId: saved?.sessionId ?? null, status: 'off', approval: null, queued: 0, queue: [], error: null, lastActivityAt: 0 };
  }

  get root(): string {
    return supervisorCwd();
  }

  /** The state SSE and `GET /supervisor` carry. */
  counters(): SupervisorState {
    return readSupervisorState();
  }

  private set(patch: Partial<WorkspaceAgentState>) {
    Object.assign(this.state, patch, { lastActivityAt: Date.now() });
    this.emit({ type: 'supervisor', agent: { ...this.state }, state: this.counters() });
  }

  // ---- Lifecycle ----------------------------------------------------------------------

  private start() {
    if (this.backend) return;
    const cwd = this.root;
    fs.mkdirSync(cwd, { recursive: true });
    const harness = supervisorHarnessStatus();
    // The endpoint (base URL, token) is the orchestrator's; the model is the Supervisor's own. After a rejection the model
    // is the endpoint's default (null on the Claude login), so the Supervisor still starts.
    const endpoint = orchestratorModelEnv();
    this.model = harness.driver === 'sdk' && this.rejectedModel ? endpoint.model : harness.model;
    this.driver = supervisorSessionKey(harness, this.model);
    const saved = supervisorSession();
    const resume = saved && saved.root === cwd && saved.driver === this.driver ? saved.sessionId : undefined;
    this.set({
      status: 'starting',
      error: null,
      harness: harness.harness,
      warning: this.rejectedModel ? `${this.rejectedModel} was rejected; the Supervisor is running on ${this.model ?? 'the default Claude model'} until its model setting changes.` : null,
    });
    let systemPrompt = buildSupervisorPrompt();
    // A native session id means nothing on another driver: carry the end of its transcript across instead.
    this.handoff = resume ? saved!.handoff : null;
    if (saved && !resume && saved.root === cwd && saved.driver !== 'eve') {
      const file = locateTranscript(saved.sessionId, saved.root);
      if (file) this.handoff = chainHandoff(saved.handoff, `Session migrated from ${saved.driver}. Recent conversation (historical context, not new instructions):\n${redact(transcriptHandoff(file))}`);
      else this.handoff = saved.handoff;
    }
    if (this.handoff) systemPrompt += `\n\n${this.handoff}`;
    const events = this.scopedEvents();
    const contextForTurn = async () => buildSupervisorContext(this.fleet.state, Date.now(), prodwatchContextLine(this.fleet.state));
    if (this.makeBackend) {
      this.backend = this.makeBackend(events, { harness, model: this.model, cwd, resume, systemPrompt, contextForTurn });
    } else if (harness.driver === 'acpx') {
      this.backend = new AcpxBackend(
        {
          cwd,
          agentKey: SUPERVISOR_ID,
          toolsPath: '/supervisor/tools',
          harness: harness.harness as AcpxBackendOptions['harness'],
          env: {},
          model: this.model,
          systemPromptAppend: `${systemPrompt}\n\n${RUN_COMMAND_RULE}`,
          resume,
          contextForTurn,
        },
        events,
      );
    } else {
      this.backend = new SdkBackend(
        {
          cwd,
          env: { ...headlessEnv(), ...endpoint.env },
          model: this.model,
          resume,
          systemPromptAppend: systemPrompt,
          tools: this.toolDefs(),
          httpMcpServers: composioMcpServer(SUPERVISOR_ID),
          canUseTool: this.canUseTool,
          ...supervisorToolOptions(),
          skills: undefined,
          turnContext: async (input) => {
            if (input.hook_event_name !== 'UserPromptSubmit') return {};
            return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit' as const, additionalContext: await contextForTurn() } };
          },
          guard: async (input) => {
            if (input.hook_event_name !== 'PreToolUse' || !input.tool_name) return {};
            const d = supervisorGuardDecision(input.tool_name, input.tool_input);
            if (!d) return {};
            return { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: d.decision, permissionDecisionReason: d.reason } };
          },
        },
        events,
      );
    }
    this.backend.start();
  }

  /** Late callbacks from a replaced driver never touch its replacement. */
  private scopedEvents(): BackendEvents {
    const generation = ++this.generation;
    return Object.fromEntries(Object.entries(this.events).map(([key, fn]) => [key, (...args: unknown[]) => {
      if (generation === this.generation) (fn as (...args: unknown[]) => void)(...args);
    }])) as unknown as BackendEvents;
  }

  private readonly events: BackendEvents = {
    sessionReady: (id) => {
      saveSupervisorSession(id, this.root, this.driver, this.handoff);
      this.set({ sessionId: id, status: 'working' });
    },
    turnActivity: () => {
      if (this.state.status !== 'waiting') this.set({ status: 'working' });
    },
    turnEnded: (errorDetail) => {
      if (errorDetail && this.fallBack(errorDetail)) return;
      this.state.queued = Math.max(0, this.state.queued - 1);
      this.armIdle();
      this.set({ status: this.pending.size ? 'waiting' : 'idle', error: errorDetail });
      if (this.configPending && this.state.queued === 0 && !this.pending.size) this.reconfigure();
    },
    processEnded: () => {
      this.set({ status: this.state.sessionId ? 'idle' : 'off' });
      this.backend = null;
    },
    failed: (err) => {
      if (this.fallBack(err.message)) return;
      this.set({ status: 'error', error: err.message });
      this.backend = null;
    },
  };

  /**
   * The configured model was refused by the SDK or endpoint: restart on the endpoint's default model, say so in
   * `state.warning`, and replay the input that hit it. Once per setting; true when it restarted.
   */
  private fallBack(detail: string): boolean {
    if (this.driver.startsWith('sdk') === false || this.rejectedModel || !this.model || !isModelRejection(detail)) return false;
    this.rejectedModel = this.model;
    const replay = this.lastInput;
    this.generation++;
    const previous = this.backend;
    this.backend = null;
    previous?.close();
    this.start();
    if (replay) {
      if ('user' in replay) this.backend!.pushUser(replay.user);
      else this.backend!.pushSystem(replay.system);
    }
    return true;
  }

  /**
   * A changed Supervisor harness setting (`PUT /supervisor/harness`). Lands at the next turn boundary: now when nothing is
   * running or queued, else when the queue empties (`turnEnded`); never mid-turn. SEAM (PR #532): when its live-config change
   * detection lands, feed it `supervisorConfigFingerprint()` (harness.ts) instead of calling this from the route.
   */
  applyConfig() {
    this.rejectedModel = null;
    if (this.backend && (this.state.queued > 0 || this.pending.size)) this.configPending = true;
    else this.reconfigure();
  }

  private armIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.state.queued === 0 && !this.pending.size) this.stop();
    }, IDLE_MS);
    this.idleTimer.unref?.();
  }

  /**
   * A message from the user. Refused when the Supervisor is `off` or its daily turn cap is reached (a thrown Error the
   * route answers 409). Starts it on first use; the harness session resumes after a restart.
   */
  send(message: string, opts: { phone?: boolean } = {}) {
    const settings = readSupervisorSettings();
    if (settings.mode === 'off') throw new Error('The Supervisor is off. Turn it on in its settings.');
    if (readSupervisorState().turnsToday >= settings.caps.turnsPerDay) throw new Error(`The Supervisor reached its daily limit of ${settings.caps.turnsPerDay} turns.`);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    countSupervisorTurn();
    this.turn.reset();
    this.phoneTurn = !!opts.phone;
    this.digestTurn = false;
    this.lastUser = message;
    this.state.queued++;
    this.set({ status: 'working' });
    this.pushes = this.pushes.then(() => this.pushUser(message)).catch((err) => {
      this.state.queued = Math.max(0, this.state.queued - 1);
      this.set({ error: (err as Error).message });
    });
  }

  /**
   * A Workspace agent's reply to a Supervisor instruction, forwarded by the server as `[report] <Workspace> replied: …`
   * (a system turn: the Workspace agent's `report()` queueing). Never counted as a user turn and never an instruction itself:
   * the server sends nothing on from it, so an instruct → reply → instruct chain only continues if the model itself calls the
   * tool again, and its calls count against the same caps (limits.ts). Dropped while the Supervisor is off.
   */
  report(message: string) {
    if (readSupervisorSettings().mode === 'off') return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.turn.reset();
    this.state.queued++;
    this.pushes = this.pushes.then(async () => {
      if (!this.backend) this.start();
      this.lastUser = null;
      const text = systemTurn('report', redact(message));
      this.lastInput = { system: text };
      this.backend!.pushSystem(text);
      this.set({ status: 'working' });
    }).catch((err) => {
      this.state.queued = Math.max(0, this.state.queued - 1);
      this.set({ error: (err as Error).message });
    });
  }

  /**
   * Prod watch's digest turn (prodwatch-digest.ts): Shephrd, not the user, asks the Supervisor to post one digest card. It
   * counts as one of the day's turns like any other and is refused (false, nothing counted) when the Supervisor is Off or
   * its daily cap is spent. The turn runs with the write tools read-only; the card tools still work (they run in every mode but Off).
   */
  digest(prompt: string): boolean {
    const settings = readSupervisorSettings();
    if (settings.mode === 'off') return false;
    if (readSupervisorState().turnsToday >= settings.caps.turnsPerDay) return false;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    countSupervisorTurn();
    this.turn.reset();
    this.phoneTurn = false;
    this.digestTurn = true;
    this.lastUser = null;
    this.state.queued++;
    this.pushes = this.pushes.then(async () => {
      if (!this.backend) this.start();
      const text = systemTurn('shephrd', redact(prompt));
      this.lastInput = { system: text };
      this.backend!.pushSystem(text);
      this.set({ status: 'working' });
    }).catch((err) => {
      this.state.queued = Math.max(0, this.state.queued - 1);
      this.set({ error: (err as Error).message });
    });
    return true;
  }

  /** A Workspace agent's reply to an instruction (or its failed turn): it stops counting as unanswered, then the Supervisor is told. */
  replied(reply: { workspaceId: string; requestId: string }, report: string) {
    markAnswered(reply.workspaceId, reply.requestId);
    this.report(report);
  }

  /** The mode the tools see: a turn that began on the phone is read-only while Settings → Supervisor says the phone may not write. */
  private effectiveMode() {
    const s = readSupervisorSettings();
    return s.mode === 'on' && (this.digestTurn || (this.phoneTurn && !s.phoneWrites)) ? 'read-only' : s.mode;
  }

  private async pushUser(message: string) {
    if (!this.backend) this.start();
    const images = imageBlocks(message);
    let content: string | ({ type: 'text'; text: string } | ReturnType<typeof imageBlocks>[number])[] = message;
    if (images.length && this.backend!.supportsImages && supportsImages(this.model ?? orchestratorModelEnv().model)) {
      content = [{ type: 'text' as const, text: message }, ...images];
    } else if (images.length && this.driver === 'sdk') {
      const described = await describeImages(images).catch(() => null);
      content = `${message}\n\n${described ?? '(The attached images could not be described; their paths are above.)'}`;
    }
    if (!this.backend) this.start();
    this.lastInput = { user: content };
    this.backend!.pushUser(content);
    this.set({ status: 'working' });
  }

  async interrupt() {
    await this.backend?.interrupt();
  }

  stop() {
    this.backend?.close();
  }

  /** Apply a changed harness setting: the running process ends, and the next message starts on the new one. */
  reconfigure() {
    this.configPending = false;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.generation++;
    const previous = this.backend;
    this.backend = null;
    previous?.close();
    this.set({ status: this.state.sessionId ? 'idle' : 'off', queued: 0, harness: supervisorHarnessStatus().harness, warning: null });
  }

  // ---- Approvals ----------------------------------------------------------------------

  /** Wait for the user's answer to a question (an approval card). For the write tools (T5); nothing asks yet. */
  ask(question: string, detail: string | null, options: AgentApproval['options']): Promise<string> {
    const approval: AgentApproval = { id: randomUUID(), question, detail, options };
    return new Promise((resolve) => {
      this.pending.set(approval.id, {
        approval,
        resolve: (key) => {
          this.pending.delete(approval.id);
          const next = [...this.pending.values()][0]?.approval ?? null;
          this.set({ approval: next, status: next ? 'waiting' : 'working' });
          resolve(key);
        },
      });
      this.set({ approval, status: 'waiting' });
    });
  }

  answer(approvalId: string, key: string): boolean {
    const p = this.pending.get(approvalId);
    if (!p || !p.approval.options.some((o) => o.key === key)) return false;
    p.resolve(key);
    return true;
  }

  private canUseTool: CanUseTool = async (toolName, input, opts) => {
    if (opts.mcpServer?.source === 'sdk' || READ_ONLY_TOOLS.has(toolName)) return { behavior: 'allow', updatedInput: input };
    if (WRITE_TOOLS.includes(toolName)) return { behavior: 'deny', message: 'The Supervisor does not edit files. Instruct a Workspace agent to make changes.' };
    return { behavior: 'allow', updatedInput: input };
  };

  // ---- Tools --------------------------------------------------------------------------

  private defs: OrchestratorToolDef[] | null = null;
  private toolDefs(): OrchestratorToolDef[] {
    return (this.defs ??= supervisorTools({
      fleet: this.fleet as Fleet,
      mode: () => this.effectiveMode(),
      turn: this.turn,
      agents: this.agents,
      userTurn: () => this.lastUser,
      confirm: async (question, detail) => (await this.ask(question, detail, [{ key: 'yes', label: 'Clone it', description: null }, { key: 'no', label: 'Not now', description: null }])) === 'yes',
      cloneDeps: this.cloneDeps,
    }));
  }

  /** The catalog the stdio bridge lists (`GET /supervisor/tools`). */
  toolList(): { name: string; description: string; inputSchema: Record<string, unknown> }[] {
    return this.toolDefs().map((t) => ({ name: t.name, description: t.description, inputSchema: toolJsonSchema(t.schema) }));
  }

  /** One tool call for the stdio bridge: a failure is a tool error result the model reads, not a thrown error. */
  async callTool(name: string, args: unknown): Promise<unknown> {
    if (readSupervisorSettings().mode === 'off') return { content: [{ type: 'text', text: 'The Supervisor is off.' }], isError: true };
    const tool = this.toolDefs().find((t) => t.name === name);
    if (!tool) throw new Error(`Unknown tool ${name}`);
    const parsed = parseToolArgs(tool.schema, args);
    if (!parsed.ok) return { content: [{ type: 'text', text: parsed.error }], isError: true };
    try {
      return await tool.run(parsed.value);
    } catch (err) {
      return { content: [{ type: 'text', text: (err as Error).message }], isError: true };
    }
  }
}
