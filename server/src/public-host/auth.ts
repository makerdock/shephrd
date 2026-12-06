import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Request } from 'express';
import { keyValue, setKey } from '../secrets/registry.ts';

/**
 * The viewer gate of the public artifact host. One shared password (secrets registry key `public-host-password`,
 * Settings → Keys & secrets; made when unset). Typing it right gets a **viewer token**, an HMAC of the password under a
 * server-only secret: the page keeps it in localStorage and the server in a cookie, so every later artifact unlocks
 * for that browser, and changing the password invalidates every token. The token never reaches an artifact: pages run in
 * a sandboxed frame with an opaque origin (no localStorage, no cookie), and each page's files are fetched under a
 * **capability** in the URL (`/c/<cap>/<id>/…`), an HMAC of the artifact id and an expiry, because the sandbox sends no cookies.
 */

export const PASSWORD_KEY = 'public-host-password';
export const COOKIE = 'shephrd_viewer';
const CAP_TTL_MS = 24 * 60 * 60_000;

const sha = (v: string) => crypto.createHash('sha256').update(v).digest();

/** A new password: 16 characters in four groups, no look-alikes, ~80 bits. */
export function generatePassword(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(16);
  const chars = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
  return chars.match(/.{4}/g)!.join('-');
}

/** The password, made and saved when none is set. */
export async function ensurePassword(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const have = keyValue(PASSWORD_KEY, env);
  if (have) return have;
  const made = generatePassword();
  await setKey(PASSWORD_KEY, made, { env });
  return made;
}

export const currentPassword = (env: NodeJS.ProcessEnv = process.env): string | null => keyValue(PASSWORD_KEY, env);

export class ViewerAuth {
  private readonly secretFile: string;
  private secretValue: Buffer | null = null;
  private readonly password: () => string | null;
  private readonly now: () => number;

  constructor(opts: { dir: string; password?: () => string | null; now?: () => number }) {
    this.secretFile = path.join(opts.dir, 'secret');
    this.password = opts.password ?? (() => currentPassword());
    this.now = opts.now ?? Date.now;
  }

  private secret(): Buffer {
    if (this.secretValue) return this.secretValue;
    try {
      this.secretValue = Buffer.from(fs.readFileSync(this.secretFile, 'utf8').trim(), 'hex');
      if (this.secretValue.length === 32) return this.secretValue;
    } catch {
      // first use
    }
    this.secretValue = crypto.randomBytes(32);
    fs.mkdirSync(path.dirname(this.secretFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.secretFile, `${this.secretValue.toString('hex')}\n`, { mode: 0o600 });
    return this.secretValue;
  }

  private mac(label: string, value: string): string {
    return crypto.createHmac('sha256', this.secret()).update(`${label}:${value}`).digest('hex');
  }

  /** Whether `attempt` is the password (constant time over fixed-size digests). */
  checkPassword(attempt: unknown): boolean {
    const pw = this.password();
    if (!pw || typeof attempt !== 'string' || !attempt || attempt.length > 200) return false;
    return crypto.timingSafeEqual(sha(attempt.trim()), sha(pw));
  }

  /** The viewer token for the current password, or null while there is none. */
  token(): string | null {
    const pw = this.password();
    return pw ? this.mac('viewer', pw) : null;
  }

  checkToken(token: unknown): boolean {
    const want = this.token();
    if (!want || typeof token !== 'string' || token.length !== want.length) return false;
    return crypto.timingSafeEqual(Buffer.from(token), Buffer.from(want));
  }

  /** The token a request carries: the `X-Viewer-Token` header (the page's localStorage copy) or the cookie. */
  requestToken(req: Request): string | null {
    const header = req.headers['x-viewer-token'];
    if (typeof header === 'string' && header) return header;
    return cookies(req.headers.cookie)[COOKIE] ?? null;
  }

  authed(req: Request): boolean {
    return this.checkToken(this.requestToken(req));
  }

  /** A URL capability for one artifact's files, valid for a day. */
  cap(artifactId: string): string {
    const exp = this.now() + CAP_TTL_MS;
    return `${exp.toString(36)}.${this.mac('cap', `${artifactId}.${exp}`).slice(0, 32)}`;
  }

  checkCap(cap: string, artifactId: string): boolean {
    const [expRaw, sig] = cap.split('.');
    const exp = parseInt(expRaw ?? '', 36);
    if (!sig || !Number.isFinite(exp) || exp < this.now()) return false;
    const want = this.mac('cap', `${artifactId}.${exp}`).slice(0, 32);
    return sig.length === want.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want));
  }
}

export function cookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
