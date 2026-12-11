import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PaAgent } from '@shephrd/shared';
import { ownChild } from '../shutdown.ts';
import { headlessEnv } from '../workspace-agent/scope.ts';

/**
 * Thin child-process driver for acpx (the Agent Client Protocol CLI). acpx is expected on PATH;
 * it is never a dependency of shephrd. `--format json` prints the ACP JSON-RPC traffic one
 * object per line, which `runPrompt` parses as it arrives.
 */

/**
 * The server's PATH plus the places Claude Code and Codex install themselves. The launchd agent
 * runs with a minimal PATH that misses `~/.local/bin`, where the `claude` installer puts it.
 * Homebrew's bins are added for `gh`, which the Close check (`tabs/close-check.ts`) runs.
 */
export const SEARCH_PATH = [
  ...(process.env.PATH ?? '').split(path.delimiter),
  path.join(os.homedir(), '.local', 'bin'),
  path.join(os.homedir(), '.claude', 'local'),
  '/opt/homebrew/bin',
  '/usr/local/bin',
]
  .filter((dir, i, all) => dir && all.indexOf(dir) === i)
  .join(path.delimiter);

/** Absolute path of `bin` on `SEARCH_PATH`, or null. */
export function which(bin: string): string | null {
  for (const dir of SEARCH_PATH.split(path.delimiter)) {
    if (!dir) continue;
    const file = path.join(dir, bin);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return file;
    } catch {
      // not here
    }
  }
  return null;
}

/** Every harness acpx can drive for the PA, in preference order: Claude Code first. */
export const PA_AGENTS: readonly PaAgent[] = ['claude', 'codex', 'devin'];

/** The harnesses installed where the server can run them, Claude Code first. */
export function detectAgents(): PaAgent[] {
  return PA_AGENTS.filter((agent) => which(agent));
}

/** The first installed harness in `PA_AGENTS` order, or null. */
export function detectAgent(): PaAgent | null {
  return detectAgents()[0] ?? null;
}

export class AcpxError extends Error {
  /** `missing` when the acpx binary could not be started at all. */
  readonly code: 'missing' | 'failed';
  constructor(message: string, code: 'missing' | 'failed') {
    super(message);
    this.code = code;
  }
}

export interface AcpxTarget {
  agent: PaAgent;
  /** The PA's home: acpx scopes sessions per cwd, so this must never be a repo. */
  cwd: string;
  session: string;
  /** Passed as `--model`; null means the harness's own default, so no flag at all. */
  model: string | null;
  systemPrompt: string;
  /** Idle seconds before acpx's queue owner (the live harness process) shuts down. */
  ttlSeconds: number;
  timeoutSeconds: number;
  /**
   * acpx `--mcp-config` file: the MCP servers loaded into the session (Shephrd's tools, `mcp.ts`). Null for a
   * tool-less session (the prompt parser, `prompts/parse.ts`), which also runs with every tool denied.
   */
  mcpConfig: string | null;
  /**
   * Without an `mcpConfig`: let the agent read files (Read, Glob, Grep, reads auto-approved) and deny everything else,
   * instead of no tools at all. The Workspace profiler (`workspaces/profile.ts`) explores a repo this way.
   */
  readOnly?: boolean;
  /**
   * An acpx `--permission-policy` file, replacing the approve/deny flags entirely: exact-token rules plus a
   * `defaultAction` (workspace-agent/acpx-policy.ts for the orchestrator). Matching is exact-token, never a
   * pattern, so destructive shell commands cannot be policy-denied — deny `execute` wholesale instead.
   */
  permissionPolicy?: string;
  /** Extra environment merged over `acpxEnv()` — the orchestrator's endpoint env (`ANTHROPIC_BASE_URL`…) for acpx-claude. */
  env?: Record<string, string | undefined>;
}

/** Tools a `readOnly` target may use. Anything that writes or runs a command is denied. */
const READ_ONLY_TOOLS = 'Read,Glob,Grep';

/**
 * Global flags. Every tool call is approved: the PA's raw shell and herdr CLI are its fallback, trusted and logged
 * in the Group chat rather than gated (docs/adr/0003). Before #11 this was `--deny-all`. A target without an
 * `mcpConfig` only reads text it is given, so it gets no tools at all. A `permissionPolicy` target decides every
 * call by its own rules file instead of these flags.
 */
