/**
 * A cloud Session's box, from create to delete. No herdr here (that is `session.ts`), so the whole lifecycle runs
 * against `FakeProvider` in tests.
 *
 * A Worker's box (`spawn_worker` from a box) starts the same way, labelled with its parent pane: a sibling box, never one
 * inside another.
 *
 * start: caps (alive boxes, today's spend) → create from the snapshot with plain env + Secret names → prework over exec
 *        (branch, brief, Claude Code in tmux). The brief may still be on its way (a promise: enrichment): then the box is
 *        made and prepared meanwhile, and a second exec writes the brief and starts Claude Code. Any failure after create
 *        deletes the box: nothing half-made is billed.
 * close: unless discarding, read uncommitted / unpushed work over exec and refuse if there is any (or if the box can't
 *        be read). Then delete the box.
 */
import { shipUploads } from './box-uploads.ts';
import { readTelemetrySettings } from '../telemetry/settings.ts';
import { inFlightFor, inFlightNote } from '../handoff/store.ts';
import { randomUUID } from 'node:crypto';
import { type CapDecision, CapGate, type CloudCaps, checkCaps, readCaps } from './caps.ts';
import { type BoxPlan, readInstaboxPrefs } from './prefs.ts';
import { enabledCloudSkills } from '../skills/cloud-spec.ts';
import { type BoxSkillSpec, type PreworkInput, NET_DIAG_PREFIX, PLUGIN_SKILLS, builtinSkillSpecs, describeUnpushed, launchScript, parseStages, parseUnpushed, prepareScript, preworkScript, unpushedScript } from './prework.ts';
import { type Box, type BoxProvider, type ExecResult, BoxNameConflictError } from './provider.ts';
import { nomacForBox, type NomacVerdict } from './nomac.ts';
import { writeBoxEnv } from './envwrite.ts';
import { serverSecretsForBox } from '../secrets/server-store.ts';
import { markNomacWaiting, recordBoxTask } from './nomac-grant.ts';
import { spendWatch } from './spend.ts';
import { type CloudSecretNames, plainEnv, redact, secretNames } from './secrets.ts';
import { quoteEvidence } from './worker-runner.ts';
import { SpawnTimer, errorReason } from '../workspace-agent/spawn-timing.ts';

/** The label every Shephrd box carries, so caps and the reaper find them in the provider's own list. */
export const SESSION_META = 'shephrd_session';
export const REQUEST_META = 'shephrd_request';

/** The box name for a Session key: `shephrd-` + the key, at most 40 chars. A long key loses its front, so a unique suffix (the nonce) survives. */
export function boxName(key: string): string {
  const clean = key.toLowerCase().replace(/[^a-z0-9-]/g, '-');
  return `shephrd-${clean.slice(-(40 - 'shephrd-'.length))}`;
}
export const APP_META = 'shephrd';
/** A Worker's box (`spawn_worker`): `shephrd_role=worker` and the Project pane it works for. A Session's box has neither. */
export const ROLE_META = 'shephrd_role';
export const PARENT_PANE_META = 'shephrd_parent_pane';
/** Which Shephrd instance (data dir) made the box: every sweep and delete is limited to boxes carrying its own id. */
export const INSTANCE_META = 'shephrd_instance';

/**
 * Whose box this is: ours (our label, or no label but recorded in this instance's own data dir, e.g. made before the
 * label existed), another instance's (never ours, recorded or not), or untagged and unrecorded (left alone).
 */
export type BoxOwnership = 'ours' | 'foreign' | 'untagged';
export const ownershipOf = (b: Pick<Box, 'id' | 'meta'>, instanceId: string, recorded?: (boxId: string) => boolean): BoxOwnership =>
  b.meta[INSTANCE_META] === undefined ? (recorded?.(b.id) ? 'ours' : 'untagged') : b.meta[INSTANCE_META] === instanceId ? 'ours' : 'foreign';

export interface CloudSettings {
  snapshot: string | null;
  template: string | null;
  vcpus: number;
  memMib: number;
  autoSuspendMin: number;
  deleteAfterHours: number;
}

