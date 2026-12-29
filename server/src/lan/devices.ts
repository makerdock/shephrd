import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { LanDevice, LanScope } from '@shephrd/shared';
import type { ApnsEnvironment } from '../notify/apns.ts';

/**
 * Paired phones and their bearer tokens. A token is `<deviceId>.<secret>`; only sha256(secret) is stored, and it is
 * compared with `timingSafeEqual`, so neither a database leak nor response timing gives a usable token away.
 * A token is a sliding pairing: every request that gets through pushes `expires_at` out to `now + ttl` (90 days of
 * idleness by default, `SHEPHRD_LAN_TOKEN_DAYS` to change it), so a device in use never lapses and an abandoned one does.
 * The push is throttled (`SLIDE_MIN_MS`) so a polling client doesn't write on every request. A token can also be revoked
 * from the Mac. A lapsed or revoked token is final (pair again): `verify` checks both before it extends anything.
 * Rows revoked or lapsed for `SWEEP_AFTER_MS` are deleted (`sweep`).
 *
 * Each device has a scope (`lan/app.ts` enforces it): `phone`, the narrow allowlist, or `full`, every `/api` route but a
 * short denylist, for a Mac driving a remote server. Both scopes slide the same window. Rows from before scopes existed
 * read as `phone`.
 */

/** How long a device may sit idle before its token lapses. */
export const IDLE_TTL_MS = 90 * 24 * 60 * 60_000;
/** `expires_at` only moves when the new value is at least this much later, so a busy device writes about once an hour. */
export const SLIDE_MIN_MS = 60 * 60_000;
/** A revoked or lapsed row is deleted this long after it ended. */
export const SWEEP_AFTER_MS = 30 * 24 * 60 * 60_000;
/** `lastSeenAt` is written at most this often per device, so a polling phone doesn't write on every request. */
const SEEN_WRITE_MS = 60_000;

type Row = {
  id: string;
  name: string;
  token_hash: string;
  created_at: number;
  last_seen_at: number | null;
  expires_at: number;
  revoked_at: number | null;
  scope: string;
  push_token: string | null;
  push_env: string | null;
  push_muted: number | null;
  needs_repair_at: number | null;
};

/** A device that should get pushes: paired, not revoked or expired, registered, not muted. */
export type PushTarget = { deviceId: string; token: string; environment: ApnsEnvironment };

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest();

export function tokenTtlMs(): number {
  const days = Number(process.env.SHEPHRD_LAN_TOKEN_DAYS);
  return Number.isFinite(days) && days > 0 ? days * 24 * 60 * 60_000 : IDLE_TTL_MS;
}

export class LanDevices {
  private db: DatabaseSync;
  private now: () => number;
  private ttlMs: number;
  private fullTtlMs: number;
  private slideMinMs: number;

  constructor(db: DatabaseSync, opts: { now?: () => number; ttlMs?: number; fullTtlMs?: number; slideMinMs?: number } = {}) {
    this.db = db;
    this.now = opts.now ?? Date.now;
    this.ttlMs = opts.ttlMs ?? tokenTtlMs();
    this.fullTtlMs = opts.fullTtlMs ?? this.ttlMs;
    this.slideMinMs = opts.slideMinMs ?? SLIDE_MIN_MS;
    db.exec(`CREATE TABLE IF NOT EXISTS lan_devices (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER,
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER,
      scope TEXT NOT NULL DEFAULT 'phone'
    )`);
    const cols = new Set((db.prepare(`PRAGMA table_info(lan_devices)`).all() as unknown as { name: string }[]).map((c) => c.name));
    // Databases made before scopes: add the column once; every existing row becomes a phone.
    if (!cols.has('scope')) db.exec(`ALTER TABLE lan_devices ADD COLUMN scope TEXT NOT NULL DEFAULT 'phone'`);
    // Push notifications (notify/): the APNs token the phone registered and its mute switch. Added to older tables.
    if (!cols.has('push_token')) db.exec(`ALTER TABLE lan_devices ADD COLUMN push_token TEXT`);
    if (!cols.has('push_env')) db.exec(`ALTER TABLE lan_devices ADD COLUMN push_env TEXT`);
    if (!cols.has('push_muted')) db.exec(`ALTER TABLE lan_devices ADD COLUMN push_muted INTEGER NOT NULL DEFAULT 0`);
    // The server's address or certificate changed under this phone (`markNeedsRepair`).
    if (!cols.has('needs_repair_at')) db.exec(`ALTER TABLE lan_devices ADD COLUMN needs_repair_at INTEGER`);
    this.sweep();
  }

  /** Deletes rows that were revoked, or lapsed, `SWEEP_AFTER_MS` ago or earlier. Returns how many. */
  sweep(): number {
    const cutoff = this.now() - SWEEP_AFTER_MS;
    const r = this.db.prepare(`DELETE FROM lan_devices WHERE (revoked_at IS NOT NULL AND revoked_at <= ?) OR expires_at <= ?`).run(cutoff, cutoff);
    return Number(r.changes);
  }

