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
import type { LanPairing, LanStatus } from '@shephrd/shared';
import { createLanApp, LAN_ALLOWLIST, type LanApp } from './app.ts';
import { LanDevices } from './devices.ts';
import { Pairing } from './pairing.ts';

/**
 * Phone access over the same Wi-Fi: the opt-in LAN listener's lifecycle. Off unless the user turns it on (Mac app →
 * Settings → Phone, persisted in `<dir>/settings.json`) or `SHEPHRD_LAN=1`. It binds to one LAN IPv4 address (never
 * 0.0.0.0, never loopback), on `SHEPHRD_LAN_PORT` (4849), with TLS from a self-signed certificate made once with the
 * system `openssl`; the pairing link carries the certificate's SHA-256 so the phone pins it. Without openssl it falls
 * back to plain HTTP and says so (`tls: false`).
 */

const run = promisify(execFile);
const PRIVATE_V4 = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

/** The Mac's Wi-Fi/Ethernet IPv4 address: `SHEPHRD_LAN_HOST`, else en0, else the first private non-internal one. */
export function detectLanHost(env = process.env, ifaces = os.networkInterfaces()): string | null {
  const wanted = env.SHEPHRD_LAN_HOST?.trim();
  const all = Object.entries(ifaces).flatMap(([name, list]) =>
    (list ?? []).filter((i) => i.family === 'IPv4' && !i.internal).map((i) => ({ name, address: i.address })),
  );
  if (wanted) return all.some((i) => i.address === wanted) ? wanted : null;
  const priv = all.filter((i) => PRIVATE_V4.test(i.address));
  return (priv.find((i) => i.name === 'en0') ?? priv[0])?.address ?? null;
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
      await run('/usr/bin/openssl', [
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
  private port = lanPort();
  private error: string | null = null;
  private enabled: boolean;
  /** Serializes start/stop so a quick on-off-on can't leave two listeners. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(opts: { api: RequestHandler; db: DatabaseSync; dir: string; localPort: number; pushConfigured?: () => boolean }) {
    this.dir = opts.dir;
    this.localPort = opts.localPort;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.devices = new LanDevices(opts.db);
    this.lanApp = createLanApp({ api: opts.api, devices: this.devices, pairing: this.pairing, host: () => (this.server ? this.host : null), pushConfigured: opts.pushConfigured });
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

  startPairing(): LanPairing {
    if (!this.server) throw new Error('turn on phone access first');
    this.pairing.start();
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
    };
  }

  private url() {
    return `${this.tls ? 'https' : 'http'}://${this.host}:${this.port}`;
  }

  private currentPairing(): LanPairing | null {
    const p = this.pairing.current();
    if (!p || !this.server) return null;
    const q = new URLSearchParams({ url: this.url(), code: p.code });
    if (this.tls) q.set('fp', this.tls.fingerprint);
    return { code: p.code, expiresAt: p.expiresAt, link: `shephrd-mobile://pair?${q}` };
  }

  private async start() {
    await this.stop();
    this.error = null;
    this.port = lanPort();
    this.host = detectLanHost();
    if (!this.host) {
      this.error = process.env.SHEPHRD_LAN_HOST
        ? `SHEPHRD_LAN_HOST=${process.env.SHEPHRD_LAN_HOST} is not an address of this Mac`
        : 'no Wi-Fi or Ethernet IPv4 address found';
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