/** `plan`: what the account's plan allows, when it isn't Shephrd's usual small box (a free account has one fixed size). */
export function readSettings(env: NodeJS.ProcessEnv = process.env, plan: BoxPlan | null = null): CloudSettings {
  const int = (v: string | undefined, d: number) => (v && /^\d+$/.test(v) ? Number(v) : d);
  return {
    snapshot: env.SHEPHRD_CLOUD_SNAPSHOT || null,
    template: env.SHEPHRD_CLOUD_TEMPLATE || 'agent-browser',
    vcpus: int(env.SHEPHRD_CLOUD_VCPUS, plan?.vcpus ?? 2),
    memMib: int(env.SHEPHRD_CLOUD_MEM_MIB, plan?.memMib ?? 4096),
    autoSuspendMin: int(env.SHEPHRD_CLOUD_AUTO_SUSPEND_MIN, plan?.autoSuspendMin ?? 10),
    deleteAfterHours: int(env.SHEPHRD_CLOUD_DELETE_AFTER_H, 48),
  };
}

export class CloudError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(redact(message));
    this.status = status;
  }
}

export interface StartInput extends Omit<PreworkInput, 'brief'> {
  /** The first message, or a promise of it: only writing it and launching Claude Code wait for that. A rejection fails the start. */
  brief: string | Promise<string>;
  /** Collects this start's stage times for the caller's `[spawn]` line (`workspace-agent/spawn-timing.ts`). */
  timer?: SpawnTimer;
  /**
   * This Session's own key, unique per Session: the box name, its `shephrd_session` label and `SHEPHRD_SESSION`. NOT the
   * request id (several Sessions can share one request): `spawnCloud` makes `<request id>-<nonce>`, a Worker passes its id.
   */
  sessionId: string;
  /** The request this Session works for, kept as its own `shephrd_request` label. */
  requestId?: string;
  workspaceId: string;
  /**
   * Set for a Worker's box: the Project agent's mirror pane it works for. Labels the box (`ROLE_META`,
   * `PARENT_PANE_META`) and sets `SHEPHRD_PARENT_PANE` in its env. The box is a sibling, made by the core like every
   * other box under the same caps; a box never makes one itself.
   */
  parentPaneId?: string;
  /** The task is Swift/Xcode work: with no NoMac key for this box, the start is refused (409) instead of leaving a blocked Session. */
  needsMac?: boolean;
  /** The words that made it Swift/Xcode work (`worker-runner.ts` `AppleVerdict.evidence`), quoted in that refusal. */
  macEvidence?: string | null;
  /** The Session's own words (its request, never the composed brief): `nomac_key` judges them again later (`nomac-grant.ts`). */
  macText?: string;
  title?: string;
}

export interface Started {
  box: Box;
  warning: string | null;
}

export type CloseBoxOutcome = { closed: true; deleted: boolean } | { closed: false; reason: string; /** The branch whose work would be lost, when the box could be read. */ branch?: string | null };

/** The built-in pinned skills plus the registry's; a registry skill never replaces a built-in pinned one or a `PLUGIN_SKILLS` one. */
export function mergeBoxSkills(registry: readonly BoxSkillSpec[]): BoxSkillSpec[] {
  const builtins = builtinSkillSpecs();
  return [...builtins, ...registry.filter((x) => !PLUGIN_SKILLS.includes(x.name) && !builtins.some((b) => b.name === x.name))];
}

/** Throws unless the script got to its last line. */
export function setupOk(out: ExecResult): void {
  if (out.code === 0 && out.stdout.includes('SHEPHRD_PREWORK_OK')) return;
  const lines = (out.stderr || out.stdout).trim().split('\n');
  // The network-state line (`net_diag`, prework.ts) is pinned: the box prints it before its last words, and the slice would cut it.
  const net = lines.findLast((l) => l.startsWith(NET_DIAG_PREFIX));
  const shown = net === undefined ? lines.slice(-6) : [...lines.filter((l) => l !== net).slice(-5), net];
  throw new CloudError(502, `Setting up the box failed (exit ${out.code}): ${shown.join(' | ')}`);
}

export class CloudBoxes {
  readonly provider: BoxProvider;
  private readonly caps: () => CloudCaps;
  private readonly settings: () => CloudSettings;
  private readonly secrets: () => CloudSecretNames;
  private readonly nomac: (name: string) => Promise<string | null | NomacVerdict>;
  private readonly skills: () => readonly BoxSkillSpec[];
  private readonly gate = new CapGate();
  /** Creates under way, by box name: they hold a cap slot before the provider lists them. Each promise settles (never rejects) when its create has. */
  private readonly creating = new Map<string, Promise<void>>();
  /** Called with a box id every time this instance deletes a box or finds it gone: the place to drop its local record (`<dataDir>/cloud/<box>/`, offsets, transcript cache). */
  private readonly onRemoved: (boxId: string) => void;
  /** This instance's id (`instance-id.ts`). The default is a throwaway one, so a caller that forgets it owns nothing. */
  readonly instanceId: string;
  /** Ids of boxes this instance's own data dir / herdr records (its Workers' registry, bridge offsets, its Sessions' panes). */
  private readonly recorded: () => ReadonlySet<string>;

