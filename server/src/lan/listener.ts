import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { RequestHandler } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import type { LanPairing, LanScope, LanStatus } from '@shephrd/shared';
import { createLanApp, LAN_ALLOWLIST, type LanApp } from './app.ts';
import { LanDevices } from './devices.ts';
import { Pairing } from './pairing.ts';
import { noteEndpoint } from './endpoint.ts';
import { pairLink } from './link.ts';
import { serverIdentity } from '../server-info.ts';

/**
 * Phone access over the same Wi-Fi: the opt-in LAN listener's lifecycle. Off unless the user turns it on (Mac app →
 * Settings → Phone, persisted in `<dir>/settings.json`) or `SHEPHRD_LAN=1`. It binds to one LAN IPv4 address (never
 * 0.0.0.0, never loopback), on `SHEPHRD_LAN_PORT` (4849), with TLS from a self-signed certificate made once with the
 * system `openssl` (from PATH, so a Linux box works too); on a remote box it binds the Tailscale address instead
 * (`SHEPHRD_REMOTE_HOST`, or auto-detected; see `detectBindHost`); the pairing link carries the certificate's SHA-256 so the phone pins it. Without openssl it falls
 * back to plain HTTP and says so (`tls: false`).
 */

const run = promisify(execFile);
const PRIVATE_V4 = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;
/** Tailscale's CGNAT range, 100.64.0.0/10 (100.64.x – 100.127.x): not all of 100/8. */
export const TAILSCALE_V4 = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;

/** How the bind host was chosen: the LAN (`SHEPHRD_LAN_HOST`, en0, a private address), `SHEPHRD_REMOTE_HOST`, or Tailscale. */
export type BindVia = 'lan' | 'remote-host' | 'tailscale';

/**
 * The address the listener binds to, and how it was found:
 * 1. `SHEPHRD_REMOTE_HOST`: exactly that address, even outside RFC 1918 (a Tailscale 100.x), if this machine has it.
 * 2. `SHEPHRD_LAN_HOST`: exactly that address, if this machine has it.
 * 3. With `SHEPHRD_REMOTE=1`, the Tailscale address first (below).
 * 4. en0's private IPv4, else the first private one: the Mac on Wi-Fi, unchanged.
 * 5. With no private address at all, the Tailscale address: 100.64.0.0/10 on `tailscale0` (Linux), else on a `utun*`
 *    (macOS). A Mac on Wi-Fi with Tailscale installed still binds en0.
 * Only non-internal IPv4 addresses of an interface count, so never 0.0.0.0, never loopback. Null when nothing fits.
 */
export function detectBindHost(env = process.env, ifaces = os.networkInterfaces()): { host: string; via: BindVia } | null {
  const all = Object.entries(ifaces).flatMap(([name, list]) =>
    (list ?? []).filter((i) => i.family === 'IPv4' && !i.internal).map((i) => ({ name, address: i.address })),
  );
  const exact = (wanted: string, via: BindVia) => (all.some((i) => i.address === wanted) ? { host: wanted, via } : null);
  const remoteHost = env.SHEPHRD_REMOTE_HOST?.trim();
  if (remoteHost) return exact(remoteHost, 'remote-host');
  const wanted = env.SHEPHRD_LAN_HOST?.trim();
  if (wanted) return exact(wanted, 'lan');
  const ts = all.filter((i) => TAILSCALE_V4.test(i.address));
  const tailscale = (ts.find((i) => i.name === 'tailscale0') ?? ts.find((i) => /^(tailscale|utun)/.test(i.name)))?.address;
  if (env.SHEPHRD_REMOTE === '1' && tailscale) return { host: tailscale, via: 'tailscale' };
  const priv = all.filter((i) => PRIVATE_V4.test(i.address));
  const lan = (priv.find((i) => i.name === 'en0') ?? priv[0])?.address;
  if (lan) return { host: lan, via: 'lan' };
  return tailscale ? { host: tailscale, via: 'tailscale' } : null;
}

/** The Mac's Wi-Fi/Ethernet IPv4 address (or the remote box's Tailscale one): see `detectBindHost`. */
export function detectLanHost(env = process.env, ifaces = os.networkInterfaces()): string | null {
  return detectBindHost(env, ifaces)?.host ?? null;
}

/**
 * `SHEPHRD_REMOTE_HOSTNAMES`: extra names (comma-separated, e.g. the box's MagicDNS name) that pass the LAN app's `Host`
 * check besides the bound IP. Lowercased, trailing dot dropped; DNS names only (an IP never needs listing).
 */
