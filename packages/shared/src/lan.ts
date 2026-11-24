/**
 * Phone access over the same Wi-Fi (the "LAN listener"). Off by default. When it is on, the server opens a second,
 * narrow listener on the Mac's LAN IP (default port 4849, TLS with a self-signed certificate pinned through the
 * pairing link) that answers only an allowlist of routes, and only with `Authorization: Bearer <token>`.
 * The localhost listener (127.0.0.1:4848) and its guard are unchanged. See docs/API.md "Phone access (LAN)".
 */

/** A paired phone. Only a hash of its token is stored. */
export interface LanDevice {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number | null;
  /** The token stops working at this time. */
  expiresAt: number;
  /** Set when revoked from the Mac; a revoked device never comes back (pair again). */
  revokedAt: number | null;
}

/** The pairing secret the Mac shows (as a QR code and as text). Single use; expires after 5 minutes. */
export interface LanPairing {
  /** 10 Crockford base32 characters, shown as `ABCDE-FGHJK`. Case, dashes and spaces are ignored when typed. */
  code: string;
  expiresAt: number;
  /** `shephrd-mobile://pair?url=<LAN URL>&code=<code>&fp=<sha-256 of the cert, hex>`: what the QR code holds. */
  link: string;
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
  expiresAt: number;
}

/** `GET /api/lan/me` on the LAN listener: the calling device. */
export interface LanMe {
  deviceId: string;
  name: string;
  expiresAt: number;
}
