/**
 * `host_cli`: one call from a cloud Session's box, start to finish (docs/API.md "Host CLI").
 *
 *   rate limit → `policy.decide` (allow / approve / deny) → the repo checkout and the project link → [approval card] →
 *   run on this machine with the server's own login → clean, redact, cap → audit
 *
 * Everything outside this file's `deps` is pure or injected, so the tests drive it with a fake binary on PATH and a
 * scripted approver. The box never gets a credential: it gets `{exitCode, stdout, stderr}` and nothing else.
 */
import fs from 'node:fs';
import path from 'node:path';
import { type Runnable, decide } from './policy.ts';
import { type AuditEntry, writeAudit } from './audit.ts';
import { OUTPUT_CAP_BYTES, REPLY_BUDGET_BYTES, capText, clean, keyNames, scrub, secretValues } from './output.ts';
import { envValue } from '../secrets/env.ts';
import { AUTH_VARS, type Runner, cliEnv, runCommand } from './run.ts';

export interface HostCliCaller {
  /** The Session's name, as the card and the audit show it. */
  session: string;
  /** The Session's tab id; the rate limit and the audit key. */
  sessionId: string | null;
  paneId: string;
  workspaceId: string;
  workspaceName: string;
  /** The Workspace's repo checkout on this machine. */
  root: string | null;
  /** Only a cloud Session's box borrows the server's login. */
  cloud: boolean;
}

export interface ApprovalRequest {
  caller: HostCliCaller;
  decision: Runnable;
  /** Where it would run: the Workspace, its checkout and the linked project, for the card. */
  project: string;
}
export type Approval = { ok: true; by: string } | { ok: false; message: string };
export type Approver = (req: ApprovalRequest) => Promise<Approval>;

export interface HostCliReply {
  status: number;
  body: Record<string, unknown>;
}

export const RATE_MAX = 30;
export const RATE_WINDOW_MS = 10 * 60_000;
const MAX_CONCURRENT = 4;
const STDERR_CAP_BYTES = 40 * 1024;

export interface HostCliDeps {
  approve: Approver;
  run?: Runner;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  audit?: (e: AuditEntry) => void;
  rateMax?: number;
  rateWindowMs?: number;
}

/** `npx --yes` fallbacks for a CLI that isn't installed, pinned to a major (`SHEPHRD_HOST_CLI_NPX=1`; override with `SHEPHRD_HOST_CLI_RAILWAY_PKG` / `_VERCEL_PKG`). */
export function npxPackage(tool: string, env: NodeJS.ProcessEnv): string | null {
  if (env.SHEPHRD_HOST_CLI_NPX !== '1') return null;
  if (tool === 'railway') return env.SHEPHRD_HOST_CLI_RAILWAY_PKG || '@railway/cli@5';
  if (tool === 'vercel') return env.SHEPHRD_HOST_CLI_VERCEL_PKG || 'vercel@68';
  return null;
}

/** The linked Vercel project's name (or id) in `<root>/.vercel/project.json`, null when the repo isn't linked. */
export function vercelLink(root: string): { project: string } | null {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(root, '.vercel', 'project.json'), 'utf8')) as { projectName?: unknown; projectId?: unknown };
    const p = typeof j.projectName === 'string' ? j.projectName : typeof j.projectId === 'string' ? j.projectId : null;
    return p ? { project: p } : null;
  } catch {
    return null;
  }
}

export class HostCli {
  private readonly hits = new Map<string, number[]>();
  private running = 0;
  private readonly deps: Required<Omit<HostCliDeps, 'approve'>> & { approve: Approver };

  constructor(deps: HostCliDeps) {
    this.deps = {
      approve: deps.approve,
      run: deps.run ?? runCommand,
      env: deps.env ?? process.env,
      now: deps.now ?? Date.now,
      audit: deps.audit ?? writeAudit,
      rateMax: deps.rateMax ?? RATE_MAX,
      rateWindowMs: deps.rateWindowMs ?? RATE_WINDOW_MS,
    };
  }

