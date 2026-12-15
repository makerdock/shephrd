import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AgentBackend, BackendEvents, BackendUserContent } from './backend.ts';
import { cancelPrompt, ensureSession, runPrompt, type AcpxTarget } from '../pa/acpx.ts';
import { writeOrchestratorPolicy } from './acpx-policy.ts';
import { config } from '../config.ts';

/**
 * The acpx backend (docs/plans/orchestrator-harness.md): one named acpx session per Workspace (`orchestrator-<id>`,
 * `cwd` the Workspace root) driving Claude Code or Codex through the same driver the PA uses. What changes hands
 * versus the SDK backend:
 *
 * - **Turns are one `runPrompt` each**, not a continuous stream. `pushUser`/`pushSystem` queue; the drain loop takes
 *   everything pending into one prompt, so the SDK's mid-turn priority distinction (`next` cuts in, `later` waits)
 *   becomes coarse turn-boundary batching — accepted in the plan.
 * - **The `<shephrd-context>` block is prepended** to every prompt (`contextForTurn`), replacing the SDK's
 *   UserPromptSubmit hook. Only the messages themselves go to the transcript, never the context.
 * - **Permissions are policy, not cards** (acpx-policy.ts): edits and the harness shell are hard-denied, shell runs
 *   through the `run_command` MCP tool with server-side enforcement, everything else is approved and visible.
 * - **The chat transcript is synthesized**: acpx writes no Claude Code JSONL, so this backend appends one itself at
   * the path `locateTranscript` resolves — user turns when they are sent, assistant text when a turn ends, tool
 *   calls as their events stream. Every downstream reader (the tracker poll, acks, decision anchors, media) is
 *   unchanged. Mid-turn prose doesn't stream (the tracker's same-id merge joins parts with paragraph breaks, so
 *   progressive chunks would shred the text); tool calls do show live.
 *
 * The session id is the transcript's continuity: the ledger's id is reused when it belongs to this driver, so the
 * chat survives restarts; a fresh uuid otherwise (a harness switch starts a fresh session — conversations don't port).
 */

/** One queued input: the user's own message (`user`) or a tagged system batch (`system`, the `[report]`/`[reminder]` text). */
interface QueuedInput {
  kind: 'user' | 'system';
  text: string;
  /** The agent's id for it, handed back in `turnEnded`. */
  id?: string;
}

export interface AcpxBackendOptions {
  cwd: string;
  /** The Workspace this agent serves; the key when `agentKey` is absent. */
  workspaceId?: string;
  /** The agent's own key (MCP config name, acpx session name, bridge env) when it has no Workspace: the Supervisor's. */
  agentKey?: string;
  /** The tools route under `/api` the stdio bridge calls instead of `/workspaces/:id/agent/tools` (the Supervisor's `/supervisor/tools`). */
  toolsPath?: string;
  harness: 'claude' | 'codex' | 'devin';
  /** Extra env for the harness; `{}` for Codex and Devin, which use their own local login. */
  env: Record<string, string | undefined>;
  model: string | null;
  systemPromptAppend: string;
  /** The ledger's session id when it belongs to this driver (the transcript's continuity), undefined for a fresh one. */
  resume: string | undefined;
  /** The `<shephrd-context>` block for one prompt (turn-context.ts), given the messages' own text for recall. */
  contextForTurn: (promptText: string) => Promise<string>;
}

/** The key an agent's files and acpx session are named by: its `agentKey`, else its Workspace id. */
function agentKeyOf(opts: Pick<AcpxBackendOptions, 'agentKey' | 'workspaceId'>): string {
  return opts.agentKey ?? opts.workspaceId ?? '';
}

/** Idle seconds before acpx's queue owner shuts down; the named session persists and resumes on the next prompt. */
const TTL_SECONDS = 300;
/** One turn's ceiling, generous for a supervision turn that reads Sessions and spawns work. */
const TIMEOUT_SECONDS = 900;

/** A user-turn line in the Claude Code JSONL shape the transcript tracker reads. Pure, for tests. */
export function userLine(text: string, ts: number): string {
  return JSON.stringify({ type: 'user', uuid: randomUUID(), timestamp: new Date(ts).toISOString(), message: { content: text } });
}

/** An assistant prose line, one complete text part (written at turn end — see the file doc for why not per chunk). Pure. */
export function assistantLine(text: string, ts: number): string {
  return JSON.stringify({ type: 'assistant', uuid: randomUUID(), timestamp: new Date(ts).toISOString(), message: { id: `acpx-${randomUUID()}`, content: [{ type: 'text', text }] } });
}

/** A tool call line (the ACP event as a Claude-shaped `tool_use`). `name` carries what the harness titled it. Pure. */
export function toolUseLine(call: { id: string; name: string; input: Record<string, unknown> | null }, ts: number): string {
  return JSON.stringify({ type: 'assistant', uuid: randomUUID(), timestamp: new Date(ts).toISOString(), message: { content: [{ type: 'tool_use', id: call.id, name: call.name, input: call.input ?? {} }] } });
}

/** The result line closing one tool call (`completed`/`failed` in the ACP stream); the output text never crosses ACP. Pure. */
export function toolResultLine(callId: string, failed: boolean, ts: number): string {
  return JSON.stringify({ type: 'user', uuid: randomUUID(), timestamp: new Date(ts).toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: callId, is_error: failed, content: '' }] } });
}

export class AcpxBackend implements AgentBackend {
  readonly kind = 'acpx' as const;
  // Image blocks have no path over the stdin prompt: the agent describes them with the cheap model instead (describe.ts).
  readonly supportsImages = false;
  private readonly opts: AcpxBackendOptions;
  private readonly events: BackendEvents;
  private readonly sessionId: string;
  private readonly inbox: QueuedInput[] = [];
  /** What the prompt running now holds. */
  private running: QueuedInput[] = [];
  private readonly mcpConfig: string;
  private draining = false;
  private closed = false;
  private started = false;

