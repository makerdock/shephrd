import { createSdkMcpServer, query, tool, type CanUseTool, type McpServerConfig, type Query, type SDKSystemMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AgentBackend, BackendEvents, BackendUserContent } from './backend.ts';
import type { OrchestratorModelOption } from '@shephrd/shared';
import type { LiveInit, LiveMcp } from './backend.ts';
import type { OrchestratorToolDef } from './orchestrator-tools.ts';
import { spawnHeadless } from './scope.ts';
import { LiveText, type StreamEventLike } from './live-text.ts';

/**
 * The embedded Claude Code backend: one headless Claude Agent SDK session per Workspace, exactly what
 * `WorkspaceAgent` ran inline before the driver split (docs/plans/orchestrator-harness.md). Everything
 * SDK-shaped lives here: the `Inbox` async iterable the query reads, the `query()` options (the `claude_code`
 * system prompt preset, `settingSources`, the hooks wiring `turnContext`/`guard` in, `canUseTool`), the consume
 * loop translating SDK messages into `BackendEvents`, and `mcpServerStatus()` as the capabilities probe.
 */


/** The parts of an SDK `init` message `LiveInit` keeps (plugin paths dropped). */
export function liveInit(m: Pick<SDKSystemMessage, 'mcp_servers' | 'skills' | 'plugins' | 'plugin_errors'>): LiveInit {
  return {
    mcpServers: (m.mcp_servers ?? []).map((s) => ({ name: s.name, status: s.status, source: s.source })),
    skills: [...(m.skills ?? [])],
    plugins: (m.plugins ?? []).map((p) => ({ name: p.name, version: p.version })),
    pluginErrors: (m.plugin_errors ?? []).map((e) => ({ plugin: e.plugin, type: e.type, message: e.message })),
  };
}

/** An async queue the SDK reads user messages from; `push` feeds it, `close` ends the session. */
class Inbox implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private closed = false;

  push(m: SDKUserMessage) {
    this.items.push(m);
    this.wake?.();
  }

  close() {
    this.closed = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator]() {
    for (;;) {
      while (this.items.length) yield this.items.shift()!;
      if (this.closed) return;
      await new Promise<void>((r) => (this.wake = r));
      this.wake = null;
    }
  }
}

export interface SdkBackendOptions {
  cwd: string;
  env: Record<string, string | undefined>;
  /** `--model`; null means the harness default, so no flag at all. */
  model: string | null;
  /** The saved session id to resume, undefined for a fresh session. */
  resume: string | undefined;
  /** `buildSystemPrompt` output, appended to the `claude_code` preset. */
  systemPromptAppend: string;
  /** The harness-neutral tool defs (orchestrator-tools.ts), wrapped in the SDK's `tool()` here. */
  tools: OrchestratorToolDef[];
  /** Transport-independent HTTP MCP servers (Composio), merged with the in-process shephrd tools. */
  httpMcpServers: Record<string, McpServerConfig>;
  canUseTool: CanUseTool;
  allowedTools: string[];
  disallowedTools: string[];
  /** The skills allowlist; undefined leaves the CLI's default (every discovered skill). */
  skills: string[] | undefined;
  turnContext: (input: { hook_event_name: string; prompt?: string }) => Promise<Record<string, unknown>>;
  guard: (input: { hook_event_name: string; tool_name?: string; tool_input?: unknown }, signal: AbortSignal) => Promise<Record<string, unknown>>;
}

export class SdkBackend implements AgentBackend {
  readonly kind = 'sdk' as const;
  readonly supportsImages = true;
  private inbox: Inbox | null = null;
  private q: Query | null = null;
  private readonly opts: SdkBackendOptions;
  private readonly events: BackendEvents;

  constructor(opts: SdkBackendOptions, events: BackendEvents) {
    this.opts = opts;
    this.events = events;
  }