export function remoteHostnames(env = process.env): string[] {
  const names = (env.SHEPHRD_REMOTE_HOSTNAMES ?? '').split(',').map((n) => n.trim().toLowerCase().replace(/\.$/, ''));
  return [...new Set(names.filter((n) => /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(n)))];
}

/**
 * The host a pairing link names, for both scopes. On the LAN it is the bound IP. On Tailscale it is the first `*.ts.net`
 * name in `SHEPHRD_REMOTE_HOSTNAMES` (MagicDNS), if one is listed: App Transport Security only lets the apps pin a
 * self-signed certificate on a local address or on a domain they list (`ts.net`: mobile/project.yml for the iPhone,
 * mac/scripts/bundle.sh for the Mac), never on a bare 100.x IP. The Mac app refused a 100.x link with a TLS error.
 */
export function linkHost(host: string, via: BindVia | null, hostnames: readonly string[]): string {
  if (via === 'lan' || via === null) return host;
  return hostnames.find((n) => n.endsWith('.ts.net')) ?? host;
}

export function lanPort(env = process.env): number {
  const port = Number(env.SHEPHRD_LAN_PORT ?? 4849);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : 4849;
}

type Tls = { key: string; cert: string; fingerprint: string };

async function ensureCert(dir: string): Promise<Tls | null> {
  const keyFile = path.join(dir, 'key.pem');
  const certFile = path.join(dir, 'cert.pem');
  try {
    if (!fs.existsSync(keyFile) || !fs.existsSync(certFile)) {
      // RSA, not EC: macOS's LibreSSL writes EC keys with explicit curve parameters, which Apple's TLS stack (and so
      // the iPhone) refuses with a decode error.
      // From PATH: /usr/bin on macOS, wherever the distro puts it on Linux.
      await run('openssl', [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
        '-days', '825', '-subj', '/CN=Shephrd LAN', '-keyout', keyFile, '-out', certFile,
      ]);
      fs.chmodSync(keyFile, 0o600);
    }
    const cert = fs.readFileSync(certFile, 'utf8');
    const fingerprint = crypto.createHash('sha256').update(new crypto.X509Certificate(cert).raw).digest('hex');
    return { key: fs.readFileSync(keyFile, 'utf8'), cert, fingerprint };
  } catch (err) {
    console.error('[shephrd] LAN: no TLS certificate, serving plain HTTP:', (err as Error).message);
    return null;
  }
}