  constructor(opts: AcpxBackendOptions, events: BackendEvents) {
    this.opts = opts;
    this.events = events;
    this.sessionId = opts.resume ?? randomUUID();
    this.mcpConfig = path.join(config.dataDir, `orchestrator-mcp-${agentKeyOf(opts)}.json`);
  }

  /** The acpx target for every run: named session in the Workspace root, the policy deciding permissions. */
  private target(): AcpxTarget {
    return {
      agent: this.opts.harness,
      cwd: this.opts.cwd,
      session: `orchestrator-${agentKeyOf(this.opts)}-${this.sessionId}`,
      model: this.opts.model,
      systemPrompt: this.opts.systemPromptAppend,
      ttlSeconds: TTL_SECONDS,
      timeoutSeconds: TIMEOUT_SECONDS,
      mcpConfig: this.mcpConfig,
      permissionPolicy: writeOrchestratorPolicy(this.opts.harness),
      env: this.opts.env,
    };
  }

  /** The `--mcp-config` pointing the harness at the stdio tools server, rewritten on every start (the PA's pattern). */
  private writeMcpConfig() {
    const body = {
      mcpServers: [
        {
          name: 'shephrd',
          command: process.execPath,
          args: ['--disable-warning=ExperimentalWarning', path.join(import.meta.dirname, 'mcp-stdio.ts')],
          env: [
            { name: 'SHEPHRD_PORT', value: String(config.port) },
            { name: 'SHEPHRD_WORKSPACE_ID', value: agentKeyOf(this.opts) },
            // An agent with its own key (the Supervisor) has its own tools route, not a Workspace's.
            ...(this.opts.toolsPath ? [{ name: 'SHEPHRD_TOOLS_PATH', value: this.opts.toolsPath }] : []),
          ],
        },
      ],
    };
    fs.mkdirSync(config.dataDir, { recursive: true });
    fs.writeFileSync(this.mcpConfig, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.writeMcpConfig();
    // The transcript's continuity is established before the first prompt: the chat reads it from the first line on.
    this.events.sessionReady(this.sessionId);
    void this.drain();
  }

  pushUser(content: BackendUserContent, id?: string) {
    this.inbox.push({ kind: 'user', id, text: typeof content === 'string' ? content : content.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('\n') });
    void this.drain();
  }

  pushSystem(text: string, id?: string) {
    this.inbox.push({ kind: 'system', id, text });
    void this.drain();
  }

  async interrupt() {
    if (!this.started) return;
    await cancelPrompt(this.target()).catch(() => {});
  }

  close() {
    // Nothing to shut down: the named session persists in acpx's own storage and its queue owner idles out on the
    // ttl. A turn in flight finishes; its outcome events still land (they only adjust the agent's state machine).
    this.closed = true;
    this.events.processEnded(this.running.flatMap((i) => i.id ?? []));
  }

  /** The transcript this chat is read from, at exactly the path `locateTranscript` resolves for this cwd. */
  private transcriptFile(): string {
    const dir = path.join(config.claudeProjectsDir, this.opts.cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, `${this.sessionId}.jsonl`);
  }

  private appendTranscript(lines: string[]) {
    if (!lines.length) return;
    fs.appendFileSync(this.transcriptFile(), `${lines.join('\n')}\n`);
  }

  /**
   * The drain loop: one turn at a time, everything pending concatenated into one prompt — user messages in order,
   * system batches with them — prepended with the turn's `<shephrd-context>`. User turns hit the transcript before
   * the prompt runs so the app's acks settle; the assistant's prose lands when the turn ends.
   */
  private async drain() {
    if (this.draining || this.closed || !this.started) return;
    this.draining = true;
    try {
      while (this.inbox.length && !this.closed) {
        const items = this.inbox.splice(0);
        this.running = items;
        const text = items.map((i) => i.text).join('\n\n');
        let errorDetail: string | null = null;
        try {
          const context = await this.opts.contextForTurn(text).catch(() => '');
          const now = Date.now();
          // Every input is a user turn in the transcript, exactly what the SDK session's inbox produced.
          this.appendTranscript(items.map((i) => userLine(i.text, now)));
          const target = this.target();
          await ensureSession(target);
          const lines: string[] = [];
          let reply = '';
          // One tool_use line per call, written on its first event; one result line when it closes.
          const writtenTools = new Set<string>();
          const doneTools = new Set<string>();
          await runPrompt(
            target,
            `${context ? `${context}\n\n` : ''}${text}`,
            (chunk) => {
              reply += chunk;
              this.events.turnActivity();
            },
            (ev) => {
              this.events.turnActivity();
              if (!writtenTools.has(ev.id)) {
                writtenTools.add(ev.id);
                lines.push(toolUseLine({ id: ev.id, name: ev.title ?? ev.kind ?? 'tool', input: ev.input }, Date.now()));
              }
              if ((ev.status === 'completed' || ev.status === 'failed') && !doneTools.has(ev.id)) {
                doneTools.add(ev.id);
                lines.push(toolResultLine(ev.id, ev.status === 'failed', Date.now()));
              }
            },
          );
          if (reply.trim()) lines.push(assistantLine(reply.trim(), Date.now()));
          this.appendTranscript(lines);
        } catch (err) {
          errorDetail = (err as Error).message;
        }
        // One turnEnded per consumed input: the agent counts its queue down exactly, a batch failure failing all of it.
        this.running = [];
        for (const i of items) this.events.turnEnded(errorDetail, i.id ? { id: i.id } : undefined);
      }
    } finally {
      this.draining = false;
    }
  }
}
