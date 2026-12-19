import type { ExecutionInfo, NomacInfo, Orchestrator } from '@shephrd/shared';

/**
 * Where a Session/Project and its Workers run, for the indicator in the Session tab (`Orchestrator.execution`). Pure:
 * it reads what the model already knows (the Session's box, each Worker's `runner` / `box` / `note` from its pane
 * stamps); `fleet.ts` adds NoMac's state after the snapshot is built.
 */
export function executionOf(o: Pick<Orchestrator, 'session' | 'spawned' | 'placement'>, nomac: NomacInfo | null): ExecutionInfo {
  const tasks = (o.spawned ?? []).filter((w) => w.role === 'task');
  const why = o.session ?? o.placement;
  const boxes = tasks.flatMap((w) => (w.runner === 'cloud' && w.box ? [w.box] : []));
  return {
    runner: o.session?.cloud ? 'cloud' : 'local',
    box: o.session?.cloud?.box ?? null,
    workers: { cloud: boxes.length, local: tasks.length - boxes.length, boxes },
    localReason: tasks.find((w) => w.runner !== 'cloud' && w.note)?.note ?? null,
    ...(why?.runnerReason ? { reason: why.runnerReason } : {}),
    ...(why?.runnerCode ? { code: why.runnerCode } : {}),
    ...(why?.runnerBy ? { chosenBy: why.runnerBy } : {}),
    nomac,
  };
}

/** The indicator's text ("☁︎ Instabox ×2 · Mac"), also its accessibility summary; the apps draw the same words. */
export function executionLabel(e: ExecutionInfo): string {
  const parts = [e.runner === 'cloud' ? '☁︎ Instabox' : 'Local'];
  if (e.workers.cloud) parts.push(`Workers ☁︎ ×${e.workers.cloud}`);
  if (e.workers.local) parts.push(`Workers local ×${e.workers.local}`);
  if (e.nomac?.active) parts.push('NoMac');
  return parts.join(' · ');
}
