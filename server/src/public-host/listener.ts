import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { PublicHostStatus } from '@shephrd/shared';
import { config } from '../config.ts';
import { TAILSCALE_V4, lanPort, remoteHostnames } from '../lan/listener.ts';
import { PASSWORD_KEY, ViewerAuth, currentPassword, ensurePassword, generatePassword } from './auth.ts';
import { createPublicApp, type PublicAppDeps } from './app.ts';
import { commentsSince } from './comments.ts';
import { setKey } from '../secrets/registry.ts';

/**
 * The public artifact host's lifecycle: off unless the user turns it on (Mac → Settings → Artifact host, persisted in
 * `<dir>/settings.json`) or `SHEPHRD_PUBLIC_HOST=1`. Its own listener on `SHEPHRD_PUBLIC_HOST_PORT` (4850), not the API's
 * 4848 or the LAN's 4849. It binds loopback plus this machine's Tailscale address when there is one (so it works on the
 * tailnet, and a Tailscale Funnel or other proxy on this machine can reach it), or exactly `SHEPHRD_PUBLIC_HOST_BIND`
 * (comma-separated addresses). Never 0.0.0.0 by default. Plain HTTP: the tailnet encrypts it, and a Funnel adds TLS.
 */

export const DEFAULT_PORT = 4850;

/** The port: `SHEPHRD_PUBLIC_HOST_PORT`, never 3000, the API's or the LAN listener's (those fall back to 4850). */
export function publicHostPort(env = process.env): number {
  const port = Number(env.SHEPHRD_PUBLIC_HOST_PORT ?? DEFAULT_PORT);
  const taken = [3000, config.port, lanPort(env)];
  return Number.isInteger(port) && port > 0 && port < 65536 && !taken.includes(port) ? port : DEFAULT_PORT;
}

/** Addresses to bind: the explicit list, else loopback and the Tailscale address (100.64.0.0/10) if this machine has one. */
export function bindAddresses(env = process.env, ifaces = os.networkInterfaces()): string[] {
  const explicit = (env.SHEPHRD_PUBLIC_HOST_BIND ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (explicit.length) return explicit;
  const ts = Object.values(ifaces).flatMap((l) => l ?? []).find((i) => i.family === 'IPv4' && !i.internal && TAILSCALE_V4.test(i.address));
  return ts ? ['127.0.0.1', ts.address] : ['127.0.0.1'];
}

/** Where viewers open it, best first: the configured public URL, the MagicDNS name, the bound Tailscale address, localhost. */
export function viewerUrls(port: number, bound: string[], env = process.env): string[] {
  const urls: string[] = [];
  const configured = env.SHEPHRD_PUBLIC_HOST_URL?.trim().replace(/\/+$/, '');
  if (configured && /^https?:\/\//.test(configured)) urls.push(configured);
  const magic = remoteHostnames(env).find((n) => n.endsWith('.ts.net'));
  if (magic) urls.push(`http://${magic}:${port}`);
  for (const host of bound) if (host !== '127.0.0.1') urls.push(`http://${host}:${port}`);
  urls.push(`http://localhost:${port}`);
  return [...new Set(urls)];
}

interface Persisted {
  enabled: boolean;
}

export class PublicHost {
  private readonly dir: string;
  private readonly appDeps: Omit<PublicAppDeps, 'auth'>;
  readonly auth: ViewerAuth;
  private servers: http.Server[] = [];
  private bound: string[] = [];
  private error: string | null = null;
  private busy: Promise<void> = Promise.resolve();

  constructor(opts: { dir: string; deps: Omit<PublicAppDeps, 'auth'>; password?: () => string | null }) {
    this.dir = opts.dir;
    this.appDeps = opts.deps;
    this.auth = new ViewerAuth({ dir: opts.dir, password: opts.password });
  }

  private file = () => path.join(this.dir, 'settings.json');

  private persisted(): Persisted {
    try {
      return { enabled: JSON.parse(fs.readFileSync(this.file(), 'utf8')).enabled === true };
    } catch {
      return { enabled: false };
    }
  }

  /** The setting, or `SHEPHRD_PUBLIC_HOST=1`. */
  enabled(env = process.env): boolean {
    return env.SHEPHRD_PUBLIC_HOST === '1' || this.persisted().enabled;
  }

  /** Start at server start when the setting says so. */
  async init(): Promise<void> {
    if (this.enabled()) await this.start();
  }

  private serialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.busy.then(fn, fn);
    this.busy = run.then(() => undefined, () => undefined);
    return run;
  }

  async setEnabled(on: boolean): Promise<void> {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.file(), `${JSON.stringify({ enabled: on })}\n`, { mode: 0o600 });
    if (on) await this.start();
    else await this.stop();
  }

  /** A new password; every viewer's token stops working. */
  async regeneratePassword(): Promise<void> {
    await setKey(PASSWORD_KEY, generatePassword());
  }

  start(): Promise<void> {
    return this.serialized(async () => {
      if (this.servers.length) return;
      this.error = null;
      await ensurePassword();
      const port = publicHostPort();
      const app = createPublicApp({ ...this.appDeps, auth: this.auth });
      const hosts = bindAddresses();
      const started: http.Server[] = [];
      const bound: string[] = [];
      for (const host of hosts) {
        const server = http.createServer(app);
        try {
          await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(port, host, () => {
              server.off('error', reject);
              resolve();
            });
          });
          server.on('error', (err) => console.error('[shephrd] public host:', (err as Error).message));
          started.push(server);
          bound.push(host);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          // Loopback is the one that matters; an extra address failing (a Tailscale address that vanished) is only logged.
          if (host === hosts[0] || !started.length) {
            this.error = code === 'EADDRINUSE' ? `Port ${port} is already in use.` : `Could not listen on ${host}:${port}: ${(err as Error).message}`;
            for (const s of started) s.close();
            return;
          }
          console.error(`[shephrd] public host: could not bind ${host}:${port}: ${(err as Error).message}`);
        }
      }
      this.servers = started;
      this.bound = bound;
      console.log(`[shephrd] public artifact host listening on ${bound.map((h) => `${h}:${port}`).join(', ')}`);
    });
  }

  stop(): Promise<void> {
    return this.serialized(async () => {
      const servers = this.servers;
      this.servers = [];
      this.bound = [];
      await Promise.all(servers.map((s) => new Promise<void>((resolve) => { s.closeAllConnections(); s.close(() => resolve()); })));
    });
  }

  status(): PublicHostStatus {
    const port = publicHostPort();
    return {
      enabled: this.enabled(),
      running: this.servers.length > 0,
      port,
      urls: viewerUrls(port, this.bound.length ? this.bound : bindAddresses()),
      password: currentPassword(),
      error: this.error,
      commentsToday: commentsSince(Date.now() - 24 * 60 * 60_000),
    };
  }
}
