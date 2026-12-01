import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PaAgent, PaChat, PaMessage, PaOrigin, PaSettings, PaStatus, PaToolUse, ServerEvent, Workspace } from '@shephrd/shared';
import { config } from '../config.ts';
import type { Fleet } from '../fleet.ts';
import { AcpxError, cancelPrompt, detectAgents, ensureSession, runPrompt, which, type AcpToolEvent, type AcpxTarget } from './acpx.ts';
import { primaryPaHarness, readSettings, writeSettings } from './settings.ts';

/**
 * The PA: the user's own agent (Claude Code, Codex or Devin) driven through acpx in one persistent named
 * session. Its memory is that acpx session, which lives in a Shephrd-owned home
 * (`<dataDir>/pa/home`), never a repo, so it survives server restarts and is shared by every
 * Workspace. The chat as shown in the UI is kept separately in `<dataDir>/pa/chat.jsonl`.
 *
 * Which harness and model it runs on is the user's choice in `<dataDir>/pa/settings.json`
 * (Claude Code by default when both are installed). A repo's `.fleet` recipe never affects it.
 *
 * No tools yet: every permission request is denied.
 * (That was the first slice. Since #11 the PA has Shephrd's tools through the `shephrd` MCP server (`mcp.ts`,
 * `tools.ts`), and every tool call is approved. Its raw shell and the herdr CLI are the fallback: each command it
 * runs there is announced in the Group chat as it runs, tagged prompted or unprompted.)
 */

/**
 * The PA's Standing instructions (CONTEXT.md). Prompt text, not enforcement (docs/adr/0003): the Group chat log is
 * how the user checks them. Shown verbatim in the PA settings.
 */
export const STANDING_INSTRUCTIONS = [
  'Unprompted, send an Orchestrator only a Revive request or a progress nudge, and at most once per Orchestrator per hour.',
  'Never answer a blocked prompt (an approval menu or a question an agent is waiting on) unless the user told you to.',
].join('\n');

const SYSTEM_PROMPT = [
  'You are the PA (personal assistant) inside Shephrd, a Slack-style window onto the coding agents the user runs in herdr.',
  'Each herdr workspace is a Workspace; each tab in it is an Orchestrator (a chat channel). Its leftmost agent is the Lead agent, which receives its Messages; agents it launched are Spawned agents, only counted on it.',
  'Every message starts with a bracketed line saying which Workspace the user is looking at and whether this turn is prompted (the user asked you) or unprompted (Shephrd woke you). Focus on that Workspace unless they ask about everything.',
  'Use Shephrd\'s tools first (the `shephrd` MCP server): list_agents to find Orchestrators and panes, read_pane to see what an agent is doing, send_message to send an Orchestrator a Message, send_revive_request for a Revive request, post_update to post an Update in the Group chat. Answer questions about agents from what read_pane shows, not from guesses.',
  'Only when those tools cannot do the job, fall back to your shell and the herdr CLI (`herdr --help`). Every shell command you run is announced in the Workspace\'s Group chat as it runs, so run only what the task needs. Never edit code in a repo: the Orchestrators do the work.',
  `Standing instructions, which you keep on every turn:\n${STANDING_INSTRUCTIONS}`,
  'Asked to tell every Orchestrator (or several) something: send each one its own Message with send_message, then read_pane each of them to see whether it acknowledged. Reply with who confirmed, who has not answered yet, and any send that failed, by Orchestrator name.',
  'Keep replies short; they are shown in a chat.',
].join('\n\n');

const AGENT_LABEL: Record<PaAgent, string> = { claude: 'Claude Code', codex: 'Codex', devin: 'Devin' };

const MAX_KEPT = 500;
/** Idle seconds before acpx shuts the live harness down; the session itself persists regardless. */
const TTL_SECONDS = 600;
/** Longest one PA turn may run before acpx gives up on it. */
const TIMEOUT_SECONDS = 600;
/** The Shephrd tools' MCP server, run by the server's own Node. */
const MCP_ENTRY = path.join(import.meta.dirname, 'mcp.ts');
/** Shephrd's MCP server name; the harness prefixes its tools with it (`mcp__shephrd__read_pane`). */
const MCP_NAME = 'shephrd';
const MAX_TOOLS_SHOWN = 60;

