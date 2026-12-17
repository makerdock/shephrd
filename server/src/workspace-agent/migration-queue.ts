import fs from 'node:fs';
import path from 'node:path';
import type { Fleet } from '../fleet.ts';
import { config } from '../config.ts';
import { migrateSession, migrationHarness, migrationsFor, type MigrationHarness } from './migration.ts';
import { loadGuard } from '../system/live.ts';

export interface MigrationJob {
  orchestratorId: string;
  to: MigrationHarness;
  state: 'queued' | 'migrating' | 'complete' | 'failed';
  error: string | null;
  nextTarget?: MigrationHarness;
  expectedPaneId?: string;
}

/** A settings change applies to open local leads as soon as each is idle. Explicit migrations use the same queue. */
export class MigrationQueue {
  private readonly jobs = new Map<string, MigrationJob>();
  private busy = false;
  private readonly fleet: Fleet;
  private readonly file: string;
  private readonly migrate: typeof migrateSession;

  constructor(fleet: Fleet, options: { file?: string; migrate?: typeof migrateSession; poll?: boolean } = {}) {
    this.fleet = fleet;
    this.file = options.file ?? path.join(config.dataDir, 'migration-queue.json');
    this.migrate = options.migrate ?? migrateSession;
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8')) as MigrationJob[];
      for (const job of saved) {
        if (job.state === 'migrating') { job.state = 'failed'; job.error = 'Server restarted during migration. Inspect migration history before retrying.'; }
        if (migrationHarness(job.to)) this.jobs.set(job.orchestratorId, job);
      }
    } catch { /* No queue yet. */ }
    if (options.poll !== false) setInterval(() => void this.tick(), 2000).unref();
  }

  list() { return [...this.jobs.values()]; }

  enqueue(orchestratorId: string, to: MigrationHarness): MigrationJob {
    const existing = this.jobs.get(orchestratorId);
    if (existing?.state === 'migrating') throw new Error('This session is currently migrating. Wait for it to finish.');
    const job: MigrationJob = { orchestratorId, to, state: 'queued', error: null };
    this.jobs.set(orchestratorId, job);
    this.save();
    void this.tick();
    return job;
  }

  /** Take a queued switch back. A job that is already moving can't be: false. */
  cancel(orchestratorId: string): boolean {
    const job = this.jobs.get(orchestratorId);
    if (job?.state !== 'queued') return false;
    this.jobs.delete(orchestratorId);
    this.save();
    return true;
  }

  applyPrimary(to: MigrationHarness) {
    for (const o of this.fleet.orchestrators()) {
      if (o.session?.cloud || !migrationHarness(o.agents[0]?.kind)) continue;
      const existing = this.jobs.get(o.id);
      if (existing?.state === 'migrating') { existing.nextTarget = to; continue; }
      // Replace pending switches too, including a quick change back to the source harness.
      if (o.agents[0]?.kind !== to || existing?.state === 'queued') this.jobs.set(o.id, { orchestratorId: o.id, to, state: 'queued', error: null, expectedPaneId: existing?.expectedPaneId });
    }
    this.save();
    void this.tick();
  }

  private save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(this.list().slice(-500)), { mode: 0o600 });
    fs.renameSync(`${this.file}.tmp`, this.file);
  }

  async tick() {
    if (this.busy) return;
    if (loadGuard.level === 'overloaded' || loadGuard.snapshot().manualPause) return;
    this.busy = true;
    try {
      for (const job of this.jobs.values()) {
        if (job.state !== 'queued') continue;
        const o = this.fleet.orchestrators().find((o) => o.id === job.orchestratorId);
        if (!o) continue; // Fleet may still be loading after a server restart.
        if (job.expectedPaneId && o.leadPaneId !== job.expectedPaneId) continue; // Wait for the new pane's snapshot.
        const recovery = migrationsFor(o.id).some((r) => r.to === job.to && r.paneId === o.leadPaneId && r.state !== 'complete');
        if (o.agents[0]?.kind === job.to && !recovery) { job.state = 'complete'; this.save(); continue; }
        if (!['idle', 'done'].includes(o.status) || o.pendingPrompt) continue;
        job.state = 'migrating';
        this.save();
        try {
          const result = await this.migrate(this.fleet, o, job.to);
          job.state = 'complete';
          if (job.nextTarget && job.nextTarget !== job.to) {
            job.to = job.nextTarget;
            job.state = 'queued';
            job.expectedPaneId = result.paneId ?? undefined;
          }
          delete job.nextTarget;
        } catch (err) {
          job.state = 'failed';
          job.error = (err as Error).message;
          console.error(`[migration] ${o.id}: ${job.error}`);
        }
        this.save();
      }
    } catch (err) {
      console.error('[migration] queue:', (err as Error).message);
    } finally { this.busy = false; }
  }
}
