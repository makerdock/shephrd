import fs from 'node:fs';
import path from 'node:path';
import type { UpdateStatus } from '@shephrd/shared';
import { redact } from '../redact.ts';
import { type AutoSettings, type CleanCtx, type Cleaned, cleanup, updateHerdr } from './housekeeping.ts';
import type { IdleGate } from './idle.ts';

/**
 * The self-update timer (docs/API.md "Updates"): every `intervalMin` the idle gate is asked, and only when nothing is
 * happening does the server update itself (fast-forward, deps, housekeeping, restart). Busy: nothing happens and the
 * next round tries again. Housekeeping also runs on its own once a day while idle. Every action goes to the audit log
 * (`who: 'updater'`) and the server log; an update leaves a notice the next start hands to the Workspace agent.
 */

export interface AutoDeps {
  updates: {
    check(): Promise<UpdateStatus>;
    applyServer(opts?: { busy?: () => string[]; after?: (to: string) => Promise<void> }): Promise<UpdateStatus>;
    readonly isRunning: boolean;
  };
  gate: IdleGate;
  settings: () => AutoSettings;
  cleanCtx: (s: AutoSettings) => CleanCtx;
  herdr: typeof updateHerdr;
  clean: typeof cleanup;
  audit: (what: string, outcome: 'ok' | 'refused' | 'error', detail: string) => void;
  log: (line: string) => void;
  /** Hands the notice of an update to the Workspace agent; false when nobody can take it yet (it is kept). */
  notify: (text: string) => boolean;
  /** `<dataDir>/update/auto.json`: when housekeeping last ran, and the notice of an update not yet reported. */
  stateFile: string;
  now: () => number;
}

interface State {
  housekeptAt: number;
  notice: string | null;
}

const DAY = 86_400_000;
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;

export class AutoUpdater {
  private readonly d: AutoDeps;
  private busyNow = false;
  private lastWhy = '';
  private lastError: string | null = null;

  constructor(deps: AutoDeps) {
    this.d = deps;
  }

  private read(): State {
    try {
      const j = JSON.parse(fs.readFileSync(this.d.stateFile, 'utf8')) as Partial<State>;
      return { housekeptAt: typeof j.housekeptAt === 'number' ? j.housekeptAt : 0, notice: typeof j.notice === 'string' ? j.notice : null };
    } catch {
      return { housekeptAt: 0, notice: null };
    }
  }

  private write(patch: Partial<State>) {
    fs.mkdirSync(path.dirname(this.d.stateFile), { recursive: true });
    fs.writeFileSync(`${this.d.stateFile}.tmp`, JSON.stringify({ ...this.read(), ...patch }));
    fs.renameSync(`${this.d.stateFile}.tmp`, this.d.stateFile);
  }

  private say(what: string, outcome: 'ok' | 'refused' | 'error', detail: string) {
    const text = redact(detail);
    this.d.log(`[auto-update] ${what}: ${text}`);
    this.d.audit(what, outcome, text);
  }

  /** Reports the notice an update left, once somebody can take it. */
  deliverNotice() {
    const { notice } = this.read();
    if (notice && this.d.notify(notice)) this.write({ notice: null });
  }

  /** One round. Never throws; a round that finds the server busy does nothing at all. */
  async tick(): Promise<void> {
    const s = this.d.settings();
    if (!s.enabled || this.busyNow || this.d.updates.isRunning) return;
    this.busyNow = true;
    try {
      const gate = this.d.gate.check();
      if (!gate.idle) {
        const why = gate.reasons.join('; ');
        if (why !== this.lastWhy) this.d.log(`[auto-update] skipping this round, the server is busy: ${why}`);
        this.lastWhy = why;
        return;
      }
      this.lastWhy = '';
      const status = await this.d.updates.check();
      if (status.error && status.error !== this.lastError) this.say('update-failed', 'error', status.error);
      this.lastError = status.error;
      if (status.server.canApply) {
        const top = status.server.changes.slice(0, 5).map((c) => c.subject).join('; ');
        this.say('update-start', 'ok', `the server is ${status.server.behind} change${status.server.behind === 1 ? '' : 's'} behind main${top ? ` (${top})` : ''}; it is idle, updating`);
        await this.d.updates.applyServer({
          busy: () => this.d.gate.busy(),
          after: (to) => this.after(s, status, to),
        });
        return;
      }
      if (this.d.now() - this.read().housekeptAt >= DAY) await this.housekeeping(s);
    } catch (err) {
      // 409: the server got busy between the gate and the update, or the checkout can't take it: not a failure.
      if ((err as { status?: number }).status === 409) this.d.log(`[auto-update] not updating: ${(err as Error).message}`);
      else this.say('update-failed', 'error', (err as Error).message);
    } finally {
      this.busyNow = false;
    }
  }

  /** Between the new code being in place and the restart. */
  private async after(s: AutoSettings, status: UpdateStatus, to: string) {
    const kept = await this.housekeeping(s);
    const n = status.server.behind;
    const notice = `[shephrd] The server updated itself to ${to.slice(0, 7)} (${n} change${n === 1 ? '' : 's'}) while nothing was running, and restarted. ${kept}`;
    this.say('update-done', 'ok', `now at ${to.slice(0, 7)}; restarting. ${kept}`);
    this.write({ notice });
  }

  /** herdr's own update, then the disposable files; each step only while the server stays idle. Returns a line saying what it did. */
  async housekeeping(s: AutoSettings): Promise<string> {
    const idle = () => this.d.gate.busy().length === 0;
    const done: string[] = [];
    if (s.herdr && idle()) {
      try {
        const h = await this.d.herdr();
        this.say('herdr-update', h.ran && !h.detail.includes('failed') ? 'ok' : h.ran ? 'error' : 'refused', h.detail);
        done.push(h.detail);
      } catch (err) {
        this.say('herdr-update', 'error', (err as Error).message);
      }
    }
    if (s.cleanup && idle()) {
      try {
        const r = await this.d.clean(this.d.cleanCtx(s), idle);
        const bytes = r.cleaned.reduce((n, c: Cleaned) => n + c.bytes, 0);
        const detail = r.cleaned.length ? `removed ${r.cleaned.length} item${r.cleaned.length === 1 ? '' : 's'} (${mb(bytes)}): ${r.cleaned.map((c) => c.path).join(', ')}` : 'nothing to clean';
        this.say('cleanup', 'ok', detail + (r.kept.length ? `; left alone: ${r.kept.join('; ')}` : ''));
        if (r.cleaned.length) done.push(`Cleaned ${r.cleaned.length} disposable item${r.cleaned.length === 1 ? '' : 's'} (${mb(bytes)}).`);
      } catch (err) {
        this.say('cleanup', 'error', (err as Error).message);
      }
    }
    this.write({ housekeptAt: this.d.now() });
    return done.join(' ');
  }
}