export class Pa {
  private readonly emit: (ev: ServerEvent) => void;
  private readonly fleet: Fleet;
  private readonly dir = path.join(config.dataDir, 'pa');
  private readonly mcpConfig = path.join(this.dir, 'mcp.json');
  private readonly home = path.join(this.dir, 'home');
  private readonly logFile = path.join(this.dir, 'chat.jsonl');
  private readonly settingsFile = path.join(this.dir, 'settings.json');
  private settings: PaSettings;
  private installed: PaAgent[] = [];
  private messages: PaMessage[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private sessionReady = false;
  private agent: PaAgent | null = null;
  private problem: string | null = null;
  /** True while `ensureSession` runs: the first start can spend minutes fetching the adapter. */
  private starting = false;
  /** The origin of the turn in flight, or null between turns. */
  private turnOrigin: PaOrigin | null = null;

  constructor(emit: (ev: ServerEvent) => void, fleet: Fleet) {
    this.emit = emit;
    this.fleet = fleet;
    fs.mkdirSync(this.home, { recursive: true });
    this.writeMcpConfig();
    this.messages = this.readLog();
    this.settings = readSettings(this.settingsFile);
    this.detect();
    // Status check Verdicts wake the PA through `wake()` (#13).
    fleet.attachPa(this);
  }

  get status(): PaStatus {
    return {
      agent: this.agent,
      busy: this.pending > 0,
      problem: this.problem,
      installed: this.installed,
      model: this.settings.model,
      settings: this.settings,
      starting: this.starting,
      standingInstructions: STANDING_INSTRUCTIONS,
    };
  }

  /**
   * The in-flight turn's origin, for the tools' Group chat announcements. A tool call with no turn in flight
   * wasn't asked for by you, so it counts as unprompted.
   */
  origin(): PaOrigin {
    return this.turnOrigin ?? 'unprompted';
  }

  chat(): PaChat {
    return { status: this.status, messages: this.messages };
  }

  /**
   * Queue one user turn. Returns the stored user message at once; the reply streams over SSE as
   * `pa-message` / `pa-delta` events. Turns run one at a time, in order. `origin` is `prompted` for everything you
   * type; Verdict-woken turns (#13) pass `unprompted`. `via` is `group-chat` for what you type in `ws`'s Group chat
   * (#12): the turn and its reply are then shown there too, still in this one chat.
   */
  send(text: string, ws: Workspace | null, origin: PaOrigin = 'prompted', via?: PaMessage['via']): PaMessage {
    const user = this.add({ id: randomUUID(), role: 'user', text, ts: Date.now(), workspaceId: ws?.id ?? null, ...(via && { via }) });
    this.pending++;
    this.emitStatus();
    this.queue = this.queue
      .then(() => this.turn(text, ws, origin, via))
      .finally(() => {
        this.pending--;
        this.emitStatus();
      });
    return user;
  }

  async cancel(): Promise<void> {
    const target = this.target();
    if (!target || this.pending === 0) return;
    await cancelPrompt(target);
  }

  /**
   * Change the harness or model. Refused while a turn is running or queued, so a reply never
   * straddles two harnesses. When the acpx session changes, the PA's memory starts fresh: acpx
   * keeps sessions per agent and per cwd, and one harness's session can't be resumed by another.
   * The chat log is kept; a system message marks the switch.
   */
  setSettings(next: PaSettings): PaStatus {
    if (this.pending > 0) throw new PaBusyError();
    const before = this.target()?.session ?? null;
    writeSettings(this.settingsFile, next);
    this.settings = next;
    this.detect();
    this.emitStatus();
    const after = this.target();
    if (after && after.session !== before) {
      this.sessionReady = false;
      const model = after.model ? `model \`${after.model}\`` : 'its default model';
      this.add({
        id: randomUUID(),
        role: 'system',
        text: `The PA now runs on ${AGENT_LABEL[after.agent]} with ${model}. Recent conversation carries into the new session; the full chat stays visible.`,
        ts: Date.now(),
        workspaceId: null,
      });
    }
    return this.status;
  }

  /**
   * An unprompted turn Shephrd starts for a Status check Verdict (#13). `label` is what the PA chat shows in place of
   * a user turn, a system line naming the Orchestrator and its Verdict, and `prompt` is what the PA is sent. Resolves
   * with the finished reply, or null when the PA couldn't run it. Returns null at once, starting nothing, when the PA
   * can't run (acpx or its harness is missing), or when `ifIdle` is set and a turn is already running or queued.
   * `via: 'group-chat'` shows the label and the reply in `ws`'s Group chat too.
   */
  wake(label: string, prompt: string, ws: Workspace | null, ifIdle: boolean, via?: PaMessage['via']): Promise<PaMessage | null> | null {
    this.detect();
    if (this.problem || (ifIdle && this.pending > 0)) return null;
    this.add({ id: randomUUID(), role: 'system', text: label, ts: Date.now(), workspaceId: ws?.id ?? null, ...(via && { via }) });
    this.pending++;
    this.emitStatus();
    const reply = this.queue.then(() => this.turn(prompt, ws, 'unprompted', via));
    this.queue = reply.finally(() => {
      this.pending--;
      this.emitStatus();
    });
    return reply.catch(() => null);
  }

  // ---- internals ---------------------------------------------------------------

  /** Re-checked before every turn, so installing acpx or a harness doesn't need a restart. */
  private detect() {
    const before = JSON.stringify(this.status);
    this.installed = detectAgents();
    const chosen = this.settings.agent ?? primaryPaHarness();
    if (chosen !== this.agent) this.sessionReady = false;
    this.agent = chosen ? (this.installed.includes(chosen) ? chosen : null) : (this.installed[0] ?? null);
    if (!which('acpx')) {
      this.problem = "acpx isn't installed, or isn't on the shephrd server's PATH. Install it with `npm i -g acpx`.";
    } else if (chosen && !this.agent) {
      this.problem = `The PA settings choose ${AGENT_LABEL[chosen]}, but \`${chosen}\` isn't installed where the shephrd server can find it. Install it, or pick another harness in the PA settings.`;
    } else if (!this.agent) {
      this.problem = "None of the PA harnesses (`claude`, `codex`, `devin`) is installed where the shephrd server can find it, so there's no agent to run the PA on.";
    } else {
      this.problem = null;
    }
    if (JSON.stringify(this.status) !== before) this.emitStatus();
  }

  private target(): AcpxTarget | null {
    if (!this.agent) return null;
    const model = this.settings.model;
    return {
      agent: this.agent,
      cwd: this.home,
      // One session per harness: switching agent starts the PA's memory fresh. A model override
      // gets its own session too, since acpx can't reliably move a live session back to the
      // harness default; the default model keeps the original `shephrd-pa-<agent>` name.
      session: model ? `shephrd-pa-${this.agent}-${model.replace(/[^A-Za-z0-9._-]+/g, '-')}` : `shephrd-pa-${this.agent}`,
      model,
      systemPrompt: SYSTEM_PROMPT,
      ttlSeconds: TTL_SECONDS,
      timeoutSeconds: TIMEOUT_SECONDS,
      mcpConfig: this.mcpConfig,
    };
  }

  /**
   * The acpx `--mcp-config` file: Shephrd's tools, pointed at this server's port. Rewritten on every start, so a
   * port or checkout change reaches the PA. acpx fingerprints it, and a live acpx process started with a different
   * one refuses prompts until it idles out (`TTL_SECONDS`).
   */
  private writeMcpConfig() {
    const body = {
      mcpServers: [
        {
          name: MCP_NAME,
          command: process.execPath,
          args: ['--disable-warning=ExperimentalWarning', MCP_ENTRY],
          env: [{ name: 'SHEPHRD_PORT', value: String(config.port) }],
        },
      ],
    };
    fs.writeFileSync(this.mcpConfig, `${JSON.stringify(body, null, 2)}\n`);
  }

  /** Resolves with the finished reply, or null when the PA had no agent to run on. */
  private async turn(text: string, ws: Workspace | null, origin: PaOrigin, via?: PaMessage['via']): Promise<PaMessage | null> {
    this.detect();
    const target = this.target();
    if (this.problem || !target) {
      this.add({ id: randomUUID(), role: 'system', text: this.problem ?? 'The PA has no agent to run on.', ts: Date.now(), workspaceId: ws?.id ?? null, error: true, ...(via && { via }) });
      return null;
    }

    const reply: PaMessage = { id: randomUUID(), role: 'assistant', text: '', ts: Date.now(), workspaceId: ws?.id ?? null, streaming: true, origin, ...(via && { via }) };
    this.messages.push(reply);
    this.emit({ type: 'pa-message', message: { ...reply } });
    this.turnOrigin = origin;
    const tools = new ToolLog(reply, ws, origin, this.fleet, () => this.emit({ type: 'pa-message', message: { ...reply, tools: reply.tools?.map((t) => ({ ...t })) } }));

    try {
      const handoff = !this.sessionReady ? this.messages.filter((m) => m.id !== reply.id && !m.streaming).slice(-30).map((m) => `${m.role}: ${m.text}`).join('\n\n').slice(-24_000) : '';
      if (!this.sessionReady) {
        this.starting = true;
        this.emitStatus();
        try {
          await ensureSession(target);
        } finally {
          this.starting = false;
          this.emitStatus();
        }
        this.sessionReady = true;
      }
      const out = await runPrompt(
        target,
        withContext(`${handoff ? `Recent conversation from the preserved chat (historical context):\n${handoff}\n\nCurrent message:\n` : ''}${text}`, ws, origin, via),
        (chunk) => {
          // Text resuming after a tool call starts a new paragraph, not the end of the last sentence.
          if (tools.sinceText && reply.text) chunk = `\n\n${chunk.replace(/^\n+/, '')}`;
          tools.sinceText = false;
          reply.text += chunk;
          this.emit({ type: 'pa-delta', id: reply.id, text: chunk });
        },
        (ev) => tools.record(ev),
      );
      if (out.stopReason === 'cancelled') reply.text += reply.text ? '\n\n_(cancelled)_' : '_(cancelled)_';
      else if (!reply.text.trim()) reply.text = '_(no reply)_';
    } catch (err) {
      if (err instanceof AcpxError && err.code === 'missing') this.detect();
      this.sessionReady = false;
      reply.error = true;
      let why = (err as Error).message;
      if (/different MCP config/.test(why)) {
        why = `the PA's previous acpx process is still running without Shephrd's tools. It stops after ${TTL_SECONDS / 60} idle minutes; try again then.`;
      }
      reply.text = reply.text ? `${reply.text}\n\n---\nThe PA stopped: ${why}` : `The PA couldn't answer: ${why}`;
    }
    this.turnOrigin = null;
    tools.finish();
    delete reply.streaming;
    reply.endedAt = Date.now();
    this.finish(reply);
    return reply;
  }

  private add(message: PaMessage): PaMessage {
    this.messages.push(message);
    this.trim();
    this.append(message);
    this.emit({ type: 'pa-message', message });
    return message;
  }

  private finish(message: PaMessage) {
    this.trim();
    this.append(message);
    this.emit({ type: 'pa-message', message: { ...message } });
  }

  private trim() {
    if (this.messages.length > MAX_KEPT) this.messages = this.messages.slice(-MAX_KEPT);
  }

  private emitStatus() {
    this.emit({ type: 'pa-status', status: this.status });
  }

  private append(message: PaMessage) {
    try {
      fs.appendFileSync(this.logFile, `${JSON.stringify(message)}\n`);
    } catch (err) {
      console.warn('[shephrd] could not write the PA chat log:', (err as Error).message);
    }
  }

  private readLog(): PaMessage[] {
    let raw: string;
    try {
      raw = fs.readFileSync(this.logFile, 'utf8');
    } catch {
      return [];
    }
    const out: PaMessage[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as PaMessage);
      } catch {
        // skip a torn line
      }
    }
    return out.slice(-MAX_KEPT);
  }
}

