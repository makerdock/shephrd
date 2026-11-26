#!/usr/bin/env node
/**
 * Prompt hook (PreToolUse on AskUserQuestion, and PermissionRequest): puts the question or permission request Claude
 * Code is about to show on the user's Shephrd app (a Needs-you card and a block in the Session's chat), waits for the
 * answer, and hands it back to Claude Code as this hook's decision. No keys are ever typed into the terminal.
 *
 * - AskUserQuestion → `permissionDecision: "allow"` with `updatedInput: {questions, answers}`, the documented way to
 *   answer a tool that needs user interaction (https://code.claude.com/docs/en/hooks, "Tools that require user
 *   interaction"). Cancel → `deny`, with a reason Claude reads.
 * - PermissionRequest → `decision: {behavior: "allow"}` (plus `updatedPermissions`, from Claude Code's own
 *   `permission_suggestions`, for "Yes, and don't ask again") or `{behavior: "deny", message, interrupt}`.
 *
 * Falls back to the normal terminal prompt by printing nothing: outside herdr, with Shephrd down, or when nobody
 * answers within SHEPHRD_PROMPT_WAIT_S (default 300 s, at most 540; the hook's own `timeout` in hooks.json is 600).
 * Server side: server/src/prompts/pending.ts.
 *
 * In a cloud Session's box (`SHEPHRD_CLOUD=1`, no herdr pane, no Shephrd to call) the same open / poll / close go
 * through the return channel (`cloudCall`, mcp/cloud-call.mjs) as the calls `hook_prompt`, `hook_prompt_poll` and
 * `hook_prompt_close` (server/src/cloud/calls.ts), and the answer becomes the identical hook output. The waits fit
 * inside the 600 s hook timeout: open ≤ 10 s, the wait ≤ 540 s, the last poll ≤ 40 s.
 */

import { pathToFileURL } from 'node:url';
import { cloudCall } from '../mcp/cloud-call.mjs';

const pane = process.env.HERDR_PANE_ID;
const port = Number(process.env.SHEPHRD_PORT ?? 4848);
const waitSeconds = Math.max(5, Math.min(Number(process.env.SHEPHRD_PROMPT_WAIT_S ?? 300) || 300, 540));
const base = `http://127.0.0.1:${port}/api`;
const headers = { 'Content-Type': 'application/json', 'X-Shephrd': '1', 'X-Shephrd-Pane': pane ?? '' };

/** Same filter as `safeSuggestions` in server/src/prompts/pending.ts: never widen permissions past allow rules. */
export function safeSuggestions(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter((s) => {
    if (!s || typeof s !== 'object') return false;
    if (s.type === 'addRules') return s.behavior === 'allow' && Array.isArray(s.rules) && s.rules.length > 0;
    if (s.type === 'addDirectories') return Array.isArray(s.directories) && s.directories.length > 0;
    if (s.type === 'setMode') return s.mode === 'acceptEdits';
    return false;
  });
}

/** The server's resolution (option indices, typed text) as this hook's JSON output, built from the hook's own input. */
export function hookOutput(h, r) {
  if (h.hook_event_name === 'PreToolUse') {
    if (r.dismiss) {
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'The user dismissed these questions in Shephrd without answering. Carry on without them, or ask in plain text if you are blocked.' } };
    }
    const questions = h.tool_input.questions;
    const answers = {};
    questions.forEach((q, i) => {
      const p = r.picks[i];
      answers[q.question] = typeof p.text === 'string' ? p.text : p.options.map((j) => q.options[j].label).join(', ');
    });
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'Answered by the user in Shephrd', updatedInput: { ...h.tool_input, answers } } };
  }
  if (r.behavior === 'allow') {
    const decision = { behavior: 'allow' };
    if (r.always) {
      const updates = safeSuggestions(h.permission_suggestions);
      if (updates.length) decision.updatedPermissions = updates;
    }
    return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } };
  }
  return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: r.message, interrupt: r.interrupt === true } } };
}

async function post(path, body, ms) {
  const res = await fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body ?? {}), signal: AbortSignal.timeout(ms) });
  if (!res.ok) throw new Error(`${res.status}`);
  return res.json();
}

/** Cloud timings (ms): opening the card, and one long-poll (the server holds it 20 s, plus the bridge's reads). */
export const CLOUD_OPEN_MS = 10_000;
export const CLOUD_POLL_MS = 40_000;

/**
 * The box's version of `main`: the hook output for `h` once the user answers in Shephrd, or null to fall back to the
 * terminal prompt (no card, nobody answered in time, the Mac unreachable). `opts` is for tests.
 */
export async function cloudPrompt(h, { home, wait = waitSeconds, openMs = CLOUD_OPEN_MS, pollMs = CLOUD_POLL_MS, inboxPollMs } = {}) {
  const call = (tool, args, timeoutMs) => cloudCall(tool, args, { home, timeoutMs, pollMs: inboxPollMs, late: false });
  const open = await call('hook_prompt', { inputJson: JSON.stringify(h), waitSeconds: wait }, openMs);
  const id = open.ok && typeof open.result?.id === 'string' ? open.result.id : null;
  if (!id) return null;
  const deadline = Date.now() + wait * 1000;
  let closed = false;
  // Fire and forget: the line is written before the call's first await, so it survives the process exiting next.
  const close = () => {
    if (closed) return;
    closed = true;
    void call('hook_prompt_close', { id }, 0);
  };
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => (close(), process.exit(0)));
  try {
    while (Date.now() < deadline) {
      const out = await call('hook_prompt_poll', { id }, pollMs);
      // No reply in time (the Mac is asleep or busy): ask again until the deadline.
      if (out.pending) continue;
      if (!out.ok || out.result?.gone) return null;
      if (out.result?.resolution) {
        closed = true;
        return hookOutput(h, out.result.resolution);
      }
    }
    return null;
  } finally {
    close();
  }
}

/** Whether this hook input is one the prompt hook answers. */
const handles = (h) => !((h.hook_event_name === 'PreToolUse' && h.tool_name !== 'AskUserQuestion') || (h.hook_event_name === 'PermissionRequest' && h.tool_name === 'AskUserQuestion'));

async function main() {
  const cloud = process.env.SHEPHRD_CLOUD === '1';
  if (!pane && !cloud) return;
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  const h = JSON.parse(raw || '{}');
  if (!handles(h)) return;
  if (cloud) {
    const out = await cloudPrompt(h);
    if (out) process.stdout.write(JSON.stringify(out));
    return;
  }

  const { id, pollMs } = await post('/hooks/claude/prompt', { input: h, waitSeconds }, 3000);
  if (!id) return;
  const deadline = Date.now() + waitSeconds * 1000;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await post(`/hooks/claude/prompt/${id}/close`, {}, 1500).catch(() => {});
  };
  // Esc in the terminal, or Claude Code's hook timeout, kills this process: take the card with it.
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => void close().finally(() => process.exit(0)));
  try {
    while (Date.now() < deadline) {
      const out = await post(`/hooks/claude/prompt/${id}/poll`, {}, (pollMs ?? 20_000) + 10_000);
      if (out.gone) return;
      if (out.resolution) {
        closed = true;
        process.stdout.write(JSON.stringify(hookOutput(h, out.resolution)));
        return;
      }
    }
  } finally {
    await close();
  }
}

// Only when run as the hook, not when a test imports hookOutput.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch {
    // Shephrd isn't running, or the input wasn't JSON: say nothing, and the terminal prompt shows.
  }
  process.exit(0);
}
