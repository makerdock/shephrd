/**
 * Redact secrets already stored by Shephrd (store/purge-secrets.ts), then list which Claude Code transcripts hold any.
 *
 *   npm run purge:secrets -w @shephrd/server
 *
 * Prints counts only, never a match. Claude Code's transcripts (~/.claude/projects/**\/*.jsonl) are Claude Code's files:
 * they are scanned and reported (path + counts) but never modified. Counts are split into typed tokens (matched by
 * their own shape: sk-ant-…, ghp_…, AKIA…, a PEM key) and named values (FOO_TOKEN=…, --password …, Authorization: …),
 * which include code and docs that merely look like assignments.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { config } from '../src/config.ts';
import { db } from '../src/store/db.ts';
import { describePurge, purgeSecrets } from '../src/store/purge-secrets.ts';
import { TYPED_RULES, secretCounts } from '../src/redact.ts';

const counts = purgeSecrets(db, config.dataDir);
console.log(`Shephrd data (${config.dataDir}): ${describePurge(counts)}`);

interface FileCounts {
  anthropic: number;
  typed: number;
  named: number;
}

async function countFile(file: string): Promise<FileCounts> {
  const c: FileCounts = { anthropic: 0, typed: 0, named: 0 };
  const rl = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
  for await (const line of rl) {
    for (const [rule, n] of Object.entries(secretCounts(line))) {
      if (rule === 'anthropic') c.anthropic += n;
      if (TYPED_RULES.has(rule)) c.typed += n;
      else c.named += n;
    }
  }
  return c;
}

const root = path.join(os.homedir(), '.claude', 'projects');
const files: string[] = [];
const walk = (dir: string) => {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full);
    else if (ent.isFile() && ent.name.endsWith('.jsonl')) files.push(full);
  }
};
if (fs.existsSync(root)) walk(root);
const hits: [string, FileCounts][] = [];
const total: FileCounts = { anthropic: 0, typed: 0, named: 0 };
for (const f of files) {
  const c = await countFile(f);
  if (c.typed || c.named) hits.push([f, c]);
  total.anthropic += c.anthropic;
  total.typed += c.typed;
  total.named += c.named;
}
const typedFiles = hits.filter(([, c]) => c.typed).sort((a, b) => b[1].typed - a[1].typed);
console.log(`\nClaude Code transcripts (${root}, not modified): ${files.length} files`);
console.log(`  typed tokens: ${total.typed} (Anthropic ${total.anthropic}) in ${typedFiles.length} files`);
console.log(`  named values (FOO_TOKEN=…, --password …, Authorization: …; includes code that only looks like one): ${total.named} in ${hits.filter(([, c]) => c.named).length} files`);
console.log(`\nFiles with typed tokens (typed / of which Anthropic / named):`);
for (const [f, c] of typedFiles) console.log(`  ${c.typed}\t${c.anthropic}\t${c.named}\t${path.relative(root, f)}`);
