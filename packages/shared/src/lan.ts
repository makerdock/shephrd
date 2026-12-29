import type { ServerInfo } from './server.ts';

/**
 * Phone access over the same Wi-Fi (the "LAN listener"). Off by default. When it is on, the server opens a second,
 * narrow listener on the Mac's LAN IP (default port 4849, TLS with a self-signed certificate pinned through the
 * pairing link) that answers only an allowlist of routes, and only with `Authorization: Bearer <token>`.
 * The localhost listener (127.0.0.1:4848) and its guard are unchanged. See docs/API.md "Phone access (LAN)".
 */

/**
 * What a device token may reach on the LAN listener. `phone`: the narrow allowlist (the iPhone app). `full`: every
 * `/api` route, the `/api/lan` management routes included, except a denylist (`PUT /api/lan`: a remote caller can't
 * switch off its own access); for a Mac driving a remote server. A token lapses after 90 idle days (every use slides it), and every full-scope
 * write is appended to `<dataDir>/remote-audit.jsonl`.
 */
export type LanScope = 'phone' | 'full';

/** A paired device (a phone, or a Mac with a full-scope token). Only a hash of its token is stored. */
export interface LanDevice {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number | null;
  /** The token lapses at this time if the device goes unused. Every request slides it to 90 days from then (at most hourly), so it only passes for a device nobody uses. */
  expiresAt: number;
  /** Set when revoked from the Mac; a revoked device never comes back (pair again). */
  revokedAt: number | null;
  /** Devices paired before scopes existed read as `phone`. */
  scope: LanScope;
  /** Set when the server's address or certificate changed after this phone paired: it must pair again (epoch ms). */
  needsRepairAt?: number;
}

/** The pairing secret the Mac shows (as a QR code and as text). Single use; expires after 5 minutes. */
export interface LanPairing {
  /** 10 Crockford base32 characters, shown as `ABCDE-FGHJK`. Case, dashes and spaces are ignored when typed. */
  code: string;
  expiresAt: number;
  /**
   * What the QR code holds: `shephrd-mobile://pair?url=<LAN URL>&code=<code>&fp=<sha-256 of the cert, hex>&name=<server
   * name>` for a `phone` code (the iPhone app), `shephrd://pair?…` with the same parameters for a `full` one (the Mac
   * app). `fp` is absent without TLS. Built by `server/src/lan/link.ts`.
   */
  link: string;
  /** The scope the code redeems into. */
  scope: LanScope;
}

/** `GET /api/lan` (localhost only): everything the Mac's Phone access settings show. */
export interface LanStatus {
  /** The user turned it on (persisted in `<dataDir>/lan/settings.json`, or `SHEPHRD_LAN=1`). */
  enabled: boolean;
  /** The listener is up. `enabled && !listening` means it failed: see `error`. */
  listening: boolean;
  /** `https://<lan ip>:<port>` (or `http://` when no certificate could be made), null while not listening. */
  url: string | null;
  host: string | null;
  port: number;
  tls: boolean;
  /** SHA-256 of the certificate (DER), lowercase hex; the phone pins it. Null without TLS. */
  fingerprint: string | null;
  error: string | null;
  /** The open pairing, if the user started one. */
  pairing: LanPairing | null;
  /** Paired devices, newest first, revoked and expired ones included. */
  devices: LanDevice[];
  /** Route patterns the LAN listener answers (`GET /api/state`, …), for the settings screen. */
  allowlist: string[];
  /** The remote-box side of the listener (a server reached over Tailscale). */
  remote: LanRemote;
}

/** `LanStatus.remote`: how a server on a remote box is reached. */
export interface LanRemote {
  /**
   * The bound address when it came from `SHEPHRD_REMOTE_HOST` or Tailscale auto-detection (100.64.0.0/10 on
   * `tailscale0`), not from the LAN; null on a Mac on Wi-Fi, and while not listening.
   */
  host: string | null;
  /** `SHEPHRD_REMOTE_HOSTNAMES` (e.g. the MagicDNS name): names that pass the Host check besides the bound IP. */
  hostnames: string[];
}

/** `PUT /api/lan` (localhost only). */
export interface LanSettingsRequest {
  enabled: boolean;
}

/**
 * `POST /api/lan/pairing`: open a pairing code (replacing any open one). `scope` defaults to `phone`. On localhost
 * either scope; over the LAN only a full-scope device can reach this route, and it may open either scope too.
 */
export interface LanPairingRequest {
  scope?: LanScope;
}

/** `POST /lan/pair` on the LAN listener: the only route that needs no token. */
export interface LanPairRequest {
  code: string;
  /** Shown in the Mac's device list ("Utkarsh's iPhone"). */
  deviceName: string;
}

export interface LanPairResponse {
  /** `<deviceId>.<secret>`: send as `Authorization: Bearer <token>`. Shown once; the server keeps only its hash. */
  token: string;
  deviceId: string;
  /** When this token lapses if unused (90 days from now, slid forward on every use). Clients must not predict expiry from it. */
  expiresAt: number;
  scope: LanScope;
  /** Which server the device just paired with (`GET /api/server`). */
  server: ServerInfo;
}

/** `GET /api/lan/me` on the LAN listener: the calling device. */
export interface LanMe {
  deviceId: string;
  name: string;
  /** The current lapse time, already slid by this request (at most hourly). */
  expiresAt: number;
  scope: LanScope;
  push?: LanPush;
}

/**
 * `POST /api/lan/push` on the LAN listener: the calling device's APNs registration and its mute switch. Each field is
 * optional and only what is sent changes; `token: null` forgets the token. Answers `LanPush`.
 */
export interface LanPushRequest {
  /** The APNs device token, hex. */
  token?: string | null;
  /** Which APNs gateway the token belongs to: `sandbox` for development-signed builds, `production` otherwise. */
  environment?: 'sandbox' | 'production';
  /** No pushes to this device while true. */
  muted?: boolean;
}

/** The calling device's push settings (`POST /api/lan/push`, and `LanMe.push`). */
export interface LanPush {
  registered: boolean;
  muted: boolean;
  /** The Mac has an APNs key configured (`<dataDir>/apns.json`); without one, nothing is pushed. */
  configured: boolean;
}