  constructor(provider: BoxProvider, opts: { instanceId?: string; recorded?: () => ReadonlySet<string>; caps?: () => CloudCaps; settings?: () => CloudSettings; secrets?: () => CloudSecretNames; nomac?: (name: string) => Promise<string | null | NomacVerdict>; skills?: () => readonly BoxSkillSpec[]; onRemoved?: (boxId: string) => void } = {}) {
    this.provider = provider;
    this.instanceId = opts.instanceId ?? `ephemeral-${randomUUID()}`;
    this.recorded = opts.recorded ?? (() => new Set());
    this.onRemoved = opts.onRemoved ?? (() => {});
    this.caps = opts.caps ?? (() => readCaps(process.env, readInstaboxPrefs()));
    this.settings = opts.settings ?? (() => readSettings(process.env, readInstaboxPrefs().plan));
    this.secrets = opts.secrets ?? (() => secretNames());
    // Default: the built-ins plus every enabled, reviewed, cloud skill in the registry (Sessions and Workers alike).
    this.skills = opts.skills ?? (() => mergeBoxSkills(enabledCloudSkills()));
    // Default: save NoMac's key as an Instabox Secret when this machine has one. Tests pass their own (or `async () => null`).
    // Over NoMac's daily cap, a new box doesn't get the key (the Machines page shows why).
    this.nomac = opts.nomac ?? ((name) => nomacForBox(provider, name));
  }

  /** The registry can't be read: the box still starts, with the built-ins. */
  private safeSkills(): readonly BoxSkillSpec[] {
    try {
      return this.skills();
    } catch (err) {
      console.error('[cloud] skills registry unreadable; the box gets the built-ins only:', redact((err as Error).message));
      return builtinSkillSpecs();
    }
  }

  /** Shephrd's boxes that exist now (any state). */
  alive(): Promise<Box[]> {
    return this.provider.list({ [APP_META]: '1' }).then((all) => all.filter((b) => b.state !== 'gone'));
  }

  owns(b: Pick<Box, 'id' | 'meta'>): boolean {
    const rec = this.recorded();
    return ownershipOf(b, this.instanceId, (id) => rec.has(id)) === 'ours';
  }

  /** The boxes this instance made. The only list a sweep or an orphan check may delete from. */
  async ours(): Promise<Box[]> {
    return (await this.alive()).filter((b) => this.owns(b));
  }

  /**
   * Delete a box and drop its local record. The one way this instance deletes a box, so no path (failed setup, conflict,
   * close, the reaper, a failed mirror tab) leaves a record folder behind. A failed delete rethrows and keeps the record,
   * since the box may still exist.
   */
  async removeBox(boxId: string): Promise<void> {
    await this.provider.remove(boxId);
    this.forgetRecord(boxId);
  }

  /** The box is gone (deleted, or the provider no longer lists it): drop what this server kept for it. Never throws. */
  forgetRecord(boxId: string): void {
    try {
      this.onRemoved(boxId);
    } catch (err) {
      console.error(`[cloud] couldn't drop the record of ${boxId}:`, redact((err as Error).message));
    }
  }

  /**
   * The cap decision for one more box, without starting it. `exceptSession`: that Session's own box (made by this
   * instance, e.g. by a create whose reply was lost) is not counted, so a retry isn't refused for holding the slot it is
   * about to reuse.
   */
  async check(exceptSession?: string): Promise<CapDecision> {
    return (await this.count(exceptSession, new Set())).decision;
  }

  /** `check`, counting the boxes in `creating` too. `mayFree`: refused only because of them, so a create that fails would free the slot. */
  private async count(exceptSession: string | undefined, creating: ReadonlySet<string>): Promise<{ decision: CapDecision; mayFree: boolean }> {
    const [all, spent] = await Promise.all([this.alive(), this.provider.spentToday().catch(() => null)]);
    const alive = exceptSession === undefined ? all : all.filter((b) => !(b.meta[SESSION_META] === exceptSession && this.owns(b)));
    const settled = alive.filter((b) => !creating.has(b.name)).length;
    const caps = this.caps();
    spendWatch.note(spent, caps.dailyUsd, Date.now());
    const decision = checkCaps(caps, settled + creating.size, spent);
    return { decision, mayFree: !decision.ok && creating.size > 0 && checkCaps(caps, settled, spent).ok };
  }

