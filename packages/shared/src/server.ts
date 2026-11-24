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
  /** The root `package.json` version of this checkout. */
  version: string;
  /** `herdr --version` (e.g. `0.9.5`), null when herdr is missing or didn't answer in time. */
  herdrVersion: string | null;
}