  /** A new device and its token. The token is returned once and never stored. */
  issue(name: string, scope: LanScope = 'phone'): { device: LanDevice; token: string } {
    const id = crypto.randomBytes(8).toString('hex');
    const secret = crypto.randomBytes(32).toString('base64url');
    const at = this.now();
    const clean = name.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 64) || (scope === 'full' ? 'Mac' : 'Phone');
    const ttl = scope === 'full' ? this.fullTtlMs : this.ttlMs;
    this.db
      .prepare(`INSERT INTO lan_devices (id, name, token_hash, created_at, expires_at, scope) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, clean, sha256(secret).toString('hex'), at, at + ttl, scope);
    return { device: this.get(id)!, token: `${id}.${secret}` };
  }

  /** The device a bearer token belongs to, or null when it is malformed, unknown, revoked or expired. */
  verify(token: string): LanDevice | null {
    const dot = token.indexOf('.');
    if (dot <= 0) return null;
    const id = token.slice(0, dot);
    const secret = token.slice(dot + 1);
    if (!/^[0-9a-f]{16}$/.test(id) || !secret) return null;
    const row = this.row(id);
    // Hash first either way so an unknown id costs the same as a wrong secret.
    const given = sha256(secret);
    const stored = row ? Buffer.from(row.token_hash, 'hex') : crypto.randomBytes(32);
    const match = crypto.timingSafeEqual(given, stored);
    if (!row || !match) return null;
    const at = this.now();
    if (row.revoked_at != null || at >= row.expires_at) return null;
    // A phone that got through (it was pointed at the new address, say) no longer needs re-pairing.
    if (row.needs_repair_at != null) {
      this.db.prepare(`UPDATE lan_devices SET needs_repair_at = NULL WHERE id = ?`).run(id);
      row.needs_repair_at = null;
    }
    // Sliding pairing: a valid device that got through is good for a full idle window from now. Only after the checks
    // above (a revoked or lapsed row never gets here) and only when it would move by `slideMinMs` or more.
    const next = at + (row.scope === 'full' ? this.fullTtlMs : this.ttlMs);
    if (next - row.expires_at >= this.slideMinMs) {
      this.db.prepare(`UPDATE lan_devices SET expires_at = ? WHERE id = ?`).run(next, id);
      row.expires_at = next;
    }
    if (row.last_seen_at == null || at - row.last_seen_at >= SEEN_WRITE_MS) {
      this.db.prepare(`UPDATE lan_devices SET last_seen_at = ? WHERE id = ?`).run(at, id);
      row.last_seen_at = at;
    }
    return toDevice(row);
  }

  revoke(id: string): LanDevice | null {
    const row = this.row(id);
    if (!row) return null;
    if (row.revoked_at == null) this.db.prepare(`UPDATE lan_devices SET revoked_at = ? WHERE id = ?`).run(this.now(), id);
    return this.get(id);
  }

  /**
   * The server's address or certificate changed: every live phone paired before now has to pair again. Returns how many
   * were marked; one already marked keeps its first time, so a second change doesn't count it again.
   */
  markNeedsRepair(): number {
    const at = this.now();
    const r = this.db
      .prepare(`UPDATE lan_devices SET needs_repair_at = ? WHERE scope = 'phone' AND revoked_at IS NULL AND expires_at > ? AND needs_repair_at IS NULL`)
      .run(at, at);
    return Number(r.changes);
  }

  get(id: string): LanDevice | null {
    const row = this.row(id);
    return row ? toDevice(row) : null;
  }

  list(): LanDevice[] {
    const rows = this.db.prepare(`SELECT * FROM lan_devices ORDER BY created_at DESC`).all() as unknown as Row[];
    return rows.map(toDevice);
  }

  /** Changes only what is given: `token: null` forgets the token. */
  setPush(id: string, p: { token?: string | null; environment?: ApnsEnvironment; muted?: boolean }): void {
    if (p.token !== undefined) {
      // A token belongs to one phone: if another (older) pairing of the same phone had it, it stops getting pushes.
      if (p.token) this.db.prepare(`UPDATE lan_devices SET push_token = NULL WHERE push_token = ? AND id != ?`).run(p.token, id);
      this.db.prepare(`UPDATE lan_devices SET push_token = ? WHERE id = ?`).run(p.token, id);
    }
    if (p.environment !== undefined) this.db.prepare(`UPDATE lan_devices SET push_env = ? WHERE id = ?`).run(p.environment, id);
    if (p.muted !== undefined) this.db.prepare(`UPDATE lan_devices SET push_muted = ? WHERE id = ?`).run(p.muted ? 1 : 0, id);
  }

  push(id: string): { registered: boolean; muted: boolean } {
    const row = this.row(id);
    return { registered: !!row?.push_token, muted: !!row?.push_muted };
  }

  /** Every device a push goes to now. */
  pushTargets(): PushTarget[] {
    const at = this.now();
    const rows = this.db
      .prepare(`SELECT * FROM lan_devices WHERE push_token IS NOT NULL AND push_muted = 0 AND revoked_at IS NULL AND expires_at > ?`)
      .all(at) as unknown as Row[];
    return rows.map((r) => ({ deviceId: r.id, token: r.push_token!, environment: r.push_env === 'sandbox' ? 'sandbox' : 'production' }));
  }

  private row(id: string): Row | undefined {
    return this.db.prepare(`SELECT * FROM lan_devices WHERE id = ?`).get(id) as unknown as Row | undefined;
  }
}

function toDevice(r: Row): LanDevice {
  return {
    id: r.id,
    name: r.name,
    createdAt: r.created_at,
    lastSeenAt: r.last_seen_at,
    expiresAt: r.expires_at,
    revokedAt: r.revoked_at,
    // Anything but an explicit 'full' is a phone: the narrow scope is the safe reading of an odd value.
    scope: r.scope === 'full' ? 'full' : 'phone',
    ...(r.needs_repair_at != null ? { needsRepairAt: r.needs_repair_at } : {}),
  };
}