  /**
   * One cap slot for the box `name`, or a 429. Checks run one at a time and each counts the creates still under way, so
   * spawns at once can't overshoot the cap, while the creates themselves (the slow part) overlap. A start refused only by an
   * unfinished create waits for that one to settle and looks again. `release` once the create has settled.
   */
  private reserve(name: string, sessionId: string): Promise<{ warning: string | null; release: () => void }> {
    return this.gate.run(async () => {
      for (;;) {
        // A second start of the same Session waits for the first one's create, so it meets a whole box and never a half-made one.
        const same = this.creating.get(name);
        if (same) {
          await same;
          continue;
        }
        // Noted before the list is read: a create that settles meanwhile is in one or both, and counts once.
        const under = new Map(this.creating);
        const { decision, mayFree } = await this.count(sessionId, new Set(under.keys()));
        if (decision.ok) {
          let settle = () => {};
          this.creating.set(name, new Promise<void>((r) => (settle = r)));
          return { warning: decision.warning, release: () => (this.creating.delete(name), settle()) };
        }
        if (!mayFree) throw new CloudError(429, decision.reason);
        await Promise.race(under.values());
      }
    });
  }

  /**
   * Create refused because the name is taken. Reuse the box only when this instance made it for this very Session
   * (its `shephrd_session` label is exactly this Session's key), resuming it if it is paused or stopped. A half-made box
   * of the same key is deleted so create can run once more. Any other holder (another Session's box, another instance's,
   * one with no label) is never reused and never deleted: that is a 409.
   */
  private async resolveConflict(name: string, sessionId: string): Promise<Box | null> {
    const holder = (await this.alive()).find((b) => b.name === name);
    if (!holder) return null; // gone in the meantime: just create again
    if (!this.owns(holder)) throw new CloudError(409, `A box named ${name} already exists and was not made by this Shephrd instance, so it is left alone. Remove it in Instabox or start the Session again later.`);
    if (holder.meta[SESSION_META] !== sessionId) throw new CloudError(409, `A box named ${name} already exists and belongs to another Session (${holder.meta[SESSION_META] ?? 'no session label'}), so it is left alone.`);
    if (holder.state === 'running' || holder.state === 'paused' || holder.state === 'stopped') {
      if (holder.state !== 'running') await this.provider.resume(holder.id);
      console.log(`[cloud] reusing box ${holder.id} (${holder.state}) for session ${sessionId} after a name conflict`);
      return { ...holder, state: 'running' };
    }
    console.error(`[cloud] removing box ${holder.id} (${holder.state}, session ${sessionId}) that holds the name ${name}`);
    await this.removeBox(holder.id);
    return null;
  }

  /**
   * A create that failed may still have made the machine (it died after Instabox accepted it, say), and that box would
   * count against the quota with nothing to use it. Look for one by name; delete it only when this instance made it for
   * this very Session. Best effort: it never throws and never touches another instance's or Session's box.
   */
  private async cleanOrphan(name: string, sessionId: string): Promise<void> {
    let id = '?';
    try {
      const found = (await this.alive()).find((b) => b.name === name && this.owns(b) && b.meta[SESSION_META] === sessionId);
      if (!found) return;
      id = found.id;
      await this.removeBox(found.id);
      console.log(`[cloud] orphan cleanup box=${id} ok`);
    } catch (e) {
      console.error(`[cloud] orphan cleanup box=${id} failed: ${errorReason(e, 300)}`);
    }
  }

