/**
 * `GET /api/server`: which Shephrd server this is. Served on localhost and to both LAN scopes, and returned in
 * `LanPairResponse.server`, so a client that holds several connections (the Mac, the iPhone) can tell servers apart
 * and keep one connection when the box's address changes. Code: `server/src/server-info.ts`.
 */
export interface ServerInfo {
  /** A random UUID made once and kept in `<dataDir>/server-id`: stable across restarts and IP changes. */
  id: string;
  /** `SHEPHRD_SERVER_NAME`, else the hostname. What the apps show for this connection. */
  name: string;
  /** The machine's hostname (`os.hostname()`). */
  hostname: string;
  /** `process.platform`: `darwin` on a Mac, `linux` on a VPS. */
  os: string;
  /** The root `package.json` version plus git build metadata, `0.1.0+1312.abc1234` (commit count, short SHA); the plain version without usable git. */
  version: string;
  /** `herdr --version` (e.g. `0.9.5`), null when herdr is missing or didn't answer in time. */
  herdrVersion: string | null;
  /** What it works with; absent on a server from before API levels. */
  api?: ApiCompat;
  /** Hash of /etc/machine-id (else the hostname): two servers with the same `hostId` run on one host. Absent on an older server. */
  hostId?: string;
  /** Set when another Shephrd server is running on this host (server/src/host-servers.ts); a warning only, never a refusal. */
  hostWarning?: string;
}

/**
 * How a client tells a server it can't work with from one that is merely a few commits behind (docs/API.md "API level").
 * Raise `level` with a server change the Mac app then requires (and the app's `AppCompat.minServer` with it); raise
 * `minApp` with one that breaks apps below it (and the app's `AppCompat.level` with it). Anything else changes neither.
 */
export interface ApiCompat {
  /** What this server offers. */
  level: number;
  /** The oldest app level it still works with. */
  minApp: number;
}
