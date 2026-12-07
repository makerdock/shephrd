// Dev mode: the server's own log, read by the Mac app's Dev screen (`GET /api/dev/logs`).

export type DevLogLevel = 'debug' | 'info' | 'warn' | 'error';

/** One server log line, already redacted (server/src/devlog). `seq` only grows, so a tail asks for `since=<last seq>`. */
export interface DevLogEntry {
  seq: number;
  /** ms epoch on the server. */
  ts: number;
  level: DevLogLevel;
  /** The line (one `console.*` call), redacted and cut at 2000 characters. */
  text: string;
  /** The `X-Request-Id` of the HTTP request that was being served when it was logged, when there was one. */
  requestId?: string;
}

/** `GET /api/dev/logs?since=&limit=&level=&q=&requestId=` → entries after `since` (oldest first), and where to resume. */
export interface DevLogPage {
  entries: DevLogEntry[];
  /** The newest `seq` the server has (pass it as `since` next time). */
  next: number;
  /** True when the buffer already dropped lines after `since` (the tail fell behind). */
  gap: boolean;
}
