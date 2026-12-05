import fs from 'node:fs';
import path from 'node:path';

/** One line per registry state change: when, who, which skill, what, and its hash. Never file contents. */
export interface AuditLine {
  at: string;
  by: string;
  id: string;
  action: string;
  hash: string;
}

export function appendAudit(file: string, line: Omit<AuditLine, 'at'>, now: number = Date.now()): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body: AuditLine = { at: new Date(now).toISOString(), by: line.by, id: line.id, action: line.action, hash: line.hash };
  fs.appendFileSync(file, `${JSON.stringify(body)}\n`, { mode: 0o600 });
  // `mode` applies only when the file is created.
  fs.chmodSync(file, 0o600);
}

export function readAudit(file: string): AuditLine[] {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as AuditLine);
  } catch {
    return [];
  }
}