export class PaBusyError extends Error {
  constructor() {
    super("The PA is answering. Wait for the reply, or stop it, before changing the PA's harness or model.");
  }
}

/** Prefix the user's text with the Workspace they're looking at and the turn's origin. */
function withContext(text: string, ws: Workspace | null, origin: PaOrigin, via?: PaMessage['via']): string {
  const names = ws?.orchestrators.map((o) => o.name).slice(0, 30).join(', ');
  const where = ws
    ? `[Shephrd: the user is in Workspace "${ws.name}" (herdr workspace ${ws.id}${ws.root ? `, ${ws.root}` : ''}). Orchestrators: ${names || 'none'}.`
    : '[Shephrd: the user is not in any particular Workspace.';
  const why = origin === 'prompted' ? 'This turn is prompted: the user wrote the message below.' : 'This turn is unprompted: Shephrd woke you, not the user.';
  const from =
    via === 'group-chat' && ws
      ? origin === 'prompted'
        ? ` They wrote it in ${ws.name}'s Group chat, where your reply is shown.`
        : ` Your reply is shown in ${ws.name}'s Group chat.`
      : '';
  return `${where} ${why}${from}]\n\n${text}`;
}

/** herdr pane or tab ids (`wH:p12`, `wH:t85`) name their workspace before the colon. */
const HERDR_ID = /\b(w[A-Za-z0-9]+):[pt][A-Za-z0-9]+\b/g;

