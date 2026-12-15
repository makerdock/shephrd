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

/** Telemetry (server/src/telemetry/): the whole call as JSON text, cut so one hook line stays small. */
function whole(v, n) {
  if (v === undefined || v === null) return undefined;
  const text = typeof v === 'string' ? v : JSON.stringify(v);
  return text.length > n ? text.slice(0, n) : text;
}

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
  const body = {
    event: h.hook_event_name,
    tool: h.tool_name,
    input: inputSummary(h.tool_name, h.tool_input),
    output: h.tool_name === 'Bash' ? outputTail(h.tool_response) : undefined,
    prompt: cut(h.prompt, 400),
    message: cut(h.message, 400),
    // What the telemetry store records (the server redacts, caps and pairs it): ids to pair a tool's start and finish.
    ts: Date.now(),
    sessionId: cut(h.session_id, 200),
    cwd: cut(h.cwd, 500),
    toolUseId: cut(h.tool_use_id, 100),
    toolInput: whole(h.tool_input, 9000),
    toolResponse: h.hook_event_name === 'PostToolUse' || h.hook_event_name === 'PostToolUseFailure' ? whole(h.tool_response ?? h.error, 18000) : undefined,
    isError: h.hook_event_name === 'PostToolUseFailure' || h.tool_response?.is_error === true ? true : undefined,
    promptFull: h.hook_event_name === 'UserPromptSubmit' ? cut(h.prompt, 8192) : undefined,

    // The box-side path of this session's own transcript: the Mac reads it over exec when the mirror is down
    // (server/src/cloud/transcript.ts). It is a path inside the box, never a Mac one.
    transcript_path: cut(h.transcript_path, 512),
    // The end of the agent's last reply, longer than the 400-character snippets above.
    last_message: tailOf(h.last_assistant_message, LAST_MESSAGE_CHARS),
  };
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