function globalArgs(t: Omit<AcpxTarget, 'session'>): string[] {
  return [
    '--cwd', t.cwd,
    ...(t.permissionPolicy
      ? ['--permission-policy', t.permissionPolicy, ...(t.mcpConfig ? ['--mcp-config', t.mcpConfig] : [])]
      : t.mcpConfig
        ? ['--approve-all', '--mcp-config', t.mcpConfig]
        : t.readOnly
          ? ['--approve-reads', '--non-interactive-permissions', 'deny', '--allowed-tools', READ_ONLY_TOOLS]
          : ['--deny-all', '--allowed-tools', '']),
    '--format', 'json',
    '--ttl', String(t.ttlSeconds),
    '--timeout', String(t.timeoutSeconds),
    '--append-system-prompt', t.systemPrompt,
    ...(t.model ? ['--model', t.model] : []),
  ];
}

/** The environment of every `acpx` run: `headlessEnv()` with the full `SEARCH_PATH`. */
export function acpxEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  return { ...headlessEnv(env), PATH: SEARCH_PATH };
}

/** Codex uses the local ChatGPT login; inherited API keys must not silently change billing. */
export function targetEnv(t: Pick<AcpxTarget, 'agent' | 'env'>, inherited: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  if (t.agent !== 'codex') return { ...t.env };
  // codex-acp accepts CODEX_CONFIG as JSON config overrides. Keep unrelated overrides, but pin provider and auth.
  const raw = t.env?.CODEX_CONFIG ?? inherited.CODEX_CONFIG;
  const overrides = raw ? JSON.parse(raw) : {};
  return {
    ...t.env,
    CODEX_PATH: which('codex') ?? inherited.CODEX_PATH,
    OPENAI_API_KEY: undefined, CODEX_API_KEY: undefined, OPENAI_BASE_URL: undefined,
    MODEL_PROVIDER: undefined, DEFAULT_AUTH_REQUEST: undefined,
    CODEX_CONFIG: JSON.stringify({ ...overrides, model_provider: 'openai', forced_login_method: 'chatgpt' }),
  };
}

interface RunResult {
  code: number | null;
  stderr: string;
}

function run(args: string[], opts: { stdin?: string; onLine?: (line: string) => void; killAfterMs: number; env?: Record<string, string | undefined> }): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    // Without the herdr pane identity (`headlessEnv`): these are the server's own Claude runs (Workspace profiles and
    // logo runs in each repo, the prompt parser, the PA). A server started inside a herdr pane passed `HERDR_PANE_ID`
    // on, and herdr's Claude hook then bound each run's headless session to that pane: the primary checkout's tab
    // showed lumen-app's profile run, its transcript was refused as headless, and the pane fell back to screen reads.
    // `leaves`: a named session's queue owner stays for `--ttl` seconds after this acpx has exited.
    const child = ownChild(spawn('acpx', args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...acpxEnv(), ...opts.env } as NodeJS.ProcessEnv }), { leaves: true });
    let stderr = '';
    let buf = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), opts.killAfterMs);
    child.on('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(
        err.code === 'ENOENT'
          ? new AcpxError("acpx isn't installed, or isn't on the shephrd server's PATH. Install it with `npm i -g acpx`.", 'missing')
          : new AcpxError(`Couldn't start acpx: ${err.message}`, 'failed'),
      );
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) opts.onLine?.(line);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-8000);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (buf.trim()) opts.onLine?.(buf.trim());
      resolve({ code, stderr });
    });
    child.stdin.on('error', () => {}); // the child may exit before reading stdin
    child.stdin.end(opts.stdin ?? '');
  });
}

/** The useful tail of acpx's stderr, minus its `[acpx]` progress chatter. */
function stderrTail(stderr: string): string {
  const lines = stderr
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^\[acpx\] (session|agent|cwd|created)/.test(l));
  return lines.slice(-6).join('\n');
}

/**
 * Create the named session in the PA's home if it doesn't exist yet. Idempotent. The first run after an adapter
 * update spends minutes in `npx` fetching it before `initialize` answers, hence the long wait.
 */
export async function ensureSession(t: AcpxTarget): Promise<void> {
  const res = await run([...globalArgs(t), t.agent, 'sessions', 'ensure', '--name', t.session], { killAfterMs: 360_000, env: targetEnv(t) });
  if (res.code !== 0) throw new AcpxError(failureText(t.agent, res), 'failed');
}

/** Replace the named session with a fresh one, dropping its history. */
export async function newSession(t: AcpxTarget): Promise<void> {
  const res = await run([...globalArgs(t), t.agent, 'sessions', 'new', '--name', t.session], { killAfterMs: 360_000, env: targetEnv(t) });
  if (res.code !== 0) throw new AcpxError(failureText(t.agent, res), 'failed');
}

function failureText(agent: PaAgent, res: RunResult): string {
  const tail = stderrTail(res.stderr);
  return `acpx ${agent} exited with code ${res.code ?? 'signal'}${tail ? `:\n${tail}` : ''}`;
}