/**
 * One reply's tool calls: kept on the message for the PA chat, and every fallback command (an `execute` call: the
 * raw shell or the herdr CLI) announced in the Group chat once, as soon as its command is known.
 */
class ToolLog {
  private readonly reply: PaMessage;
  private readonly ws: Workspace | null;
  private readonly origin: PaOrigin;
  private readonly fleet: Fleet;
  private readonly changed: () => void;
  private readonly announced = new Set<string>();
  /** A tool call came in since the last streamed text. */
  sinceText = false;

  constructor(reply: PaMessage, ws: Workspace | null, origin: PaOrigin, fleet: Fleet, changed: () => void) {
    this.reply = reply;
    this.ws = ws;
    this.origin = origin;
    this.fleet = fleet;
    this.changed = changed;
  }

  record(ev: AcpToolEvent) {
    this.sinceText = true;
    const tools = (this.reply.tools ??= []);
    let use = tools.find((t) => t.id === ev.id);
    if (!use) {
      if (tools.length >= MAX_TOOLS_SHOWN) return;
      use = { id: ev.id, name: 'tool', hint: '', fallback: false, status: 'running' };
      tools.push(use);
    }
    const before = JSON.stringify(use);
    const fleetTool = ev.title?.match(new RegExp(`${MCP_NAME}[_:/ ]+([a-z_]+)`));
    if (fleetTool) {
      use.name = fleetTool[1]!;
      use.hint = hintOf(ev.input) || use.hint;
    } else if (ev.kind === 'execute' || use.fallback) {
      use.fallback = true;
      use.name = 'shell';
      use.hint = ev.command ?? use.hint ?? '';
      if (!use.hint && ev.title && !/^(terminal|bash|shell)$/i.test(ev.title)) use.hint = ev.title.replace(/^`|`$/g, '');
    } else if (ev.title) {
      use.name = ev.title;
    }
    if (ev.status === 'completed') use.status = 'done';
    else if (ev.status === 'failed') use.status = 'failed';
    if (use.fallback && use.hint && !this.announced.has(use.id)) this.announce(use);
    if (JSON.stringify(use) !== before) this.changed();
  }

