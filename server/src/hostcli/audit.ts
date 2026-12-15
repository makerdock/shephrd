/**
 * The host_cli audit log: one JSON line per call under the data dir (`host-cli-audit.jsonl`, mode 600): who asked, what,
 * how it was decided, how it ended. Args are written redacted. Appending never fails a call (best effort), and the file
 * is rotated to `.1` past 2 MB so it stays small.
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { redact } from '../redact.ts';

export interface AuditEntry {
  ts: number;
  session: string;
  sessionId: string | null;
  paneId: string;
  workspaceId: string;
  tool: string;
  args: string[];
  /** `allow` ran at once, `approve` asked first, `deny` refused (and why), `limit` the rate limit. */
  verdict: 'allow' | 'approve' | 'deny' | 'limit';
  /** Who said yes to a mutation: `user` or `workspace-agent`; null for reads and refusals. */
  approvedBy: string | null;
  /** The user (or agent) said no, or nobody answered in time. */
  declined?: string;
  exitCode: number | null;
  timedOut?: boolean;
  durationMs: number;
  reason?: string;
}

export const auditFile = () => path.join(config.dataDir, 'host-cli-audit.jsonl');
const ROTATE_BYTES = 2 * 1024 * 1024;

export function writeAudit(e: AuditEntry, file = auditFile()): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      if (fs.statSync(file).size > ROTATE_BYTES) fs.renameSync(file, `${file}.1`);
    } catch {
      // no file yet
    }
    fs.appendFileSync(file, `${redact(JSON.stringify({ ...e, args: e.args.map((a) => redact(a)) }))}\n`, { mode: 0o600 });
  } catch {
    // never fail a call over its log
  }
}

/** The newest `limit` entries, newest first. */
export function readAudit(limit = 100, file = auditFile()): AuditEntry[] {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out: AuditEntry[] = [];
  for (const line of text.split('\n').reverse()) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line) as AuditEntry);
    } catch {
      // a torn line
    }
    if (out.length >= limit) break;
  }
  return out;
}
