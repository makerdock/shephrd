#!/usr/bin/env node
/**
 * Activity hook (UserPromptSubmit, PostToolUse, Notification, Stop, SubagentStop): tells Shephrd what this Claude Code
 * session is doing as it happens, so the Workspace agent and the app are live instead of waiting for herdr's poll or a
 * turn to end. POSTs a trimmed summary to /api/hooks/claude (server/src/workspace-agent/activity.ts).
 *
 * Never in the way: no output, exit 0 always, a 1.5 s cap on the call, and silent outside herdr or with Shephrd down.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';

const pane = process.env.HERDR_PANE_ID;
const port = Number(process.env.SHEPHRD_PORT ?? 4848);
/** In a cloud Session's box (`SHEPHRD_CLOUD=1`) there is no herdr pane and no Shephrd: the hook goes to the outbox. */
const cloud = process.env.SHEPHRD_CLOUD === '1';
if (!pane && !cloud) process.exit(0);

const cut = (v, n) => (typeof v === 'string' ? (v.length > n ? v.slice(0, n) : v) : undefined);
const tailOf = (v, n) => (typeof v === 'string' ? (v.length > n ? v.slice(-n) : v) : undefined);

/** One line saying what a tool call was about: the command, the file, the pattern, the subagent's job. */
function inputSummary(tool, input) {
  if (!input || typeof input !== 'object') return undefined;
  const first = input.command ?? input.file_path ?? input.notebook_path ?? input.pattern ?? input.url ?? input.query ?? input.description ?? input.prompt;
  if (typeof first === 'string') return cut(first.replace(/\s+/g, ' '), 400);
  return cut(JSON.stringify(input), 200);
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
  };
  if (cloud) {
    // Read by the Mac's bridge over exec (server/src/cloud/bridge.ts); one line per event, never more than a few KB.
    mkdirSync(`${homedir()}/.shephrd`, { recursive: true });
    const entry = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`, ts: Date.now(), kind: 'hook', body };
    appendFileSync(`${homedir()}/.shephrd/outbox.jsonl`, `${JSON.stringify(entry)}\n`);
    process.exit(0);
  }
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