  /** Per-Session sliding window: every call counts, refused ones too (a probe is a call). False when over. */
  private admit(key: string): boolean {
    const t = this.deps.now();
    const recent = (this.hits.get(key) ?? []).filter((x) => t - x < this.deps.rateWindowMs);
    if (recent.length >= this.deps.rateMax) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(t);
    this.hits.set(key, recent);
    return true;
  }

  async call(caller: HostCliCaller, input: { tool?: unknown; args?: unknown; cwd?: unknown }): Promise<HostCliReply> {
    const started = this.deps.now();
    const args = Array.isArray(input.args) ? input.args.map((a) => String(a).slice(0, 200)).slice(0, 40) : [];
    const entry = (e: Partial<AuditEntry> & Pick<AuditEntry, 'verdict'>) =>
      this.deps.audit({
        ts: started,
        session: caller.session,
        sessionId: caller.sessionId,
        paneId: caller.paneId,
        workspaceId: caller.workspaceId,
        tool: typeof input.tool === 'string' ? input.tool.slice(0, 20) : '?',
        args,
        approvedBy: null,
        exitCode: null,
        durationMs: this.deps.now() - started,
        ...e,
      });
    const refuse = (status: number, error: string, e: Partial<AuditEntry> & Pick<AuditEntry, 'verdict'>): HostCliReply => {
      entry({ reason: error.slice(0, 300), ...e });
      return { status, body: { error } };
    };

    if (!caller.cloud) return refuse(400, 'host_cli is for cloud Sessions: this Session runs on the Shephrd machine, so run the CLI directly.', { verdict: 'deny' });
    if (!this.admit(caller.sessionId ?? caller.paneId)) {
      return refuse(429, `Rate limit: a Session may make ${this.deps.rateMax} host_cli calls per ${Math.round(this.deps.rateWindowMs / 60_000)} minutes. Wait a few minutes, or ask the user.`, { verdict: 'limit' });
    }
    if (input.cwd !== undefined && input.cwd !== null && input.cwd !== 'repo') return refuse(400, "cwd: only 'repo' (the Workspace's checkout on the server) is available", { verdict: 'deny' });

    const d = decide(input.tool, input.args);
    if (d.verdict === 'deny') return refuse(400, d.reason, { verdict: 'deny' });

    let root: string;
    try {
      if (!caller.root) throw new Error('no root');
      root = fs.realpathSync(caller.root);
      if (!fs.statSync(root).isDirectory()) throw new Error('not a directory');
    } catch {
      return refuse(409, `This Workspace has no repo checkout on the Shephrd server, so there is no linked ${d.tool} project to use.`, { verdict: d.verdict });
    }

    let project = `${caller.workspaceName} (${root})`;
    if (d.needsVercelLink) {
      const ids = envValue('VERCEL_ORG_ID', this.deps.env).value && envValue('VERCEL_PROJECT_ID', this.deps.env).value;
      const link = vercelLink(root) ?? (ids ? { project: 'from VERCEL_PROJECT_ID' } : null);
      if (!link) return refuse(409, `The Vercel project isn't linked on the Shephrd server: ${path.join(root, '.vercel', 'project.json')} is missing. Someone has to run \`vercel link\` in ${root} on the server once; then this works.`, { verdict: d.verdict });
      project = `${caller.workspaceName}, Vercel project ${link.project} (${root})`;
    }

    let approvedBy: string | null = null;
    if (d.verdict === 'approve') {
      let a: Approval;
      try {
        a = await this.deps.approve({ caller, decision: d, project });
      } catch (err) {
        a = { ok: false, message: `Could not ask the user: ${(err as Error).message}` };
      }
      if (!a.ok) return refuse(403, `Not run: ${a.message}`, { verdict: 'approve', declined: a.message.slice(0, 200) });
      approvedBy = a.by;
    }

    if (this.running >= MAX_CONCURRENT) return refuse(429, 'The server is running other host_cli calls; try again in a moment.', { verdict: d.verdict, approvedBy });
    this.running++;
    let res: Awaited<ReturnType<Runner>>;
    // Token auth: the server's own RAILWAY_TOKEN / VERCEL_TOKEN (process env, else ~/.shephrd/.env) go into this child's
    // environment only. They are never echoed, and are scrubbed from its output below.
    const authed: NodeJS.ProcessEnv = {};
    for (const n of AUTH_VARS[d.tool] ?? []) {
      const v = envValue(n, this.deps.env).value;
      if (v) authed[n] = v;
    }
    const env = { ...cliEnv(this.deps.env), ...authed };
    try {
      res = await this.deps.run({ bin: d.tool, argv: d.argv, cwd: root, timeoutMs: d.timeoutMs, env });
      const pkg = res.missing ? npxPackage(d.tool, this.deps.env) : null;
      if (pkg) res = await this.deps.run({ bin: 'npx', argv: ['--yes', pkg, ...d.argv], cwd: root, timeoutMs: d.timeoutMs + 90_000, env: { ...env, npm_config_yes: 'true' } });
    } finally {
      this.running--;
    }
    if (res.missing) {
      const npx = npxPackage(d.tool, this.deps.env);
      return refuse(
        502,
        `The ${d.tool} CLI isn't installed on the Shephrd server${npx ? ' (and the npx fallback could not run it)' : ''}; ask the Workspace agent to set it up. Report this with report_to_workspace and carry on with other work: don't retry host_cli for ${d.tool}.`,
        { verdict: d.verdict, approvedBy },
      );
    }
    const literals = secretValues({ ...this.deps.env, ...authed });
    let stdout = scrub(clean(res.stdout), literals);
    const stderr = scrub(clean(res.stderr), literals);
    let note: string | undefined;
    if (d.keysOnly) {
      const names = res.exitCode === 0 ? keyNames(res.stdout) : null;
      stdout = names ?? '';
      note = res.exitCode === 0 ? (names === null ? 'Could not read the variable names from the CLI output; nothing is returned (values are never sent).' : 'Variable names only: values are never returned.') : undefined;
    }
    const timedOutStream = res.timedOut && d.stream;
    if (res.timedOut) note = d.stream ? `Stopped after ${Math.round(d.timeoutMs / 1000)} s (logs are read for a short while, not followed); narrow with --since / --lines for older or fewer lines.` : `Killed after the ${Math.round(d.timeoutMs / 1000)} s time limit.`;
    const hint = linkHint(d, res.exitCode, stderr, root);
    if (hint) note = `${note ? `${note} ` : ''}${hint}`;

    const errCap = capText(stderr, STDERR_CAP_BYTES);
    let outCap = capText(stdout, Math.max(1024, OUTPUT_CAP_BYTES - Buffer.byteLength(errCap.text)));
    const build = () => ({
      exitCode: timedOutStream ? 0 : res.exitCode,
      stdout: outCap.text,
      stderr: errCap.text,
      ...(res.timedOut ? { timedOut: true } : {}),
      ...(outCap.truncated || errCap.truncated || res.lost ? { truncated: true } : {}),
      ...(note || outCap.truncated || errCap.truncated || res.lost
        ? { note: [note, outCap.truncated || errCap.truncated || res.lost ? `Output was cut to ${Math.round(OUTPUT_CAP_BYTES / 1024)} KB (the middle is dropped): ask for less (--lines, --service, --since).` : null].filter(Boolean).join(' ') }
        : {}),
    });
    // JSON escaping can grow text; shrink until the reply fits what a box can receive.
    let body = build();
    for (let cap = Buffer.byteLength(outCap.text); Buffer.byteLength(JSON.stringify(body)) > REPLY_BUDGET_BYTES && cap > 2048; ) {
      cap = Math.floor(cap * 0.75);
      outCap = capText(stdout, cap);
      body = build();
    }
    entry({ verdict: d.verdict, approvedBy, exitCode: body.exitCode, ...(res.timedOut ? { timedOut: true } : {}) });
    return { status: 200, body };
  }
}

/** A Railway CLI that says the folder isn't linked: say which link is missing and how it is made. */
function linkHint(d: Runnable, exitCode: number | null, stderr: string, root: string): string | null {
  if (d.tool !== 'railway' || exitCode === 0 || exitCode === null) return null;
  if (!/no linked project|not linked|link a project|railway link/i.test(stderr)) return null;
  return `The Railway project isn't linked for ${root} on the Shephrd server: someone has to run \`railway link\` there once; then this works.`;
}