  async start(input: StartInput): Promise<Started> {
    const timer = input.timer ?? new SpawnTimer();
    // Watched from the start, so a brief that fails while the box is being made is this start's failure, never an unhandled one.
    let written: string | null = typeof input.brief === 'string' ? input.brief : null;
    if (typeof input.brief !== 'string') void input.brief.then((b) => (written = b), () => {});
    const { box, warning, nomacReason, githubSecret } = await timer.stage('create', async () => {
      const name = boxName(input.sessionId);
      const names = this.secrets();
      // NoMac's key (from Settings / `nomac login`) goes to every box as a Secret, so `nomac` works there with no login.
      // Read beside the cap check (both are provider calls); a refusal by the caps still comes first.
      const nomacCall = this.nomac(names.nomac);
      nomacCall.catch(() => {});
      const slot = await this.reserve(name, input.sessionId);
      try {
        const s = this.settings();
        const got = await nomacCall;
        const verdict: NomacVerdict = got !== null && typeof got === 'object' ? got : { secret: got, reason: got ? null : 'NoMac is not set up for boxes on this Shephrd server' };
        const nomac = verdict.secret;
        console.log(`[cloud] nomac box=${input.sessionId}: ${nomac ? 'key attached' : `no key (${verdict.reason})`}`);
        if (!nomac && input.needsMac) {
          const why = input.macEvidence ? ` because ${quoteEvidence(input.macEvidence)}` : '';
          console.log(`[cloud] nomac box=${input.sessionId}: refused, Swift/Xcode work${why}`);
          throw new CloudError(409, `This task needs NoMac (Swift/Xcode)${why}, but a new box would have no NoMac key: ${verdict.reason}. Start it with runner: local, or with needsMac: false if it won't build Swift, or fix NoMac on the Shephrd server and start it again.`);
        }
        const env = plainEnv({
          SHEPHRD_CLOUD: '1',
          SHEPHRD_INSTANCE: this.instanceId,
          SHEPHRD_SESSION: input.sessionId,
          SHEPHRD_WORKSPACE: input.workspaceId,
          SHEPHRD_BRANCH: input.branch,
          SHEPHRD_REPO: input.repo,
          // Telemetry off here means the box's hooks never write prompts or tool output to its outbox.
          ...(readTelemetrySettings().enabled ? {} : { SHEPHRD_TELEMETRY: '0' }),
          ...(input.parentPaneId ? { SHEPHRD_ROLE: 'worker', SHEPHRD_PARENT_PANE: input.parentPaneId } : {}),
        });
        if (input.title !== undefined) recordBoxTask(input.sessionId, input.title, input.macText ?? '');
        const createOpts = {
          name,
          snapshot: s.snapshot,
          template: s.snapshot ? null : s.template,
          vcpus: s.vcpus,
          memMib: s.memMib,
          env,
          secrets: [names.claude, names.github, ...(nomac ? [nomac] : [])],
          meta: {
            [APP_META]: '1',
            [INSTANCE_META]: this.instanceId,
            [SESSION_META]: input.sessionId,
            ...(input.requestId ? { [REQUEST_META]: input.requestId } : {}),
            shephrd_workspace: input.workspaceId,
            ...(input.parentPaneId ? { [ROLE_META]: 'worker', [PARENT_PANE_META]: input.parentPaneId } : {}),
          },
          autoSuspendMin: s.autoSuspendMin,
          deleteAfterHours: s.deleteAfterHours,
        };
        let created: Box;
        try {
          try {
            created = await this.provider.create(createOpts);
          } catch (err) {
            // Only a name conflict is handled, once. Any other failure keeps its own message.
            if (!(err instanceof BoxNameConflictError)) throw err;
            created = (await this.resolveConflict(name, input.sessionId)) ?? (await this.provider.create(createOpts));
          }
        } catch (err) {
          console.error(`[cloud] create failed box=${input.sessionId} name=${name}: ${errorReason(err, 300)}`);
          await this.cleanOrphan(name, input.sessionId);
          throw err;
        }
        return { box: created, warning: slot.warning, githubSecret: names.github, nomacReason: nomac ? null : (verdict.reason ?? 'no NoMac key') };
      } finally {
        slot.release();
      }
    });
    if (nomacReason) markNomacWaiting(box.id);
    const skills = this.safeSkills();
    // One line per box: whether the registry's skills (#328) went along with the setup script. Names only, no content.
    console.log(skills.length ? `[cloud] skills sync box=${box.id}: ${skills.length} skills (${skills.map((k) => k.name).join(', ')})` : `[cloud] skills sync box=${box.id}: skipped, no skills to sync`);
    const { brief: _brief, timer: _timer, ...rest } = input;
    const setup = { ...rest, nomacReason, skills, githubSecret, backgroundDeps: process.env.SHEPHRD_CLOUD_DEPS !== 'foreground' };
    const run = (stage: string, script: string) => timer.stage(stage, async () => {
      const out = await this.provider.exec(box.id, script, { timeoutMs: 10 * 60_000 });
      setupOk(out);
      timer.add(parseStages(out.stdout));
    });
    // Uploads the brief names (this server's paths) are copied into the box first, and their paths rewritten.
    const ship = (brief: string) => shipUploads(this.provider, box.id, brief);
    try {
      if (written !== null) {
        await run('setup', preworkScript({ ...setup, brief: await ship(written) }));
      } else {
        // Still being written: prepare the box meanwhile. One more exec (~1.5 s) buys the whole of the setup.
        const prepare = prepareScript(setup);
        const [brief] = await Promise.all([Promise.resolve(input.brief).then(ship), run('setup', prepare)]);
        await run('launch', launchScript(input.repo, brief));
      }
    } catch (err) {
      console.error(`[cloud] box setup box=${box.id} failed (box deleted):`, redact((err as Error).message));
      await this.removeBox(box.id).catch((e) => console.error(`[cloud] couldn't delete ${box.id} after a failed setup:`, redact((e as Error).message)));
      throw err instanceof CloudError ? err : new CloudError(502, (err as Error).message);
    }
    // Keys the user pasted before (any box), saved on this server: the new box has them, so nobody is asked again.
    try {
      for (const [name, value] of Object.entries(serverSecretsForBox())) await writeBoxEnv(this.provider, box.id, name, value);
    } catch (err) {
      console.error(`[cloud] could not copy the server's saved keys into box=${box.id}:`, redact((err as Error).message));
    }
    return { box, warning };
  }