export class LanListener {
  readonly devices: LanDevices;
  readonly pairing = new Pairing();
  private dir: string;
  private localPort: number;
  private lanApp: LanApp;
  private server: http.Server | null = null;
  private tls: Tls | null = null;
  private host: string | null = null;
  private via: BindVia | null = null;
  private hostnames = remoteHostnames();
  private port = lanPort();
  private error: string | null = null;
  private enabled: boolean;
  /** Serializes start/stop so a quick on-off-on can't leave two listeners. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(opts: {
    api: RequestHandler;
    db: DatabaseSync;
    dir: string;
    localPort: number;
    /** The `/api/lan` management router for this listener (`lanRouter`), served to full-scope devices only. */
    manage?: (lan: LanListener) => RequestHandler;
    /** Where full-scope writes are logged (JSONL); `<dir>/../remote-audit.jsonl` when not given. */
    auditFile?: string;
    /** An APNs key is configured (notify/apns.ts); reported to the phone with its push settings. */
    pushConfigured?: () => boolean;
  }) {
    this.dir = opts.dir;
    this.localPort = opts.localPort;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.devices = new LanDevices(opts.db);
    // Lapsed and revoked rows are deleted 30 days after they end: at start (the constructor) and then daily.
    setInterval(() => this.devices.sweep(), 24 * 60 * 60_000).unref();
    this.lanApp = createLanApp({
      api: opts.api,
      manage: opts.manage?.(this),
      auditFile: opts.auditFile ?? path.join(path.dirname(this.dir), 'remote-audit.jsonl'),
      devices: this.devices,
      pairing: this.pairing,
      host: () => (this.server ? this.host : null),
      hostnames: () => (this.server ? this.hostnames : []),
      pushConfigured: opts.pushConfigured,
    });
    this.enabled = process.env.SHEPHRD_LAN === '1' || this.readSettings().enabled === true;
  }

  /** Starts the listener if the user turned it on. */
  init(): Promise<void> {
    return this.enabled ? this.apply(true) : Promise.resolve();
  }

  /** The user's toggle: persisted, then applied. */
  setEnabled(on: boolean): Promise<void> {
    this.enabled = on;
    this.writeSettings({ enabled: on });
    return this.apply(on);
  }

  private apply(on: boolean): Promise<void> {
    const next = this.chain.then(() => (on ? this.start() : this.stop()));
    this.chain = next.catch(() => {});
    return next;
  }

  startPairing(scope: LanScope = 'phone'): LanPairing {
    if (!this.server) throw new Error('turn on phone access first');
    this.pairing.start(scope);
    return this.currentPairing()!;
  }

  revoke(id: string) {
    const d = this.devices.revoke(id);
    this.lanApp.endDevice(id);
    return d;
  }

  status(): LanStatus {
    const listening = this.server != null;
    return {
      enabled: this.enabled,
      listening,
      url: listening ? this.url() : null,
      host: listening ? this.host : null,
      port: this.port,
      tls: listening && this.tls != null,
      fingerprint: listening ? (this.tls?.fingerprint ?? null) : null,
      error: this.error,
      pairing: this.currentPairing(),
      devices: this.devices.list(),
      allowlist: LAN_ALLOWLIST.map((r) => `${r.method} ${r.path}`),
      remote: {
        host: listening && this.via !== 'lan' ? this.host : null,
        hostnames: this.hostnames,
      },
    };
  }

  private url(host = this.host) {
    return `${this.tls ? 'https' : 'http'}://${host}:${this.port}`;
  }

  private currentPairing(): LanPairing | null {
    const p = this.pairing.current();
    if (!p || !this.server) return null;
    // The scheme follows the code's scope (the Mac app for `full`, the iPhone app for `phone`); `name` is this server's.
    const link = pairLink({
      scope: p.scope,
      url: this.url(linkHost(this.host!, this.via, this.hostnames)),
      code: p.code,
      fingerprint: this.tls?.fingerprint,
      name: serverIdentity().name,
      serverId: serverIdentity().id,
    });
    return { code: p.code, expiresAt: p.expiresAt, link, scope: p.scope };
  }

  private async start() {
    await this.stop();
    this.error = null;
    this.port = lanPort();
    this.hostnames = remoteHostnames();
    const bind = detectBindHost();
    this.host = bind?.host ?? null;
    this.via = bind?.via ?? null;
    if (!this.host) {
      const env = process.env;
      this.error = env.SHEPHRD_REMOTE_HOST?.trim()
        ? `SHEPHRD_REMOTE_HOST=${env.SHEPHRD_REMOTE_HOST} is not an address of this machine`
        : env.SHEPHRD_LAN_HOST?.trim()
          ? `SHEPHRD_LAN_HOST=${env.SHEPHRD_LAN_HOST} is not an address of this Mac`
          : 'no Wi-Fi, Ethernet or Tailscale IPv4 address found';
      return;
    }
    if (this.port === this.localPort || this.port === 3000) {
      this.error = `port ${this.port} is reserved; set SHEPHRD_LAN_PORT`;
      return;
    }
    this.tls = await ensureCert(this.dir);
    const server = this.tls
      ? https.createServer({ key: this.tls.key, cert: this.tls.cert }, this.lanApp.app)
      : http.createServer(this.lanApp.app);
    await new Promise<void>((resolve) => {
      server.once('error', (err) => {
        this.error = `couldn't listen on ${this.host}:${this.port}: ${(err as Error).message}`;
        resolve();
      });
      server.listen(this.port, this.host!, () => {
        this.server = server;
        const marked = noteEndpoint(this.dir, { url: this.url(), fingerprint: this.tls?.fingerprint ?? null }, this.devices);
        if (marked) console.log(`[shephrd] phone access: the address or certificate changed; ${marked} phone(s) need to re-pair`);
        console.log(`[shephrd] phone access on ${this.url()} (paired devices only)`);
        resolve();
      });
    });
  }

  private async stop() {
    const server = this.server;
    this.server = null;
    this.pairing.cancel();
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    console.log('[shephrd] phone access off');
  }

  private readSettings(): { enabled?: boolean } {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.dir, 'settings.json'), 'utf8'));
    } catch {
      return {};
    }
  }

  private writeSettings(s: { enabled: boolean }) {
    fs.writeFileSync(path.join(this.dir, 'settings.json'), JSON.stringify(s, null, 2) + '\n', { mode: 0o600 });
  }
}
