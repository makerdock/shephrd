import type { Workspace } from '@shephrd/shared';
import { workspaceRepos, planPrInScope } from './scope.ts';
import { loadGuard, localSlots } from '../system/live.ts';
import { stillRunning } from './phase.ts';
import { listClosed } from './archive.ts';
import { listRequests } from './ledger.ts';
import { listRoutines, describeCheck } from './routines.ts';
import { listReminders } from './reminders.ts';
import { formatAt } from './schedule.ts';
import { agentMemoryBlock } from '../memory/inject.ts';
import { learnFromMessage } from '../memory/learn.ts';
import { playbookTurnBlock } from '../playbook/compose.ts';
import { resolveSlash } from '../capabilities/skill-catalog.ts';
import { skillInvocationBlock, skillsContextBlock } from '../taught-skills/context.ts';
import { redact } from '../redact.ts';
import type { Activity } from './activity.ts';

/**
 * The `<shephrd-context>` block every Workspace agent turn carries, harness-neutral: the SDK driver injects it
 * through the UserPromptSubmit hook (agent.ts), the acpx driver prepends it to the outgoing prompt. `playbookSeen`
 * is the fingerprint of the playbook the agent's system prompt was built with: a playbook edit since then is
 * appended here and the caller keeps the new fingerprint. Learning (memory/learn.ts) is a side effect of building,
 * exactly as in the hook. `digest` gives the routine facts held for this turn (report-queue.ts): called once, last, so
 * nothing after it can fail and lose them.
 */
export async function buildAgentContext(opts: {
  ws: Workspace;
  activity: Activity | null;
  prompt: string | undefined;
  playbookSeen: string | null;
  /** An orchestrator with no skills of its own (eve): the Workspace's folder skills are listed and `/name` loads one. */
  fileSkills?: boolean;
  digest?: () => string;
}): Promise<{ text: string; playbookSeen: string | null }> {
  const { ws, activity, prompt, playbookSeen, fileSkills = false } = opts;
  let seen = playbookSeen;
  // Only this Workspace's Sessions, and only PRs in its own repo (scope.ts): a tab can mention any PR.
  const sessions = ws.orchestrators.filter((o) => o.level === 'project' && o.workspaceId === ws.id);
  const repos = await workspaceRepos(ws.root);
  // The Mac's load first (system/load-guard.ts): when it is overloaded, spawns queue and you should hold off.
  const lines = [`<shephrd-context now="${new Date().toISOString()}">`, loadGuard.contextLine(), localSlots.contextLine(), '', `## Sessions and Projects in ${ws.name} (${sessions.length})`];
  for (const o of sessions) {
    const plan = o.plan ? ` · plan ${o.plan.waves.flatMap((w) => w.todos).filter((t) => t.status === 'merged').length}/${o.plan.waves.flatMap((w) => w.todos).length}` : '';
    const kind = o.session ? `${o.session.kind ?? ''} session ${o.session.branch ?? '(primary checkout)'}${o.session.requestId ? ` · ${o.session.requestId}` : ''}`.trim() : 'tab';
    const running = stillRunning(o);
    const prs = (o.plan?.pullRequests ?? []).filter((p) => planPrInScope(p, repos));
    const prList = prs.length ? ` · PRs ${prs.map((p) => `#${p.number}`).join(', ')}` : '';
    lines.push(`- ${o.id} "${o.name}" — ${kind} · ${o.status}${o.needsYou ? ' · NEEDS YOU' : ''}${running ? ` · still running: ${running}` : ''}${plan}${prList} · workers ${o.spawned.length}`);
    for (const l of activity?.recent(o.id, 3) ?? []) {
      lines.push(`    · ${Math.max(0, Math.round((Date.now() - l.at) / 60_000))}m ago${l.who === 'worker' ? ' (worker)' : ''}: ${l.text}`);
    }
  }
  const closed = listClosed(ws.id, 8).slice(0, 8);
  if (closed.length) {
    lines.push('', `## Recently closed (reopen_session)`);
    for (const c of closed) lines.push(`- ${c.id} "${c.name}"${c.branch ? ` ${c.branch}` : ''} · closed ${Math.round((Date.now() - c.closedAt) / 60_000)}m ago${c.auto ? ' automatically' : ''}: ${c.reason}${c.worktreeKept ? ` · worktree kept (${c.kept.join(', ')})` : ''}`);
  }
  const open = listRequests(ws.id, 15).filter((r) => r.status !== 'done' && r.status !== 'cancelled');
  if (open.length) {
    lines.push('', `## Open requests (${open.length})`);
    for (const r of open) {
      const prs = r.prs.filter((p) => planPrInScope(p, repos));
      lines.push(`- ${r.id} [${r.status}] ${r.text.slice(0, 140)} → ${r.sessions.map((s) => s.orchestratorId).join(', ') || 'no session'}${prs.length ? ` · PRs ${prs.map((p) => p.number ?? p.url).join(', ')}` : ''}`);
    }
  }
  const routines = listRoutines(ws.id, true);
  if (routines.length) {
    lines.push('', `## Active routines (${routines.length})`);
    for (const r of routines) lines.push(`- ${r.id} "${r.title}" — ${describeCheck(r)} · every ${Math.round(r.everyMs / 60_000)}m · ${r.checks} checks${r.last ? ` · last: ${r.last.answer} (${r.last.why})` : ''}`);
  }
  const reminders = listReminders(ws.id, true).sort((a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity));
  if (reminders.length) {
    lines.push('', `## Reminders (${reminders.length})`);
    for (const r of reminders) {
      const next = !r.enabled ? 'paused' : r.nextAt ? `next ${formatAt(r.nextAt, r.timezone)} (${r.timezone})` : 'not scheduled';
      const target = r.orchestratorId ? ` · about ${ws.orchestrators.find((o) => o.id === r.orchestratorId)?.name ?? 'a closed Session'} [${r.orchestratorId}]` : '';
      lines.push(`- ${r.id} "${r.title}"${r.builtin ? ' (built-in)' : ''} — ${r.when} · ${next}${target}${r.lastResult ? ` · last: ${r.lastResult}` : ''}`);
    }
  }
  const skills = skillsContextBlock(ws.id, fileSkills ? { id: ws.id, root: ws.root } : undefined);
  if (skills) lines.push('', skills);
  // `/skill-name [args]`: load that skill now, so the model follows it without a skill_get round trip.
  const invoked = prompt ? resolveSlash({ id: ws.id, root: ws.root }, prompt, {}, fileSkills) : null;
  if (invoked) lines.push('', skillInvocationBlock(invoked.skill, invoked.args));
  // Long-term memory (memory/inject.ts): standing preferences plus what's relevant to this message, ~450 tokens at most.
  // Read before learning from the message, so it never recalls itself.
  const memory = prompt ? await agentMemoryBlock(prompt, ws.id).catch(() => '') : '';
  if (memory) lines.push('', memory);
  // Keep the preferences, decisions and project facts in what the user just wrote (memory/learn.ts; skips Shephrd's own [report]s).
  if (prompt) learnFromMessage(ws.id, prompt, `agent:${ws.id}`);
  // The system prompt is fixed for the life of the process: a playbook edit since then goes in this turn's context.
  const playbook = playbookTurnBlock(playbookSeen, ws.id);
  const digest = opts.digest?.();
  if (digest) lines.push('', digest);
  lines.push('</shephrd-context>');
  if (playbook) {
    lines.push('', playbook.text);
    seen = playbook.fingerprint;
  }
  return { text: redact(lines.join('\n')), playbookSeen: seen };
}