  /**
   * Whether `close` would delete this box now: nothing is changed. `deleted`: there is a box to delete (one that's gone has
   * nothing to lose). Without `discard`, refuses while the checkout has uncommitted or unpushed work, or can't be read.
   */
  closable(boxId: string, repo: string | undefined, opts: { discard: boolean; agentGone?: boolean }): Promise<CloseBoxOutcome> {
    return this.mayDelete(boxId, repo, opts.discard, true, opts.agentGone);
  }

  /** `beside`: look into the box while the list is read. Never before a deletion: work could land after the look. */
  private async mayDelete(boxId: string, repo: string | undefined, discard: boolean, beside: boolean, agentGone = false): Promise<CloseBoxOutcome> {
    const look = () => this.provider.exec(boxId, unpushedScript(repo), { timeoutMs: 60_000 }).catch(() => null);
    // Two CLI calls: a box this instance recorded as its own is looked into while the list is read. Any other waits for the list.
    const early = beside && !discard && this.recorded().has(boxId) ? look() : null;
    // Only a box this instance made is ever deleted: a foreign or untagged one (or an unreadable list) is left alone.
    const mine = await this.alive().catch(() => null);
    if (!mine) return { closed: false, reason: "the provider's box list can't be read, so it can't be checked that the box is this instance's" };
    const box = mine.find((b) => b.id === boxId);
    if (!box) return { closed: true, deleted: false };
    if (!this.owns(box)) return { closed: false, reason: `the box ${boxId} was not made by this Shephrd instance, so it is left alone` };
    // Never under an upload: the file is still being read out of the box (with or without `discard`).
    const uploading = inFlightFor({ boxId });
    if (uploading.length) return { closed: false, reason: `the box is ${inFlightNote(uploading).replace(/^it is /, '')}` };
    if (!discard) {
      const out = await (early ?? look());
      const facts = parseUnpushed(out?.code === 0 ? out.stdout : '');
      const lost = describeUnpushed(facts);
      // A gone agent can't be asked to push: its work is still in the box, so the way out is to reopen it (or drop it).
      const way = agentGone ? "Its agent has exited, so it can't push them itself: reopen the Session to push them, or close with discard: true to drop them." : 'Have it commit, push and open a PR, or close with discard: true to drop it.';
      if (lost.length) return { closed: false, branch: facts.branch, reason: `the cloud box has ${lost.join(', ')}. ${way}` };
    }
    return { closed: true, deleted: true };
  }

  /** Close a Session's box: the checks of `closable`, the box looked at last, right before it is deleted. With `discard`, its work is dropped. */
  async close(boxId: string, repo: string | undefined, opts: { discard: boolean; agentGone?: boolean }): Promise<CloseBoxOutcome> {
    const out = await this.mayDelete(boxId, repo, opts.discard, false, opts.agentGone);
    if (!out.closed) return out;
    if (out.deleted) await this.removeBox(boxId);
    else this.forgetRecord(boxId);
    return out;
  }
}
