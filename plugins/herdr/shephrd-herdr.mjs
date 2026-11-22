#!/usr/bin/env node
/**
 * herdr plugin entrypoint for Shephrd. herdr runs it per event and per action with the event and UI context in
 * `HERDR_PLUGIN_EVENT_JSON` / `HERDR_PLUGIN_CONTEXT_JSON`.
 *
 * - `event`: tell the Shephrd server something changed, so the app updates now instead of on its 5 s poll. herdr's
 *   socket only streams `pane.agent_status_changed` per pane; as a plugin hook it is global, which is why this exists.
 * - `open`: open Shephrd at the focused tab (`shephrd://orchestrator/<tab>`).
 * - `make-workspace-agent`: stamp the focused pane `shephrd_level=workspace`.
 * - `start-workspace-agent`: ask Shephrd to start a Workspace agent tab in the focused workspace.
 * - `workspace-created` (hook): a new workspace was added; Shephrd starts its Workspace agent unless it is a linked
 *   worktree, has one already, or auto-start is off. `SHEPHRD_WORKSPACE_AGENT_KIND` picks the harness (default claude).
 *
 * Never throws at herdr: a Shephrd that isn't running is not herdr's problem. Exit code 0 unless an action failed.
 */
import { execFileSync } from 'node:child_process';

const PORT = Number(process.env.SHEPHRD_PORT ?? 4848);
const BASE = `http://127.0.0.1:${PORT}/api`;
const parse = (s) => {
  try {
    return JSON.parse(s ?? '');
  } catch {
    return null;
  }
};
const ctx = parse(process.env.HERDR_PLUGIN_CONTEXT_JSON) ?? {};
const event = parse(process.env.HERDR_PLUGIN_EVENT_JSON);

async function post(path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Shephrd': '1' },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(90_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json;
}

const cmd = process.argv[2];
try {
  if (cmd === 'event') {
    await post('/hooks/herdr', { event: process.env.HERDR_PLUGIN_EVENT ?? null, data: event?.data ?? null }).catch(() => {});
  } else if (cmd === 'workspace-created') {
    // herdr's payload: {event: "workspace_created", data: {workspace: {workspace_id, …}}}; older shapes put the id on data.
    const id = event?.data?.workspace?.workspace_id ?? event?.data?.workspace_id ?? ctx.workspace_id;
    if (!id) throw new Error('workspace.created without a workspace id');
    const out = await post('/hooks/workspace-created', { workspaceId: id, kind: process.env.SHEPHRD_WORKSPACE_AGENT_KIND ?? 'claude' });
    console.log(out.started ? `Workspace agent started in ${out.tabId}` : `No Workspace agent for ${id}: ${out.reason}`);
  } else if (cmd === 'open') {
    // Deep link straight to the focused tab (shephrd://orchestrator/<tab id>); the app alone when nothing is focused.
    execFileSync('open', ctx.tab_id ? [`shephrd://orchestrator/${encodeURIComponent(ctx.tab_id)}`] : ['-a', 'Shephrd']);
  } else if (cmd === 'make-workspace-agent') {
    const pane = ctx.focused_pane_id;
    if (!pane) throw new Error('no focused pane');
    execFileSync('herdr', ['pane', 'report-metadata', pane, '--source', 'shephrd', '--token', 'shephrd_level=workspace']);
    execFileSync('herdr', ['tab', 'rename', ctx.tab_id, 'Workspace agent']);
    await post('/hooks/herdr', { event: 'shephrd.level' }).catch(() => {});
    console.log(`${pane} is now the Workspace agent of ${ctx.workspace_label}`);
  } else if (cmd === 'start-workspace-agent') {
    if (!ctx.workspace_id) throw new Error('no focused workspace');
    const out = await post(`/workspaces/${encodeURIComponent(ctx.workspace_id)}/workspace-agent`, { kind: 'claude' });
    console.log(`Workspace agent started in ${out.tabId}`);
  } else {
    throw new Error(`unknown command ${cmd}`);
  }
} catch (err) {
  console.error(`shephrd: ${err.message}`);
  process.exit(cmd === 'event' || cmd === 'workspace-created' ? 0 : 1);
}
