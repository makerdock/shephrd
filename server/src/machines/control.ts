import type { MachineActionRefusal } from '@shephrd/shared';
import { APP_META, ownershipOf } from '../cloud/lifecycle.ts';
import { describeUnpushed, parseUnpushed, unpushedScript } from '../cloud/prework.ts';
import type { Box, BoxProvider } from '../cloud/provider.ts';
import { redact } from '../redact.ts';

/**
 * Box control from the Machines page: stop, resume and delete a cloud box (`POST /api/machines/boxes/:id/stop|resume`,
 * `DELETE /api/machines/boxes/:id`; full scope only, never on the phone's allowlist).
 *
 * - Only boxes Shephrd made (the `shephrd=1` label) can be acted on: the id is looked up in the provider's own labelled
 *   list, so any other id is "not a Shephrd box" (404), never passed on to the provider.
 * - Stop (of a running box) and delete read the checkout over exec, the same check closing a Session makes, and refuse
 *   with 409 while it has uncommitted or unpushed work, or can't be read. `force: true`, sent after the user confirms
 *   what would be lost, skips it. A paused or stopped box is not woken to be read for a stop (its disk is kept); a delete
 *   always reads it. Resume never loses anything.
 */

export interface BoxControlDeps {
  provider: Pick<BoxProvider, 'list' | 'exec' | 'stop' | 'resume' | 'remove'>;
  /** `owner/name` of the repo the box cloned (its Session's Workspace origin), or null when it can't be worked out. */
  repoOf: (box: Box) => Promise<string | null>;
  /** The box is gone: stop mirroring it. */
  removed?: (boxId: string) => void;
  /** This instance's id: another instance's box is never acted on (an untagged one, made before labels, can be removed by hand). */
  instanceId?: string;
}

export type BoxControlResult = { status: 200; body: { ok: true } } | { status: 404 | 409 | 502; body: MachineActionRefusal };

const refuse = (status: 404 | 409 | 502, reason: MachineActionRefusal['reason'], error: string, lost?: string[]): BoxControlResult => ({ status, body: { error, reason, ...(lost ? { lost } : {}) } });

const why = (e: unknown) => redact((e as Error)?.message ?? String(e)).split('\n')[0]!.slice(0, 200);

async function find(deps: BoxControlDeps, id: string): Promise<Box | null> {
  const boxes = await deps.provider.list({ [APP_META]: '1' });
  return boxes.find((b) => b.id === id && b.state !== 'gone') ?? null;
}

/** Null when nothing would be lost; else the refusal. */
async function lossCheck(deps: BoxControlDeps, box: Box, verb: string): Promise<BoxControlResult | null> {
  const repo = await deps.repoOf(box).catch(() => null);
  if (!repo) return refuse(409, 'unreadable', `Can't tell whether "${box.name}" has unpushed work (its repo couldn't be worked out), so it was not ${verb}. Confirm to go ahead anyway.`);
  const out = await deps.provider.exec(box.id, unpushedScript(repo), { timeoutMs: 60_000 }).catch(() => null);
  const facts = parseUnpushed(out?.code === 0 ? out.stdout : '');
  const lost = describeUnpushed(facts);
  if (!lost.length) return null;
  return refuse(409, facts.readable ? 'unpushed' : 'unreadable', facts.readable ? `"${box.name}" has ${lost.join(', ')}, so it was not ${verb}.` : `"${box.name}" couldn't be read to check for unpushed work, so it was not ${verb}.`, lost);
}

export async function controlBox(deps: BoxControlDeps, id: string, action: 'stop' | 'resume' | 'delete', force: boolean): Promise<BoxControlResult> {
  let box: Box | null;
  try {
    box = await find(deps, id);
  } catch (err) {
    return refuse(502, 'failed', `Couldn't list the boxes: ${why(err)}`);
  }
  if (!box) return refuse(404, 'not-shephrd', 'That is not a box Shephrd made.');
  if (deps.instanceId && ownershipOf(box, deps.instanceId) === 'foreign') return refuse(404, 'not-shephrd', "That box belongs to another Shephrd instance, so this one won't touch it.");
  try {
    if (action === 'resume') {
      if (box.state === 'running') return { status: 200, body: { ok: true } };
      await deps.provider.resume(box.id);
    } else {
      if (!force && (action === 'delete' || box.state === 'running')) {
        const refused = await lossCheck(deps, box, action === 'delete' ? 'deleted' : 'stopped');
        if (refused) return refused;
      }
      if (action === 'delete') {
        await deps.provider.remove(box.id);
        deps.removed?.(box.id);
      } else if (box.state !== 'stopped') await deps.provider.stop(box.id);
    }
  } catch (err) {
    return refuse(502, 'failed', `The provider couldn't ${action} the box: ${why(err)}`);
  }
  return { status: 200, body: { ok: true } };
}
