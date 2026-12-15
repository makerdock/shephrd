#!/usr/bin/env node
/**
 * Activity hook (UserPromptSubmit, PostToolUse, Notification, Stop, SubagentStop): tells Shephrd what this Claude Code
 * session is doing as it happens, so the Workspace agent and the app are live instead of waiting for herdr's poll or a
 * turn to end. POSTs a trimmed summary to /api/hooks/claude (server/src/workspace-agent/activity.ts).
 *
 * Never in the way: no output, exit 0 always, a 1.5 s cap on the call, and silent outside herdr or with Shephrd down.
 *
 * It is also registered for PreToolUse (every tool), PostToolUseFailure and SessionStart: the server's telemetry store pairs
 * a tool's start and finish from them (server/src/telemetry/). In a cloud Session's box it also gets PreCompact, so the Mac
 * sees the box live the way herdr shows a local pane: every event is one outbox line (`appendOutbox`), no waiting.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendOutbox } from '../mcp/cloud-call.mjs';

const pane = process.env.HERDR_PANE_ID;
const port = Number(process.env.SHEPHRD_PORT ?? 4848);
/** In a cloud Session's box (`SHEPHRD_CLOUD=1`) there is no herdr pane and no Shephrd: the hook goes to the outbox. */
const cloud = process.env.SHEPHRD_CLOUD === '1';
if (!pane && !cloud) process.exit(0);
/** The events a local pane posts; a box sends every event hooks.json routes here. */
const LOCAL_EVENTS = new Set(['UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure', 'PreToolUse', 'SessionStart', 'Notification', 'Stop', 'SubagentStop']);

/** How much of the agent's last reply a Stop hook keeps (the snippets are 400). */
const LAST_MESSAGE_CHARS = 2000;
const cut = (v, n) => (typeof v === 'string' ? (v.length > n ? v.slice(0, n) : v) : undefined);
const tailOf = (v, n) => (typeof v === 'string' ? (v.length > n ? v.slice(-n) : v) : undefined);

/** One line saying what a tool call was about: the command, the file, the pattern, the subagent's job. */
function inputSummary(tool, input) {
  if (!input || typeof input !== 'object') return undefined;
  const first = input.command ?? input.file_path ?? input.notebook_path ?? input.pattern ?? input.url ?? input.query ?? input.description ?? input.prompt;
  if (typeof first === 'string') return cut(first.replace(/\s+/g, ' '), 400);
  return cut(JSON.stringify(input), 200);
}

/**
 * Telemetry is off: `SHEPHRD_TELEMETRY=0` (a box gets it at start) or `enabled: false` in this machine's telemetry.json.
 * Then the hook never carries the full prompt, args or result, so nothing is written to a box's outbox either.
 */
function telemetryOff() {
  if (process.env.SHEPHRD_TELEMETRY === '0') return true;
  try {
    const dir = process.env.SHEPHRD_DATA_DIR || path.join(os.homedir(), '.shephrd');
    return JSON.parse(fs.readFileSync(path.join(dir, 'telemetry.json'), 'utf8')).enabled === false;
  } catch {
    return false;
  }
}

const bytes = (s) => Buffer.byteLength(s);

/** The start of a text, at most `n` characters, ended at whitespace: half a token would no longer look like one to the redactor. */
function headOf(s, n) {
  if (s.length <= n) return s;
  let end = n;
  while (end > 0 && !/\s/.test(s[end - 1])) end--;
  const head = s.slice(0, end);
  return `${head}…[${s.length - head.length} chars cut]`;
}

/** Every string in a JSON value, cut to `n` characters. */
function cutStrings(v, n) {
  if (typeof v === 'string') return headOf(v, n);
  if (Array.isArray(v)) return v.map((x) => cutStrings(x, n));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cutStrings(x, n)]));
  return v;
}

/**
 * Telemetry (server/src/telemetry/): the whole call as JSON text of at most `max` bytes. The strings inside are cut, never
 * the JSON: cut JSON doesn't parse, and the server can't redact a quoted password in it.
 */
function whole(v, max) {
  if (v === undefined || v === null) return undefined;
  let text = JSON.stringify(v);
  for (let n = max; bytes(text) > max && n >= 64; n = Math.floor(n / 2)) text = JSON.stringify(cutStrings(v, n));
  return bytes(text) > max ? JSON.stringify(`[not recorded: ${JSON.stringify(v).length} characters]`) : text;
}

/** The most bytes a hook body may take: the server drops an outbox line over 64 KB whole (cloud/outbox.ts). */
const MAX_BODY_BYTES = 48 * 1024;

function outputTail(res) {
  if (!res) return undefined;
  if (typeof res === 'string') return tailOf(res, 2000);
  const text = [res.stdout, res.stderr].filter((x) => typeof x === 'string').join('\n');
  return text ? tailOf(text, 2000) : undefined;
}

try {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  const h = JSON.parse(raw || '{}');
  const record = !telemetryOff();
  const body = {
    event: h.hook_event_name,
    tool: h.tool_name,
    input: inputSummary(h.tool_name, h.tool_input),
    output: h.tool_name === 'Bash' ? outputTail(h.tool_response) : undefined,
    prompt: cut(h.prompt, 400),
    message: cut(h.message, 400),
    // What the telemetry store records (the server redacts, caps and pairs it): ids to pair a tool's start and finish.
    ...(record
      ? {
          ts: Date.now(),
          sessionId: cut(h.session_id, 200),
          cwd: cut(h.cwd, 500),
          toolUseId: cut(h.tool_use_id, 100),
          toolInput: whole(h.tool_input, 9000),
          toolResponse: h.hook_event_name === 'PostToolUse' || h.hook_event_name === 'PostToolUseFailure' ? whole(h.tool_response ?? h.error, 18000) : undefined,
          isError: h.hook_event_name === 'PostToolUseFailure' || h.tool_response?.is_error === true ? true : undefined,
          promptFull: h.hook_event_name === 'UserPromptSubmit' && typeof h.prompt === 'string' ? headOf(h.prompt, 8000) : undefined,
        }
      : {}),
    // The box-side path of this session's own transcript: the Mac reads it over exec when the mirror is down
    // (server/src/cloud/transcript.ts). It is a path inside the box, never a Mac one.
    transcript_path: cut(h.transcript_path, 512),
    // The end of the agent's last reply, longer than the 400-character snippets above.
    last_message: tailOf(h.last_assistant_message, LAST_MESSAGE_CHARS),
  };
  // Text that doubles in size once quoted: the live activity matters more than the record of it.
  if (bytes(JSON.stringify(body)) > MAX_BODY_BYTES) body.toolInput = body.toolResponse = body.promptFull = undefined;
  if (cloud) {
    // Read by the Mac's bridge over exec (server/src/cloud/bridge.ts); one line per event, never more than a few KB.
    appendOutbox('hook', body);
    process.exit(0);
  }
  if (!LOCAL_EVENTS.has(body.event)) process.exit(0);
  await fetch(`http://127.0.0.1:${port}/api/hooks/claude`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Shephrd': '1', 'X-Shephrd-Pane': pane },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(1500),
  });
} catch {
  // Shephrd isn't running, or the input wasn't JSON: say nothing.
}
process.exit(0);
