import { randomUUID } from 'node:crypto';
import type { AgentStatus, AttentionItem, LocalSlots, OrphanProcess, OrphanStopResult, QueuedSpawn, QueuedSpawnResult, ShephrdEvent, SystemLoad, ThermalState } from '@shephrd/shared';
import { systemTurn } from '../transcripts/notice.ts';
import type { Regenerable } from './disk.ts';
import { DISK_SCAN_EVERY_MS } from './disk.ts';
import { initialPolicy, PAUSE_ALL_TEXT, PAUSE_TEXT, pickPause, REDIRECT_TEXT, RESUME_TEXT, step, type GuardSettings, type PolicyState } from './policy.ts';
import { duration, findOrphans, type OrphanProcs, type ProcDetails } from './orphans.ts';
import { SIM_LOCK, type RawSample } from './sample.ts';

/**
 * The load guard: watches this Mac every `SAMPLE_MS` and keeps agents from overloading it (docs/API.md "Load guard").
 *
 * - **Level** (policy.ts `step`): ok / busy / overloaded with hysteresis.
 * - **Admission**: while overloaded (or Pause all is on) `admit()` queues a Session / Project launch instead of
 *   starting it and returns a `QueuedSpawnResult`; one queued launch starts per sample once the level drops.
 * - **Pause**: on entering overloaded, the heaviest agent panes (their builds/tests/simulators over `pauseMinCpu`,
 *   from each process's `HERDR_PANE_ID`) get `PAUSE_TEXT`; while it stays overloaded, newly heavy panes are paused too,
 *   up to `maxPaused`. **Redirect**: every other working agent gets `REDIRECT_TEXT` once per episode.
 * - **Resume**: on leaving overloaded, every paused and redirected pane gets `RESUME_TEXT`. Never kills a process.
 *   Only once it has stayed out of overloaded for `RESUME_HOLD_MS`: a dip shorter than that tells nobody anything, so a
 *   load hovering at the line doesn't post pause / resume / pause. Who was told what is kept across a restart (`store`).
 * - **Pause all / Resume all** (the apps' buttons): every agent gets `PAUSE_ALL_TEXT` and admission holds until Resume
 *   all; Resume all also overrides automatic pausing until the level next drops below overloaded.
 * - **Cards** (scope `"system"`, report-only): `system:disk` under `diskCardBytes` free, naming the biggest
 *   regenerable folders (disk.ts); `system:simulators` for more than `maxSimulators` booted or one running with no
 *   `/tmp/shephrd-sim.lock` holder. Dismissed cards stay away until their condition changes.
 * - **Orphans** (orphans.ts): heavy process groups no live pane owns (its pane is gone, or launchd is its parent), after
 *   `orphanMinAgeSec`: a `system:orphan:<pgid>` card each, with **Stop** (`stopOrphan`: SIGTERM to that group, after the
 *   user clicks it and only if the top pid still has the same start time). The guard never stops anything by itself.
 * - `settings.enabled` false: it only watches and reports (no messages, no queueing).
 *
 * Everything live is injected (`GuardDeps`), so tests drive it with fake samples and a stub herdr.
 */

export const SAMPLE_MS = 15_000;
/** `pmset -g therm` at most this often. */
const THERMAL_EVERY_MS = 60_000;
/** The app's relayed `ProcessInfo.thermalState` is trusted this long. */
const APP_THERMAL_TTL_MS = 10 * 60_000;
export const SYSTEM_SCOPE = 'system';
/** How long the level has to stay under overloaded before the told agents hear "resume". */
export const RESUME_HOLD_MS = 2 * 60_000;
/** Wall time beyond the monotonic time between two samples that counts as a sleep (timer jitter under load stays far under). */
export const WAKE_GAP_MS = 30_000;
/**
 * After a wake, load1 is not trusted on its own this long. The 1-minute load average decays with a 60 s time constant, so
 * a wake burst of 50+ on 12 cores is under the exit line (0.9×/core) after about 2 minutes; 4 minutes is four time
 * constants (97 % gone) plus the 3 calm samples the way down needs. Longer would hide a real overload for no reason.
 */