interface SessionUpdate {
  sessionUpdate?: string;
  content?: { type?: string; text?: string };
  // tool_call / tool_call_update
  toolCallId?: string;
  title?: string | null;
  kind?: string | null;
  status?: string | null;
  rawInput?: unknown;
}

interface JsonRpcLine {
  id?: number;
  method?: string;
  params?: { update?: SessionUpdate };
  result?: { stopReason?: string };
  error?: { message?: string; data?: unknown };
}

export interface PromptOutcome {
  stopReason: string | null;
}

/**
 * One ACP `tool_call` or `tool_call_update`, with what it said so far. Updates carry only the fields that changed,
 * so any of these can be null; the caller merges them by `id`.
 */
export interface AcpToolEvent {
  id: string;
  title: string | null;
  /** ACP tool kind: `execute` for a shell command, `read`, `edit`, `search`, `fetch`, `think`, `other`... */
  kind: string | null;
  /** `pending`, `in_progress`, `completed` or `failed`. */
  status: string | null;
  /** The shell command, for execute calls whose input carries one. */
  command: string | null;
  /** The raw tool input, when it is an object (MCP tool arguments). */
  input: Record<string, unknown> | null;
}

function toolEvent(u: SessionUpdate): AcpToolEvent | null {
  if (!u.toolCallId) return null;
  const input = u.rawInput && typeof u.rawInput === 'object' && !Array.isArray(u.rawInput) ? (u.rawInput as Record<string, unknown>) : null;
  // Claude Code's Bash gives a string; Codex gives argv (often `["bash", "-lc", "<script>"]`).
  const raw = input?.command ?? input?.cmd;
  let command: string | null = null;
  if (typeof raw === 'string') command = raw;
  else if (Array.isArray(raw) && raw.every((x) => typeof x === 'string')) {
    const argv = raw as string[];
    command = argv.length === 3 && /(^|\/)(ba|z)?sh$/.test(argv[0]!) && argv[1]!.startsWith('-') ? argv[2]! : argv.join(' ');
  }
  return { id: u.toolCallId, title: u.title ?? null, kind: u.kind ?? null, status: u.status ?? null, command: command?.trim() || null, input };
}

/**
 * Send one prompt to the named session, calling `onText` with each streamed chunk of the reply.
 * The prompt goes over stdin (`-f -`) so its text never has to survive argv quoting.
 */
export function runPrompt(
  t: AcpxTarget,
  text: string,
  onText: (chunk: string) => void,
  onTool: (ev: AcpToolEvent) => void,
): Promise<PromptOutcome> {
  return drive(t, ['prompt', '-s', t.session, '-f', '-'], text, onText, onTool);
}

/** One-shot prompt with no saved session (`acpx <agent> exec`); resolves with the whole reply. */
export async function execPrompt(t: Omit<AcpxTarget, 'session'>, text: string): Promise<string> {
  let reply = '';
  await drive(t, ['exec', '-f', '-'], text, (chunk) => (reply += chunk), () => {});
  return reply;
}

async function drive(
  t: Omit<AcpxTarget, 'session'>,
  command: string[],
  text: string,
  onText: (chunk: string) => void,
  onTool: (ev: AcpToolEvent) => void,
): Promise<PromptOutcome> {
  let stopReason: string | null = null;
  let rpcError: string | null = null;
  const res = await run([...globalArgs(t), t.agent, ...command], {
    stdin: text,
    env: targetEnv(t),
    killAfterMs: (t.timeoutSeconds + 30) * 1000,
    onLine(line) {
      let msg: JsonRpcLine;
      try {
        msg = JSON.parse(line) as JsonRpcLine;
      } catch {
        return; // not JSON: a stray log line
      }
      const update = msg.params?.update;
      // Unknown session updates (usage_update, available_commands_update, ...) and `_`-prefixed notifications fall through.
      if (msg.method === 'session/update' && update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
        if (update.content.text) onText(update.content.text);
      } else if (msg.method === 'session/update' && (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update')) {
        const ev = toolEvent(update);
        if (ev) onTool(ev);
      } else if (msg.result?.stopReason) {
        stopReason = msg.result.stopReason;
      } else if (msg.error) {
        rpcError = msg.error.message ?? JSON.stringify(msg.error);
      }
    },
  });
  if (stopReason) return { stopReason };
  if (rpcError) throw new AcpxError(`${t.agent} returned an error: ${rpcError}`, 'failed');
  if (res.code !== 0) throw new AcpxError(failureText(t.agent, res), 'failed');
  return { stopReason: null };
}

/** Cooperatively cancel the in-flight prompt, if any. */
export async function cancelPrompt(t: AcpxTarget): Promise<void> {
  await run([...globalArgs(t), t.agent, 'cancel', '-s', t.session], { killAfterMs: 30_000, env: targetEnv(t) });
}