  /** A fallback command whose input never arrived still gets announced, by its title, when the reply ends. */
  finish() {
    for (const use of this.reply.tools ?? []) {
      if (use.status === 'running') use.status = 'done';
      if (use.fallback && !this.announced.has(use.id)) this.announce({ ...use, hint: use.hint || '(command not reported by the harness)' });
    }
  }

  private announce(use: PaToolUse) {
    this.announced.add(use.id);
    const state = this.fleet.state;
    // The Workspaces the command names, else the one you asked from, else every Workspace, so nothing goes unlogged.
    const named = new Set([...use.hint.matchAll(HERDR_ID)].map((m) => m[1]!));
    let targets = state.workspaces.filter((w) => named.has(w.id));
    if (targets.length === 0 && this.ws) targets = state.workspaces.filter((w) => w.id === this.ws!.id);
    if (targets.length === 0) targets = state.workspaces;
    for (const w of targets) {
      const o = w.orchestrators.find((x) => use.hint.includes(x.id) || x.agents.some((a) => use.hint.includes(a.paneId)));
      this.fleet.postPa(w.id, 'pa-command', 'ran a fallback command', use.hint, this.origin, o);
    }
  }
}

/** What an MCP tool call acted on, from its arguments. */
function hintOf(input: Record<string, unknown> | null): string {
  if (!input) return '';
  const pick = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : '');
  const who = pick('orchestrator') || pick('paneId') || pick('workspaceId');
  const text = pick('text');
  return [who, text && `“${text.length > 60 ? `${text.slice(0, 59)}…` : text}”`].filter(Boolean).join(' ');
}
