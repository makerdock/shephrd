import { execFile } from 'node:child_process';
import { redactPersonal } from '../../redact.ts';
import { signatureOf } from '../fingerprint.ts';
import type { AdapterQuery, ScanContext, ScanResult, Signal, SourceAdapter } from './types.ts';

/**
 * Shephrd's own prod journal: `journalctl -u shephrd` (the SYSTEM unit, never `--user`; prod runs as a system unit),
 * read incrementally by journald cursor. Error-level entries and error-looking lines (Node's `console.error` lands in
 * the journal at info priority) are grouped by their normalised signature, with the stack's top frame.
 *
 * The journal is untrusted text: every excerpt is redacted and length-capped here, before it can reach the store.
 */

/** Runs `journalctl` with these args and returns stdout. The seam tests replace with a recorded fake. */
export type JournalRunner = (args: string[]) => Promise<string>;

export const runJournalctl: JournalRunner = (args) =>
  new Promise((resolve, reject) => {
    execFile('journalctl', args, { timeout: 20_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });

const FIRST_SCAN_LOOKBACK_MS = 15 * 60_000;
const MAX_ENTRIES = 5000;
const EXCERPT_CHARS = 400;
const MAX_EXCERPTS = 4;
const MAX_FRAMES = 12;

const ERROR_LINE = /\b(?:error|fatal|exception|unhandled|uncaught|panic|failed)\b|^\s*\w*Error:/i;
const CRASH_LINE = /\b(?:uncaught|unhandled\s?(?:rejection|exception)?|fatal|panic|segfault|sigsegv|sigabrt)\b|Main process exited, code=\w+, status=[1-9]|Failed with result/i;
const FRAME_LINE = /^\s+at\s|^\s+File "|^\s*\d+\s+\S+\s+0x[0-9a-f]+/;

interface Entry {
  MESSAGE?: string | number[];
  PRIORITY?: string;
  __CURSOR?: string;
  __REALTIME_TIMESTAMP?: string;
}

const messageOf = (e: Entry): string => (typeof e.MESSAGE === 'string' ? e.MESSAGE : Array.isArray(e.MESSAGE) ? Buffer.from(e.MESSAGE).toString('utf8') : '');

interface Group {
  head: string;
  frames: string[];
  crash: boolean;
}

/** An excerpt safe to store: redacted, then cut. Redaction runs first so a cut never splits a secret into something unmatched. */
const excerpt = (text: string) => redactPersonal(text).slice(0, EXCERPT_CHARS);

export function createJournalAdapter(run: JournalRunner = runJournalctl): SourceAdapter {
  return {
    kind: 'shephrd-journal',
    minIntervalMs: 60_000,
    defaultCadenceMs: 120_000,
    external: false,

    async query(q: AdapterQuery): Promise<string[]> {
      const args = ['-u', 'shephrd', '-o', 'cat', '--no-pager', '-q', '-n', String(MAX_ENTRIES), `--since=@${Math.floor((q.now - q.sinceMinutes * 60_000) / 1000)}`];
      const needle = q.query?.toLowerCase();
      const lines = (await run(args)).split('\n').filter((l) => l.trim() && (!needle || l.toLowerCase().includes(needle)));
      return lines.slice(-q.limit).map((l) => redactPersonal(l).slice(0, EXCERPT_CHARS));
    },

    async scan(ctx: ScanContext): Promise<ScanResult> {
      const args = ['-u', 'shephrd', '-o', 'json', '--no-pager', '-q', '-n', String(MAX_ENTRIES)];
      args.push(ctx.cursor ? `--after-cursor=${ctx.cursor}` : `--since=@${Math.floor((ctx.now - FIRST_SCAN_LOOKBACK_MS) / 1000)}`);
      const out = await run(args);

      let cursor = ctx.cursor;
      const groups: Group[] = [];
      let open: Group | null = null;
      let errorCount = 0;
      for (const line of out.split('\n')) {
        if (!line.trim()) continue;
        let e: Entry;
        try {
          e = JSON.parse(line) as Entry;
        } catch {
          continue;
        }
        if (typeof e.__CURSOR === 'string') cursor = e.__CURSOR;
        const priority = Number(e.PRIORITY ?? 6);
        for (const text of messageOf(e).split('\n')) {
          if (!text.trim()) continue;
          if (open && FRAME_LINE.test(text)) {
            if (open.frames.length < MAX_FRAMES) open.frames.push(text);
            continue;
          }
          if (priority <= 3 || ERROR_LINE.test(text)) {
            open = { head: text, frames: [], crash: CRASH_LINE.test(text) };
            groups.push(open);
            errorCount++;
          } else {
            open = null;
          }
        }
      }

      const bySig = new Map<string, Signal>();
      for (const g of groups) {
        const signature = signatureOf(g.head, g.frames);
        const sig = bySig.get(signature);
        if (sig) {
          sig.count++;
          sig.crash ||= g.crash;
          if (g.crash) sig.severity = 'high';
          continue;
        }
        bySig.set(signature, {
          kind: 'new-error-group',
          signature,
          severity: g.crash ? 'high' : 'medium',
          count: 1,
          crash: g.crash,
          evidence: [excerpt([g.head, ...g.frames.slice(0, 4)].join('\n'))],
        });
      }
      for (const sig of bySig.values()) sig.evidence = sig.evidence.slice(0, MAX_EXCERPTS);
      return { signals: [...bySig.values()], cursor, errorCount };
    },
  };
}

export const adapter: SourceAdapter = createJournalAdapter();
