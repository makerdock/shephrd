import crypto from 'node:crypto';
import fs from 'node:fs';
import http2 from 'node:http2';
import path from 'node:path';
import { config } from '../config.ts';

/**
 * Apple Push Notification service, token-based: an APNs auth key (`.p8`, made at developer.apple.com → Keys with
 * "Apple Push Notifications service" ticked; not the App Store Connect API key) signs a short ES256 JWT, and each push
 * is one HTTP/2 POST to `/3/device/<token>`.
 *
 * Where the key is: `<dataDir>/apns.json` `{ "keyPath": "/abs/AuthKey_XXXX.p8", "keyId": "XXXX", "teamId": "YYYY" }`
 * (optional `"topic"`, the app's bundle id, default `app.shephrd.mobile`), or the env vars `SHEPHRD_APNS_KEY_PATH`,
 * `SHEPHRD_APNS_KEY_ID`, `SHEPHRD_APNS_TEAM_ID`, `SHEPHRD_APNS_TOPIC`. Never in the repo. The key's contents are read
 * only to sign, and never logged.
 */

export type ApnsEnvironment = 'sandbox' | 'production';
export type ApnsConfig = { keyPath: string; keyId: string; teamId: string; topic: string };
export type ApnsResult = { ok: boolean; status: number; reason: string | null };

const HOSTS: Record<ApnsEnvironment, string> = {
  sandbox: 'https://api.sandbox.push.apple.com',
  production: 'https://api.push.apple.com',
};
/** APNs refuses a token older than an hour and throttles one refreshed more than every 20 minutes. */
const JWT_TTL_MS = 45 * 60_000;
const DEFAULT_TOPIC = 'app.shephrd.mobile';

export function apnsConfig(env = process.env, dataDir = config.dataDir): ApnsConfig | null {
  let file: Partial<ApnsConfig> = {};
  try {
    file = JSON.parse(fs.readFileSync(path.join(dataDir, 'apns.json'), 'utf8')) as Partial<ApnsConfig>;
  } catch {}
  const keyPath = env.SHEPHRD_APNS_KEY_PATH || file.keyPath;
  const keyId = env.SHEPHRD_APNS_KEY_ID || file.keyId;
  const teamId = env.SHEPHRD_APNS_TEAM_ID || file.teamId;
  const topic = env.SHEPHRD_APNS_TOPIC || file.topic || DEFAULT_TOPIC;
  if (!keyPath || !keyId || !teamId) return null;
  return { keyPath: keyPath.replace(/^~(?=\/)/, process.env.HOME ?? '~'), keyId, teamId, topic };
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/** The provider token: `{alg: ES256, kid}.{iss: teamId, iat}`, signed with the .p8 key (raw r||s, as JWS wants). */
export function providerToken(cfg: Pick<ApnsConfig, 'keyId' | 'teamId'>, key: crypto.KeyObject, nowMs: number): string {
  const head = b64url(JSON.stringify({ alg: 'ES256', kid: cfg.keyId }));
  const claims = b64url(JSON.stringify({ iss: cfg.teamId, iat: Math.floor(nowMs / 1000) }));
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${claims}`), { key, dsaEncoding: 'ieee-p1363' });
  return `${head}.${claims}.${b64url(sig)}`;
}

/** APNs `apns-collapse-id` is at most 64 bytes; longer card ids (a PR URL) are hashed. */
export function collapseId(cardId: string): string {
  return Buffer.byteLength(cardId) <= 64 ? cardId : crypto.createHash('sha256').update(cardId).digest('hex');
}

export class Apns {
  private sessions = new Map<ApnsEnvironment, http2.ClientHttp2Session>();
  private jwt: { value: string; at: number; keyId: string } | null = null;
  private readConfig: () => ApnsConfig | null;
  private now: () => number;

  constructor(opts: { config?: () => ApnsConfig | null; now?: () => number } = {}) {
    this.readConfig = opts.config ?? (() => apnsConfig());
    this.now = opts.now ?? Date.now;
  }

  configured(): boolean {
    const c = this.readConfig();
    return !!c && fs.existsSync(c.keyPath);
  }

  private token(cfg: ApnsConfig): string {
    const at = this.now();
    if (this.jwt && this.jwt.keyId === cfg.keyId && at - this.jwt.at < JWT_TTL_MS) return this.jwt.value;
    const key = crypto.createPrivateKey(fs.readFileSync(cfg.keyPath, 'utf8'));
    this.jwt = { value: providerToken(cfg, key, at), at, keyId: cfg.keyId };
    return this.jwt.value;
  }

  private session(env: ApnsEnvironment): http2.ClientHttp2Session {
    const open = this.sessions.get(env);
    if (open && !open.closed && !open.destroyed) return open;
    const s = http2.connect(HOSTS[env]);
    s.on('error', () => s.destroy());
    s.on('goaway', () => s.close());
    s.on('close', () => {
      if (this.sessions.get(env) === s) this.sessions.delete(env);
    });
    // An idle connection doesn't keep the server alive.
    s.unref();
    this.sessions.set(env, s);
    return s;
  }

  /** One push. Never throws: a failure comes back as `{ok: false}` with APNs' `reason` (`BadDeviceToken`, …). */
  async send(deviceToken: string, env: ApnsEnvironment, payload: object, opts: { collapseId?: string } = {}): Promise<ApnsResult> {
    const cfg = this.readConfig();
    if (!cfg) return { ok: false, status: 0, reason: 'not configured' };
    let jwt: string;
    try {
      jwt = this.token(cfg);
    } catch (err) {
      // The message only: never the key.
      return { ok: false, status: 0, reason: `key unreadable (${(err as NodeJS.ErrnoException).code ?? 'invalid key'})` };
    }
    const body = JSON.stringify(payload);
    return new Promise<ApnsResult>((resolve) => {
      let req: http2.ClientHttp2Stream;
      try {
        req = this.session(env).request({
          ':method': 'POST',
          ':path': `/3/device/${deviceToken}`,
          authorization: `bearer ${jwt}`,
          'apns-topic': cfg.topic,
          'apns-push-type': 'alert',
          'apns-priority': '10',
          ...(opts.collapseId ? { 'apns-collapse-id': opts.collapseId } : {}),
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        });
      } catch (err) {
        return resolve({ ok: false, status: 0, reason: (err as Error).message });
      }
      let status = 0;
      let text = '';
      const timer = setTimeout(() => req.close(http2.constants.NGHTTP2_CANCEL), 15_000);
      req.setEncoding('utf8');
      req.on('response', (h) => (status = Number(h[':status'] ?? 0)));
      req.on('data', (c: string) => (text += c));
      req.on('error', (err) => {
        clearTimeout(timer);
        resolve({ ok: false, status, reason: err.message });
      });
      req.on('close', () => {
        clearTimeout(timer);
        let reason: string | null = null;
        try {
          reason = text ? ((JSON.parse(text) as { reason?: string }).reason ?? null) : null;
        } catch {}
        // A refused provider token (expired, wrong key) is made again on the next push.
        if (status === 403) this.jwt = null;
        resolve({ ok: status === 200, status, reason: status === 200 ? null : (reason ?? (status ? `HTTP ${status}` : 'no response')) });
      });
      req.end(body);
    });
  }
}

/** The token can never work again: forget it. */
export function deadToken(r: ApnsResult): boolean {
  return r.status === 410 || r.reason === 'BadDeviceToken' || r.reason === 'Unregistered' || r.reason === 'DeviceTokenNotForTopic';
}
