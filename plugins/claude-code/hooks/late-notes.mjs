#!/usr/bin/env node
/**
 * Late-notes hook (UserPromptSubmit, Stop), cloud Sessions only: hands the model the replies that reached the box
 * after a shephrd tool call had already returned `pending` (the Mac was asleep, the box paused), so a mid-turn agent
 * gets them without anything being typed into its terminal. `takeLateNotes` (mcp/cloud-call.mjs) delivers each note
 * once and deletes it, framed as data from Shephrd and length-capped.
 *
 * - UserPromptSubmit → `hookSpecificOutput.additionalContext`.
 * - Stop → `{decision: "block", reason}` only when there is a note, and never while `stop_hook_active` (Claude Code is
 *   already continuing because of a Stop hook), so it can't loop: the notes wait for the next prompt or stop.
 *
 * Silent (no output, exit 0) outside a box, with nothing to deliver, or on any error.
 */
import { pathToFileURL } from 'node:url';
import { takeLateNotes } from '../mcp/cloud-call.mjs';

/** The hook output for this hook input, or null to print nothing. `opts` is for tests. */
export function lateNotesOutput(h, { home, now } = {}) {
  const event = h?.hook_event_name;
  if (event !== 'UserPromptSubmit' && event !== 'Stop') return null;
  // Taken only when it can be delivered: a Stop already being continued keeps its notes for later.
  if (event === 'Stop' && h.stop_hook_active === true) return null;
  const { text } = takeLateNotes({ home, now });
  if (!text) return null;
  if (event === 'UserPromptSubmit') return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } };
  return { decision: 'block', reason: `Shephrd answered while you were working. Read this, then carry on or finish.\n\n${text}` };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.env.SHEPHRD_CLOUD === '1') {
      let raw = '';
      for await (const chunk of process.stdin) raw += chunk;
      const out = lateNotesOutput(JSON.parse(raw || '{}'));
      if (out) process.stdout.write(JSON.stringify(out));
    }
  } catch {
    // Unreadable input or inbox: say nothing.
  }
  process.exit(0);
}
