import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * docs/plans/prod-watch.md "Security" and "Verification", as a grep over the source: prod watch never reads `.env`
 * values, never calls a merge / deploy / revert API, and `server/src/http/guard.ts` is byte-identical to main's.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');

/** Every non-test prodwatch source file (this directory and adapters/), with comments blanked so prose can't trip a rule. */
function sources(): { file: string; code: string; raw: string }[] {
  const out: { file: string; code: string; raw: string }[] = [];
  for (const dir of [here, path.join(here, 'adapters')]) {
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.ts') || f.endsWith('.test.ts') || f === 'test-isolate.ts') continue;
      const raw = fs.readFileSync(path.join(dir, f), 'utf8');
      const code = raw.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
      out.push({ file: path.relative(here, path.join(dir, f)), code, raw });
    }
  }
  return out;
}

const hits = (files: ReturnType<typeof sources>, re: RegExp) => files.flatMap((f) => f.code.split('\n').map((l, i) => ({ f: f.file, i: i + 1, l })).filter((x) => re.test(x.l)).map((x) => `${x.f}:${x.i}: ${x.l.trim()}`));

test('the scan finds the prodwatch sources it is meant to check', () => {
  const names = sources().map((s) => s.file);
  for (const want of ['scanner.ts', 'detect.ts', 'pipeline.ts', 'issue.ts', 'adapter-kit.ts', 'adapters/vercel.ts', 'adapters/shephrd-journal.ts']) assert.ok(names.includes(want), want);
});

test('no prodwatch source reads a .env value', () => {
  const files = sources();
  // No env loader, and no process.env at all: tokens come from `keyValue(id)` (the secrets registry), never the process or a file.
  assert.deepEqual(hits(files, /\bdotenv\b|loadEnvFile|\bprocess\.env\b|\benvFile\b/), []);
  // A line that names `.env` (but not `.env.example`) must not also read a file.
  assert.deepEqual(hits(files, /(?=.*\.env(?!\.example))(?=.*(?:readFile|readSync|createReadStream|openSync|readdir|cp\(|copyFile))/), []);
  // The detector only ever reads `.env.example`, and says so in its own guard.
  const detect = files.find((f) => f.file === 'detect.ts')!;
  assert.match(detect.code, /base !== '\.env\.example'/);
});

test('no prodwatch source calls a merge, deploy, revert or other write API', () => {
  const files = sources();
  const forbidden = [
    /\bgh\b[^\n]*\b(?:merge|revert)\b/i,
    /['"`]pr['"`]\s*,\s*['"`](?:merge|close|revert|ready|edit)['"`]/,
    /pulls\/[^\n'"`]*\/merge|\/merge['"`]|mergePullRequest|merge_pull|PULLS?_MERGE/i,
    /\bgit\s+(?:revert|push|reset|merge|checkout)\b|['"`](?:revert|push)['"`]\s*[,\]]/,
    /rollback|redeploy|\bpromote\b|createDeployment|deployments\/[^\n'"`]*\/(?:cancel|promote|redeploy)/i,
    /method:\s*['"`](?:PUT|PATCH|DELETE)['"`]/,
    // A Composio tool slug that writes (the adapters only call read slugs; `isReadOnlySlug` already refuses these at run time).
    /['"`][A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:MERGE|REVERT|ROLLBACK|REDEPLOY|PROMOTE|DELETE|CREATE_A?_?DEPLOYMENT)\w*['"`]/,
  ];
  for (const re of forbidden) assert.deepEqual(hits(files, re), [], String(re));
  // The briefs say it out loud, to the agents that do the work.
  assert.match(files.find((f) => f.file === 'fix-brief.ts')!.raw, /Do NOT merge, deploy, revert/);
});

test('server/src/http/guard.ts is byte-identical to origin/main', (t) => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  let here: string;
  let main: string;
  try {
    here = git('hash-object', 'server/src/http/guard.ts');
    main = git('rev-parse', 'origin/main:server/src/http/guard.ts');
  } catch {
    t.skip('git or origin/main is not available');
    return;
  }
  assert.equal(here, main, 'server/src/http/guard.ts differs from origin/main: never loosen it');
});