export const WAKE_WINDOW_MS = 4 * 60_000;

/** Which panes were told what, so a restart neither repeats it nor forgets to say resume. */
export interface GuardTold {
  paused: string[];
  redirected: string[];
  manual: boolean;
}

export interface GuardAgent {
  paneId: string;
  name: string;
  status: AgentStatus;
  cwd: string;
}

export interface GuardDeps {
  sample(): Promise<RawSample>;
  thermal(): Promise<{ state: ThermalState | null; speedLimit: number | null }>;
  /** Types the text into the pane through herdr (`promptAgent`). */
  prompt(paneId: string, text: string): Promise<void>;
  /** Every live herdr agent (leads and Workers). */
  agents(): GuardAgent[];
  regenerable(liveCwds: string[]): Promise<Regenerable[]>;
  emit(ev: ShephrdEvent): void;
  settings(): GuardSettings;
  now(): number;
  /** A clock that stops while the Mac sleeps (`performance.now`); against `now()` it tells a wake from a slow tick. */
  mono(): number;
  /** Process details and the one signal Stop sends (orphans.ts `liveProcs`). Absent: orphans show without a cwd and
   * Stop is refused. */
  procs?: OrphanProcs;
  /** Cards other modules own (the cloud spend card): shown with the guard's own, dismissable the same way. */
  extraCards?(now: number): { id: string; title: string; summary: string; headline: string; fingerprint: string }[];
  /** The hard local-agent limit's state (slots.ts); absent: shown as no limit. */
  slots?(): LocalSlots;
  /** Keeps `GuardTold` across restarts. */
  store?: { read(): GuardTold | null; write(told: GuardTold): void };
}

interface Entry extends QueuedSpawn {
  start: () => Promise<unknown>;
  onStart: (result: unknown, err: Error | null) => void;
}

/** Send failures after which the Message may still have arrived (`prompt_uncertain`: herdr didn't answer; a box's `box_unconfirmed`; a bare `timeout`). */
const MAY_HAVE_LANDED = new Set(['prompt_uncertain', 'box_unconfirmed', 'timeout']);

export class LoadGuard {
  private deps: GuardDeps;
  private policy: PolicyState;
  private last: RawSample | null = null;
  private thermal: { state: ThermalState | null; source: 'app' | 'pmset' | null; speedLimit: number | null; at: number } = { state: null, source: null, speedLimit: null, at: 0 };
  private appThermal: { state: ThermalState; at: number } | null = null;
  private pmsetAt = 0;
  private paused = new Set<string>();
  private redirected = new Set<string>();
  private manual = false;
  /** Resume all while overloaded: no automatic pausing or queueing until the level drops. */
  private override = false;
  /** Since when it has been out of overloaded. */
  private calmSince: number;
  private toldKey = '';
  /** The wall and monotonic clocks at the last tick, and until when a wake keeps load1 from deciding alone. */
  private lastTick: { wall: number; mono: number } | null = null;
  private wakeUntil = -Infinity;
  private queue: Entry[] = [];
  private dismissed = new Map<string, string>();
  private regen: Regenerable[] = [];
  private regenAt = -Infinity;
  private scanning = false;
  private loadKey = '';
  private cardsKey = '';
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private cardsNow: AttentionItem[] = [];
  /** When each card first appeared: its `at`, kept while it stays up. */
  private seen = new Map<string, number>();
  private orphans: OrphanProcess[] = [];
  /** Details per orphan top pid, kept while it stays an orphan (re-read when the pid looks younger: reused). */
  private details = new Map<number, ProcDetails & { elapsedSec: number }>();