  start(): void {
    if (this.q) return;
    const o = this.opts;
    this.inbox = new Inbox();
    this.q = query({
      prompt: this.inbox,
      options: {
        cwd: o.cwd,
        env: o.env,
        // Its own process group: herdr must not see this Claude as an agent in the server's pane (scope.ts).
        spawnClaudeCodeProcess: spawnHeadless,
        ...(o.model ? { model: o.model } : {}),
        resume: o.resume,
        // The reply's text as it is written (`stream_event`s), so the chat can show it growing (consume → partialText).
        includePartialMessages: true,
        systemPrompt: { type: 'preset', preset: 'claude_code', append: o.systemPromptAppend },
        settingSources: ['user', 'project'],
        // Composio (composio/): its session MCP server through Shephrd's proxy, which adds the key and holds outward calls
        // for `approveOutward`. Only when a key is set; a key added later reaches the agent on its next start.
        mcpServers: { shephrd: this.sdkTools(), ...o.httpMcpServers },
        canUseTool: o.canUseTool,
        allowedTools: o.allowedTools,
        disallowedTools: o.disallowedTools,
        ...(o.skills ? { skills: o.skills } : {}),
        hooks: {
          UserPromptSubmit: [{ hooks: [async (input) => o.turnContext(input as { hook_event_name: string; prompt?: string })] }],
          // Enforced whatever your settings allow (bypass/auto mode skips canUseTool): see guard().
          PreToolUse: [{ hooks: [async (input, _id, { signal }) => o.guard(input as { hook_event_name: string; tool_name?: string; tool_input?: unknown }, signal)], timeout: 6 * 3600 }],
        },
      },
    });
    void this.consume(this.q);
  }

  pushUser(content: BackendUserContent): void {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    this.inbox?.push({ type: 'user', message: { role: 'user', content: content as any }, parent_tool_use_id: null, priority: 'next' } as SDKUserMessage);
  }

  pushSystem(text: string): void {
    this.inbox?.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, priority: 'later' } as SDKUserMessage);
  }

  async interrupt(): Promise<void> {
    await this.q?.interrupt();
  }

  close(): void {
    this.inbox?.close();
  }

  /** After a turn: `mcpServerStatus()` is fresher than `init`. A failed query keeps what was published. */
  async probeMcp(): Promise<LiveMcp[] | null> {
    if (!this.q) return null;
    try {
      const status = await this.q.mcpServerStatus();
      return status.map((s) => ({ name: s.name, status: s.status, source: s.source }));
    } catch {
      return null;
    }
  }

  /** The models Claude Code reports for this login and endpoint. Null when the query is gone or can't answer. */
  async models(): Promise<OrchestratorModelOption[] | null> {
    if (!this.q) return null;
    try {
      const list = await this.q.supportedModels();
      return list.map((m) => ({ id: m.value, name: m.displayName, description: m.description }));
    } catch {
      return null;
    }
  }

  /** The harness-neutral defs as an in-process SDK MCP server (`mcp__shephrd__*`). */
  private sdkTools() {
    return createSdkMcpServer({
      name: 'shephrd',
      // `run_command` is the acpx backend's shell (the harness's own is policy-denied there); the SDK agent keeps
      // its Bash with the guard hook instead, and one shell per agent keeps the prompt unambiguous.
      tools: this.opts.tools.filter((d) => d.name !== 'run_command').map((d) =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        tool(d.name, d.description, d.schema as any, (args: any) => d.run(args)),
      ),
    });
  }

  private async consume(q: Query) {
    const live = new LiveText();
    try {
      for await (const m of q) {
        if (m.type === 'stream_event') {
          // The main thread's reply only: a subagent's text never reaches the chat (sidechains are dropped there too).
          if (m.parent_tool_use_id) continue;
          const update = live.feed(m.event as StreamEventLike);
          if (update) this.events.partialText?.(m.session_id, update);
        } else if (m.type === 'system' && m.subtype === 'init') {
          this.events.sessionReady(m.session_id);
          this.events.init?.(liveInit(m as SDKSystemMessage));
        } else if (m.type === 'assistant' || m.type === 'user') {
          this.events.turnActivity();
        } else if (m.type === 'result') {
          this.events.turnEnded(m.subtype === 'success' ? null : `Turn ended: ${m.subtype}`);
        }
      }
      // The process ended (idle shutdown or closed inbox). Its session is saved: it resumes on the next message.
      this.events.processEnded();
    } catch (err) {
      this.events.failed(err as Error);
    } finally {
      this.q = null;
      this.inbox = null;
    }
  }
}