  constructor(deps: GuardDeps) {
    this.deps = deps;
    this.policy = initialPolicy(deps.now());
    this.calmSince = deps.now();
    const told = deps.store?.read();
    if (told) {
      this.paused = new Set(told.paused);
      this.redirected = new Set(told.redirected);
      this.manual = told.manual;
    }
  }

  start(everyMs = SAMPLE_MS) {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), everyMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Launches the load guard holds back (they hold a local slot meanwhile). */
  get queued() {
    return this.queue.length;
  }

  get level() {
    return this.policy.level;
  }

  /** One sample and everything it triggers. Overlapping calls are skipped (a slow `ps` never piles up). */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = this.deps.now();
      const mono = this.deps.mono();
      const slept = this.lastTick ? now - this.lastTick.wall - (mono - this.lastTick.mono) : 0;
      this.lastTick = { wall: now, mono };
      if (slept > WAKE_GAP_MS) {
        this.wakeUntil = now + WAKE_WINDOW_MS;
        console.log(`[load] woke after ~${Math.round(slept / 1000)} s asleep: load average alone won't overload for ${WAKE_WINDOW_MS / 60_000} min`);
      }
      const { thresholds: t, enabled } = this.deps.settings();
      const s = await this.deps.sample();
      this.last = s;
      await this.readThermal(now);
      const prev = this.policy.level;
      // Just after a wake load1 is the burst the wake itself made: trust only what the heavy panes really use (≈ cores busy).
      const load1 = now < this.wakeUntil ? Math.min(s.load1, s.panes.reduce((a, p) => a + p.cpu, 0) / 100) : s.load1;
      const next = step(this.policy, { load1, cores: s.cores, memory: s.memory, thermal: this.thermal.state, diskFreeBytes: s.disk.freeBytes }, t, now);
      const { changed, ...state } = next;
      this.policy = state;
      if (changed) console.log(`[load] ${prev} → ${state.level}${state.reasons.length ? ` (${state.reasons.join(', ')})` : ''}`);
      if (state.level !== 'overloaded') this.override = false;
      if (state.level === 'overloaded') this.calmSince = Infinity;
      else if (this.calmSince === Infinity) this.calmSince = now;
      if (enabled) {
        if (state.level === 'overloaded' && !this.override) await this.throttle();
        // The status really changed: it has been calm for a while, not just for a dip.
        else if (now - this.calmSince >= RESUME_HOLD_MS && !this.manual && this.paused.size + this.redirected.size) await this.resumeAll(false);
        await this.drain();
      }
      await this.refreshOrphans(s);
      await this.refreshCards();
      this.publish();
    } catch (err) {
      console.error('[load] sample failed:', (err as Error).message);
    } finally {
      this.ticking = false;
    }
  }

  /** The Mac app's `ProcessInfo.thermalState` (`POST /api/system/thermal`). */
  setAppThermal(state: ThermalState) {
    this.appThermal = { state, at: this.deps.now() };
  }

  private async readThermal(now: number) {
    if (this.appThermal && now - this.appThermal.at < APP_THERMAL_TTL_MS) {
      this.thermal = { state: this.appThermal.state, source: 'app', speedLimit: this.thermal.speedLimit, at: now };
      return;
    }
    if (now - this.pmsetAt < THERMAL_EVERY_MS && this.thermal.source === 'pmset') return;
    this.pmsetAt = now;
    const r = await this.deps.thermal().catch(() => ({ state: null, speedLimit: null }));
    this.thermal = { state: r.state, source: r.state ? 'pmset' : null, speedLimit: r.speedLimit, at: now };
  }

  /** Overloaded: pause the heaviest panes not yet paused, and redirect every other working agent once. */
  private async throttle() {
    const t = this.deps.settings().thresholds;
    const live = new Map(this.deps.agents().map((a) => [a.paneId, a]));
    const heavy = (this.last?.panes ?? []).filter((p) => p.paneId && live.has(p.paneId));
    for (const paneId of pickPause(heavy, this.paused, t)) {
      if (await this.send(paneId, PAUSE_TEXT(this.policy.reasons))) {
        this.paused.add(paneId);
        this.redirected.delete(paneId);
      }
    }
    for (const a of live.values()) {
      if (a.status !== 'working' || this.paused.has(a.paneId) || this.redirected.has(a.paneId)) continue;
      if (await this.send(a.paneId, REDIRECT_TEXT(this.policy.reasons))) this.redirected.add(a.paneId);
    }
  }

  private async send(paneId: string, body: string): Promise<boolean> {
    try {
      await this.deps.prompt(paneId, systemTurn('shephrd', body));
      return true;
    } catch (err) {
      console.warn(`[load] could not message ${paneId}: ${(err as Error).message}`);
      // herdr didn't answer in time, but it may well have typed it: saying it again every sample is worse than not knowing.
      // By code (`herdr/client.ts` HerdrError), never by message text.
      return MAY_HAVE_LANDED.has((err as { code?: string }).code ?? '');
    }
  }

  /** Resume every paused and redirected pane that is still there. Returns the panes told. */
  private async resumeAll(manual: boolean): Promise<string[]> {
    const live = new Set(this.deps.agents().map((a) => a.paneId));
    const sent: string[] = [];
    for (const paneId of new Set([...this.paused, ...this.redirected])) {
      if (live.has(paneId) && (await this.send(paneId, RESUME_TEXT))) sent.push(paneId);
    }
    this.paused.clear();
    this.redirected.clear();
    if (manual) this.manual = false;
    return sent;
  }

  /** Pause all: every agent is asked to pause; spawns queue until Resume all. */
  async pauseAll(): Promise<string[]> {
    this.manual = true;
    const sent: string[] = [];
    for (const a of this.deps.agents()) {
      if (this.paused.has(a.paneId)) continue;
      if (await this.send(a.paneId, PAUSE_ALL_TEXT)) {
        this.paused.add(a.paneId);
        this.redirected.delete(a.paneId);
        sent.push(a.paneId);
      }
    }
    this.publish();
    return sent;
  }

  /** Resume all: every paused or redirected agent is told to resume, queued spawns start, and while still overloaded
   * the guard stops pausing until the level drops (you chose to run hot). */
  async resumeAllManual(): Promise<string[]> {
    this.manual = false;
    if (this.policy.level === 'overloaded') this.override = true;
    const sent = await this.resumeAll(true);
    await this.drain();
    this.publish();
    return sent;
  }

  private holding() {
    if (this.manual) return true;
    if (!this.deps.settings().enabled) return false;
    return this.policy.level === 'overloaded' && !this.override;
  }

  /**
   * Run `start` now, or queue it while the Mac is overloaded. `onStart` runs when a queued one starts (its result or
   * error), so the caller can tell whoever asked.
   */
  async admit<T>(
    what: { kind: QueuedSpawn['kind']; label: string; workspaceId: string | null },
    start: () => Promise<T>,
    onStart: (result: T | null, err: Error | null) => void = () => {},
  ): Promise<{ queued: false; result: T } | QueuedSpawnResult> {
    if (!this.holding()) return { queued: false, result: await start() };
    const entry: Entry = { id: `q_${randomUUID().slice(0, 8)}`, ...what, queuedAt: this.deps.now(), start, onStart: onStart as Entry['onStart'] };
    this.queue.push(entry);
    this.publish();
    const reason = this.manual ? 'all agents are paused (Resume all starts it)' : `the Mac is overloaded (${this.policy.reasons.join(', ') || 'high load'})`;
    return { queued: true, id: entry.id, position: this.queue.length, reason: `Queued: ${reason}. It starts by itself when load drops.` };
  }

  /** Start the oldest queued launch (one per sample, so a backlog doesn't land at once). */
  private async drain() {
    if (this.holding() || !this.queue.length) return;
    const e = this.queue.shift()!;
    try {
      const r = await e.start();
      e.onStart(r, null);
    } catch (err) {
      e.onStart(null, err as Error);
    }
  }

  /** The `<shephrd-context>` line: the level, why, and what is held back. */
  contextLine(): string {
    const l = this.snapshot();
    const disk = l.disk.freeBytes ? ` · disk ${gb(l.disk.freeBytes)} free` : '';
    const head = `## Mac load: ${l.level}${l.reasons.length ? ` (${l.reasons.join(', ')})` : ''} · load ${l.cpu.load1.toFixed(1)} on ${l.cpu.cores} cores${disk}`;
    const extra: string[] = [];
    if (l.manualPause) extra.push('the user paused all agents: spawn_session queues until they resume');
    else if (l.level === 'overloaded') extra.push('hold off spawning: spawn_session and start_project queue until load drops; prefer light work');
    else if (l.level === 'busy') extra.push('busy: avoid starting builds-heavy Sessions in parallel');
    if (l.paused.length) extra.push(`${l.paused.length} agent(s) asked to pause heavy work`);
    if (l.queue.length) extra.push(`${l.queue.length} queued: ${l.queue.map((q) => `"${q.label}"`).join(', ')}`);
    for (const w of l.warnings) extra.push(w);
    return extra.length ? `${head}\n${extra.map((e) => `- ${e}`).join('\n')}` : head;
  }

  snapshot(): SystemLoad {
    const s = this.last;
    const { thresholds } = this.deps.settings();
    const names = new Map(this.deps.agents().map((a) => [a.paneId, a.name]));
    const cores = s?.cores ?? 0;
    return {
      level: this.policy.level,
      reasons: this.policy.reasons,
      at: s?.at ?? this.deps.now(),
      since: this.policy.since,
      cpu: { load1: round(s?.load1 ?? 0), load5: round(s?.load5 ?? 0), cores, perCore: cores ? round((s?.load1 ?? 0) / cores) : 0 },
      memory: s?.memory ?? null,
      thermal: { state: this.thermal.state, source: this.thermal.source, speedLimit: this.thermal.speedLimit },
      disk: s?.disk ?? { path: '', freeBytes: 0, totalBytes: 0 },
      panes: (s?.panes ?? []).map((p) => ({ ...p, agent: p.paneId ? (names.get(p.paneId) ?? null) : null })),
      simulators: { booted: s?.simulators ?? 0, lockHeld: s?.lockHeld ?? false, lockOwner: s?.lockOwner ?? null },
      paused: [...this.paused],
      manualPause: this.manual,
      queue: this.queue.map(({ id, kind, label, workspaceId, queuedAt }) => ({ id, kind, label, workspaceId, queuedAt })),
      slots: this.deps.slots?.() ?? { limit: 0, defaultLimit: 0, custom: false, used: 0, agents: [], queue: [] },
      orphans: this.orphans,
      warnings: this.warnings(),
      thresholds,
    };
  }

  private warnings(): string[] {
    const s = this.last;
    if (!s) return [];
    const t = this.deps.settings().thresholds;
    const w: string[] = [];
    if (s.simulators > t.maxSimulators) w.push(`${s.simulators} iOS simulators are booted (the rule is ${t.maxSimulators})`);
    if (s.simulators > 0 && !s.lockHeld) w.push(`${s.simulators === 1 ? 'a simulator is' : 'simulators are'} running with no ${SIM_LOCK} holder`);
    if (s.disk.freeBytes > 0 && s.disk.freeBytes < t.diskCardBytes) w.push(`disk almost full: ${gb(s.disk.freeBytes)} free`);
    for (const o of this.orphans) w.push(`orphaned heavy work (no live agent pane; only the user can stop it, from its card): ${orphanLine(o)} · ${o.cpu} % CPU`);
    return w;
  }

  /** The open system cards (`GET /attention/system`). */
  cards(): AttentionItem[] {
    return this.cardsNow;
  }

  /** Dismiss a `system:` card until its condition changes. False when there is no such card. */
  dismiss(id: string): boolean {
    const c = this.cardsNow.find((x) => x.id === id);
    if (!c) return false;
    this.dismissed.set(id, fingerprintOf(c));
    this.cardsNow = this.cardsNow.filter((x) => x.id !== id);
    this.cardsKey = this.cardsNow.map((x) => `${x.id}|${x.summary}`).join('\n');
    this.deps.emit({ type: 'attention', workspaceId: SYSTEM_SCOPE, items: this.cardsNow });
    return true;
  }

  /** Which heavy groups no live pane owns, with their command and cwd (read once per orphan). */
  private async refreshOrphans(s: RawSample) {
    const t = this.deps.settings().thresholds;
    const agents = this.deps.agents();
    const found = findOrphans(s.groups ?? [], agents.length ? new Set(agents.map((a) => a.paneId)) : null, t);
    const tops = new Set(found.map((f) => f.group.pid));
    for (const pid of this.details.keys()) if (!tops.has(pid)) this.details.delete(pid);
    const missing = found.filter((f) => {
      const d = this.details.get(f.group.pid);
      return !d || f.group.elapsedSec < d.elapsedSec;
    });
    if (missing.length && this.deps.procs) {
      const got = await this.deps.procs.describe(missing.map((f) => f.group.pid)).catch(() => new Map<number, ProcDetails>());
      for (const f of missing) {
        const d = got.get(f.group.pid);
        if (d) this.details.set(f.group.pid, { ...d, elapsedSec: f.group.elapsedSec });
      }
    }
    this.orphans = found.map(({ group: g, why }) => {
      const d = this.details.get(g.pid);
      return { pgid: g.pgid, pid: g.pid, ppid: g.ppid, label: g.label, command: d?.command || g.label, cwd: d?.cwd ?? null, elapsedSec: g.elapsedSec, startedAt: d?.startedAt ?? null, cpu: g.cpu, rssBytes: g.rssBytes, processes: g.processes, paneId: why === 'pane-gone' ? (g.paneIds[0] ?? null) : null, why };
    });
  }

  /**
   * The orphan card's Stop: SIGTERM to that process group, only when it is still an orphan and its top pid still has
   * the start time the card showed (a reused pid is never signalled). When the group is the server's own, only the top
   * pid is signalled. Nothing calls this but the user's click (`POST /system/orphans/stop`).
   */
  async stopOrphan(pgid: number): Promise<OrphanStopResult> {
    const fail = (error: string): OrphanStopResult => ({ ok: false, pgid, signalled: null, error, load: this.snapshot() });
    const o = this.orphans.find((x) => x.pgid === pgid);
    if (!o) return fail('no orphaned work with that process group (it may have exited)');
    const procs = this.deps.procs;
    if (!procs) return fail('stopping processes is not available here');
    if (pgid <= 1) return fail('refusing to signal that process group');
    const now = await procs.identity(o.pid).catch(() => null);
    if (!now) return this.dropOrphan(pgid, fail('it already exited'));
    if (now.pgid !== pgid || (o.startedAt && now.startedAt !== o.startedAt)) return fail('that pid now belongs to another process; nothing was stopped');
    const self = await procs.selfPgid().catch(() => null);
    const group = self !== pgid;
    try {
      procs.signal(group ? -pgid : o.pid);
    } catch (err) {
      return fail(`could not signal it: ${(err as Error).message}`);
    }
    console.log(`[load] stopped orphaned ${o.label} (pgid ${pgid}, pid ${o.pid}) at the user's request`);
    return this.dropOrphan(pgid, { ok: true, pgid, signalled: group ? 'group' : 'process', error: null, load: this.snapshot() });
  }

  /** Take an orphan off the list and its card off Needs you now (the next sample brings it back if it is still there). */
  private dropOrphan(pgid: number, r: OrphanStopResult): OrphanStopResult {
    this.orphans = this.orphans.filter((x) => x.pgid !== pgid);
    const id = `system:orphan:${pgid}`;
    if (this.cardsNow.some((c) => c.id === id)) {
      this.cardsNow = this.cardsNow.filter((c) => c.id !== id);
      this.cardsKey = this.cardsNow.map((x) => `${x.id}|${x.summary}`).join('\n');
      this.deps.emit({ type: 'attention', workspaceId: SYSTEM_SCOPE, items: this.cardsNow });
    }
    this.publish();
    return { ...r, load: this.snapshot() };
  }

  private async refreshCards() {
    const s = this.last;
    if (!s) return;
    const t = this.deps.settings().thresholds;
    const now = this.deps.now();
    const cards: AttentionItem[] = [];
    const low = s.disk.freeBytes > 0 && s.disk.freeBytes < t.diskCardBytes;
    if (low && !this.scanning && now - this.regenAt >= DISK_SCAN_EVERY_MS) {
      // In the background: `du` over DerivedData can take a while, and the card shows without the list meanwhile.
      this.scanning = true;
      this.regenAt = now;
      void this.deps
        .regenerable(this.deps.agents().map((a) => a.cwd))
        .then((r) => {
          this.regen = r;
        })
        .catch(() => {})
        .finally(() => {
          this.scanning = false;
          void this.refreshCards().then(() => this.publish());
        });
    }
    if (!low) {
      this.regen = [];
      this.regenAt = -Infinity;
    }
    if (low) {
      const critical = s.disk.freeBytes < t.diskCriticalBytes;
      const list = this.regen.length ? ` Biggest regenerable folders: ${this.regen.map((r) => `${gb(r.bytes)} ${r.what} (${tilde(r.path)})`).join('; ')}.` : this.scanning ? ' Sizing the regenerable folders…' : '';
      cards.push(
        card('system:disk', `Disk is almost full: ${gb(s.disk.freeBytes)} free`, `Free space on ${s.disk.path || '/'} is ${gb(s.disk.freeBytes)} of ${gb(s.disk.totalBytes)}${critical ? `, under ${gb(t.diskCriticalBytes)}: builds are paused until it goes up` : ''}.${list} Shephrd never deletes anything; clear what you don't need.`, now, `Only ${gb(s.disk.freeBytes)} disk left. ${this.regen[0] ? `${this.regen[0].what} is ${gb(this.regen[0].bytes)}.` : 'Builds can fail when it runs out.'}`, critical ? 'critical' : 'low'),
      );
    }
    const many = s.simulators > t.maxSimulators;
    const unlocked = s.simulators > 0 && !s.lockHeld;
    if (many || unlocked) {
      const why = [many ? `${s.simulators} simulators are booted (the rule is ${t.maxSimulators})` : null, unlocked ? `nobody holds ${SIM_LOCK}` : null].filter(Boolean).join(', and ');
      cards.push(card('system:simulators', many ? `${s.simulators} iOS simulators are running` : 'A simulator is running without the lock', `${capital(why)}. Each booted simulator costs a few GB of memory and steady CPU. Shut down the ones no agent is using (\`xcrun simctl shutdown <udid>\`); Shephrd only reports this.`, now, `${capital(why)}. Shut down the ones nobody is using.`, `${s.simulators}:${s.lockHeld}`));
    }
    for (const o of this.orphans) {
      const c = card(`system:orphan:${o.pgid}`, `Orphaned heavy work: ${o.label} · running ${duration(o.elapsedSec)}`, `Orphaned heavy work: ${orphanLine(o)}. ${o.why === 'pane-gone' ? `It was started from agent pane ${o.paneId}, which is gone` : 'Its parent is launchd: the shell or agent that started it has exited'}, so no agent can be asked to pause it (pid ${o.pid}, process group ${o.pgid}; its live CPU is in the load details). Stop sends SIGTERM to that process group; Shephrd never stops anything on its own.`, now, `A ${o.label} run has gone ${duration(o.elapsedSec)} at ${o.cpu} % CPU with no agent to pause it. Stop it if nobody needs it.`, `${o.pid}:${o.startedAt ?? ''}`);
      // The summary leaves CPU out: it changes every sample, and a changed summary re-sends the cards.
      c.actions = ['stop', 'dismiss'];
      c.orphan = o;
      cards.push(c);
    }
    for (const e of this.deps.extraCards?.(now) ?? []) cards.push(card(e.id, e.title, e.summary, now, e.headline, e.fingerprint));
    for (const c of cards) {
      if (!this.seen.has(c.id)) this.seen.set(c.id, now);
      c.at = this.seen.get(c.id)!;
    }
    for (const id of this.seen.keys()) if (!cards.some((c) => c.id === id)) this.seen.delete(id);
    for (const [id, fp] of this.dismissed) {
      const c = cards.find((x) => x.id === id);
      if (!c || fingerprintOf(c) !== fp) this.dismissed.delete(id);
    }
    this.cardsNow = cards.filter((c) => !this.dismissed.has(c.id));
    const key = this.cardsNow.map((x) => `${x.id}|${x.summary}`).join('\n');
    if (key !== this.cardsKey) {
      this.cardsKey = key;
      this.deps.emit({ type: 'attention', workspaceId: SYSTEM_SCOPE, items: this.cardsNow });
    }
  }

  private saveTold() {
    if (!this.deps.store) return;
    const told: GuardTold = { paused: [...this.paused], redirected: [...this.redirected], manual: this.manual };
    const key = JSON.stringify(told);
    if (key === this.toldKey) return;
    this.toldKey = key;
    this.deps.store.write(told);
  }

  /** Emits `load` when something you would see changed (level, pauses, queue, rounded numbers). */
  private publish() {
    this.saveTold();
    const l = this.snapshot();
    const key = JSON.stringify([l.level, l.reasons, l.cpu.perCore.toFixed(1), l.memory, l.thermal.state, Math.round(l.disk.freeBytes / 1e8), l.paused, l.manualPause, l.queue.map((q) => q.id), l.slots.used, l.slots.limit, l.slots.queue.map((q) => q.id), l.warnings.map((w) => w.replace(/ · \d+ % CPU$/, '')), l.orphans.map((o) => o.pgid), l.panes.map((p) => [p.paneId, Math.round(p.cpu / 25)])]);
    if (key === this.loadKey) return;
    this.loadKey = key;
    this.deps.emit({ type: 'load', load: l });
  }
}

const FP = new WeakMap<AttentionItem, string>();
function card(id: string, title: string, summary: string, at: number, headline: string, fingerprint: string): AttentionItem {
  const c: AttentionItem = { id, workspaceId: SYSTEM_SCOPE, kind: 'system', title, summary, at, orchestratorId: null, paneId: null, requestId: null, pr: null, options: [], actions: ['dismiss'], headline, check: null };
  FP.set(c, fingerprint);
  return c;
}
const fingerprintOf = (c: AttentionItem) => FP.get(c) ?? c.title;

/** "node --test src/**\/*.test.ts · running 22 h · ~/…/headcopy/server". */
const orphanLine = (o: OrphanProcess) => `${o.command} · running ${duration(o.elapsedSec)}${o.cwd ? ` · ${tilde(o.cwd)}` : ''}`;
const round = (n: number) => Math.round(n * 100) / 100;
const gb = (b: number) => `${(b / 1024 ** 3).toFixed(1)} GB`;
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const tilde = (p: string) => (process.env.HOME && p.startsWith(process.env.HOME) ? `~${p.slice(process.env.HOME.length)}` : p);
