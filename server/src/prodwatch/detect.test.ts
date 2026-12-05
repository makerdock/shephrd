import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { DataSourceKind } from '@shephrd/shared';
import {
  MAX_DEPTH, MAX_FILE_BYTES, detectSources, envNames, isForbiddenEnvFile, manifestSnapshot, realFs, rescanIfNeeded, resetRescanState,
  shouldRescan, syncDetectedSources, type DetectFs,
} from './detect.ts';
import { DETECT_THRESHOLD, SIGNATURES } from './signatures.ts';
import { getSourceByKind, listSources, setSourceStatus, upsertSource } from './store.ts';

const FIXTURES = path.join(import.meta.dirname, 'fixtures');
const tmps: string[] = [];

/** A copy of a fixture in a temp dir, plus extra files (the ones .gitignore keeps out of the repo: .env*, .vercel). */
function repo(fixture: string | null, extra: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prodwatch-detect-'));
  tmps.push(dir);
  if (fixture) fs.cpSync(path.join(FIXTURES, fixture), dir, { recursive: true });
  for (const [rel, text] of Object.entries(extra)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}
const kinds = (root: string, opts = {}) => detectSources(root, opts).map((d) => d.kind).sort();

afterEach(() => {
  for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  resetRescanState();
});

describe('detectSources: one fixture per kind', () => {
  const cases: [string, DataSourceKind, string, Record<string, string>?][] = [
    ['vercel', 'vercel', 'file: vercel.json'],
    ['vercel', 'vercel', 'file: .vercel/', { '.vercel/project.json': '{}' }],
    ['posthog', 'posthog', 'package.json: posthog-js'],
    ['posthog', 'posthog', '.env.example: POSTHOG_KEY', { '.env.example': 'POSTHOG_KEY=x\nNEXT_PUBLIC_POSTHOG_HOST=y' }],
    ['sentry', 'sentry', 'package.json: @sentry/nextjs'],
    ['datadog', 'datadog', 'package.json: dd-trace'],
    ['betterstack', 'betterstack', 'package.json: @logtail/node'],
    ['axiom', 'axiom', 'package.json: @axiomhq/js'],
    ['supabase', 'supabase', 'file: supabase/config.toml'],
    ['firebase-crashlytics', 'firebase-crashlytics', 'ios/Podfile: FirebaseCrashlytics'],
    ['cloudflare', 'cloudflare', 'file: wrangler.toml'],
    ['python-sentry', 'sentry', 'requirements.txt: sentry-sdk'],
    ['workflow-vercel', 'vercel', '.github/workflows/deploy.yml: npx vercel deploy', { '.env.example': 'VERCEL_ORG_ID=' }],
  ];
  for (const [fixture, kind, evidence, extra] of cases) {
    it(`${fixture} → ${kind} (${evidence})`, () => {
      const hit = detectSources(repo(fixture, extra)).find((d) => d.kind === kind);
      assert.ok(hit, `${kind} not detected`);
      assert.ok(hit.score >= DETECT_THRESHOLD);
      assert.ok(hit.evidence.some((e) => e === evidence || e.startsWith(evidence)), hit.evidence.join(' | '));
    });
  }

  it('appstore: Xcode project + Fastlane upload_to_testflight', () => {
    const hit = detectSources(repo('appstore')).find((d) => d.kind === 'appstore');
    assert.ok(hit);
    assert.ok(hit.evidence.includes('file: App.xcodeproj/'));
    assert.ok(hit.evidence.some((e) => e.startsWith('fastlane/Fastfile: ')));
  });

  it('an Xcode project alone is below the threshold', () => {
    const root = repo(null, { 'App.xcodeproj/project.pbxproj': '' });
    assert.deepEqual(kinds(root), []);
  });

  it('shephrd-journal: only for the Shephrd repo (layout or explicit option)', () => {
    assert.deepEqual(kinds(repo('shephrd-journal')), ['shephrd-journal']);
    assert.deepEqual(kinds(repo('shephrd-journal'), { shephrdRepo: false }), []);
    assert.deepEqual(kinds(repo('negative'), { shephrdRepo: true }), ['shephrd-journal']);
    assert.deepEqual(kinds(repo('negative')), []);
  });

  it('every kind has a signature that can reach the threshold', () => {
    for (const [kind, sig] of Object.entries(SIGNATURES)) {
      assert.ok(sig.signals.some((s) => s.weight >= DETECT_THRESHOLD), `${kind} has no STRONG signal`);
      assert.ok(sig.cadenceMs > 0);
    }
  });
});

describe('detectSources: thresholds and negatives', () => {
  it('a repo with no sources detects nothing', () => {
    assert.deepEqual(detectSources(repo('negative', { '.env.example': 'PORT=3000\nDATABASE_URL=x' })), []);
  });
  it('a lockfile-only mention (WEAK) is not enough; an env name alone (MEDIUM) is not either', () => {
    assert.deepEqual(kinds(repo('weak-only')), []);
    assert.deepEqual(kinds(repo(null, { '.env.example': 'SENTRY_DSN=' })), []);
  });
  it('two MEDIUM signals reach the threshold', () => {
    const root = repo(null, { '.env.example': 'SENTRY_DSN=', '.github/workflows/r.yml': 'run: sentry-cli releases new 1' });
    assert.deepEqual(kinds(root), ['sentry']);
  });
  it('a missing root is not an error', () => {
    assert.deepEqual(detectSources(path.join(os.tmpdir(), 'prodwatch-does-not-exist')), []);
  });
});

describe('detectSources: secrets', () => {
  const SECRET = 'sk_live_SUPERSECRETVALUE_9f8e7d';

  it('never reads .env or .env.*, and never emits a value from .env.example', () => {
    const root = repo('sentry', {
      '.env': `SENTRY_DSN=${SECRET}\n`,
      '.env.local': `POSTHOG_KEY=${SECRET}\n`,
      '.env.production': `AXIOM_TOKEN=${SECRET}\n`,
      'apps/web/.env': `SUPABASE_KEY=${SECRET}\n`,
      '.env.example': `SENTRY_DSN=${SECRET}\nPOSTHOG_KEY=${SECRET}\nAXIOM_TOKEN=${SECRET}\n`,
      '.sentryclirc': `[auth]\ntoken=${SECRET}\n`,
      '.vercel/project.json': `{"token":"${SECRET}"}`,
      'google-services.json': `{"key":"${SECRET}"}`,
    });
    const reads: string[] = [];
    const spy: DetectFs = { ...realFs, readFile: (f, n) => (reads.push(f), realFs.readFile(f, n)) };
    const out = detectSources(root, { fs: spy });
    const rels = reads.map((f) => path.relative(root, f));
    for (const r of rels) assert.ok(!isForbiddenEnvFile(r), `read ${r}`);
    assert.ok(rels.includes('.env.example'));
    assert.ok(!rels.some((r) => /sentryclirc|\.vercel|google-services/.test(r)), rels.join(','));
    assert.ok(!JSON.stringify(out).includes(SECRET));
    assert.ok(out.find((d) => d.kind === 'sentry')?.evidence.includes('.env.example: SENTRY_DSN'));
    assert.ok(out.find((d) => d.kind === 'sentry'));
  });

  it('secrets never reach data_sources either', () => {
    const root = repo('sentry', { '.env.example': `SENTRY_DSN=${SECRET}\n`, '.env': `A=${SECRET}` });
    syncDetectedSources('ws-secret', root);
    assert.ok(!JSON.stringify(listSources('ws-secret')).includes(SECRET));
  });

  it('envNames keeps names only', () => {
    assert.deepEqual(envNames('# c\nA=1\nexport B="two words"\n  C = 3\nnot a var\n'), ['A', 'B', 'C']);
  });
  it('isForbiddenEnvFile', () => {
    for (const f of ['.env', '.env.local', 'a/.env.production', '.env.example.bak']) assert.ok(isForbiddenEnvFile(f), f);
    for (const f of ['.env.example', 'a/.env.example', 'env.ts']) assert.ok(!isForbiddenEnvFile(f), f);
  });
});

describe('detectSources: bounds', () => {
  it('skips node_modules, .git, Pods and build dirs', () => {
    const dep = '{ "dependencies": { "@sentry/nextjs": "1" } }';
    const root = repo(null, {
      'node_modules/x/package.json': dep, '.git/package.json': dep, 'ios/Pods/package.json': dep, 'build/package.json': dep, '.hidden/package.json': dep,
    });
    assert.deepEqual(kinds(root), []);
  });
  it('does not descend past MAX_DEPTH', () => {
    const deep = Array.from({ length: MAX_DEPTH }, (_, i) => `d${i}`).join('/');
    assert.deepEqual(kinds(repo(null, { [`${deep}/package.json`]: '{ "dependencies": { "@sentry/nextjs": "1" } }' })), []);
    const ok = Array.from({ length: MAX_DEPTH - 1 }, (_, i) => `d${i}`).join('/');
    assert.deepEqual(kinds(repo(null, { [`${ok}/package.json`]: '{ "dependencies": { "@sentry/nextjs": "1" } }' })), ['sentry']);
  });
  it('reads at most MAX_FILE_BYTES of a file', () => {
    const pad = ' '.repeat(MAX_FILE_BYTES);
    // The dependency sits past the cap, so the (truncated, invalid) JSON yields nothing.
    const root = repo(null, { 'package.json': `{ "pad": "${pad}", "dependencies": { "@sentry/nextjs": "1" } }` });
    assert.deepEqual(kinds(root), []);
  });
  it('does not follow symlinks', () => {
    const outside = repo(null, { 'package.json': '{ "dependencies": { "@sentry/nextjs": "1" } }' });
    const root = repo(null);
    fs.symlinkSync(outside, path.join(root, 'linked'));
    fs.symlinkSync(path.join(outside, 'package.json'), path.join(root, 'package.json'));
    assert.deepEqual(kinds(root), []);
  });
});

describe('syncDetectedSources', () => {
  it('writes detected rows with cadence and evidence, and is idempotent', () => {
    const root = repo('sentry');
    const first = syncDetectedSources('ws-a', root, { now: 1000 });
    assert.equal(first.written, 1);
    const row = getSourceByKind('ws-a', 'sentry')!;
    assert.equal(row.status, 'detected');
    assert.equal(row.cadenceMs, SIGNATURES.sentry.cadenceMs);
    assert.equal(row.createdAt, 1000);
    assert.ok(row.evidence.includes('package.json: @sentry/nextjs'));
    const second = syncDetectedSources('ws-a', root, { now: 2000 });
    assert.equal(second.written, 0);
    assert.deepEqual(getSourceByKind('ws-a', 'sentry'), row);
    assert.equal(listSources('ws-a').length, 1);
  });

  it('never downgrades connected, declined or error rows; refreshes evidence only', () => {
    const root = repo('sentry');
    for (const status of ['connected', 'declined', 'error'] as const) {
      const ws = `ws-${status}`;
      syncDetectedSources(ws, repo('python-sentry'));
      const before = getSourceByKind(ws, 'sentry')!;
      setSourceStatus(before.id, status, status === 'error' ? 'boom' : null);
      upsertSource({ ...getSourceByKind(ws, 'sentry')!, connection: { via: 'composio', ref: 'sentry' }, cursor: 'c1' });
      const r = syncDetectedSources(ws, root);
      assert.equal(r.written, 1);
      const after = getSourceByKind(ws, 'sentry')!;
      assert.equal(after.status, status);
      assert.equal(after.id, before.id);
      assert.equal(after.cursor, 'c1');
      assert.deepEqual(after.connection, { via: 'composio', ref: 'sentry' });
      assert.equal(after.error, status === 'error' ? 'boom' : null);
      assert.ok(after.evidence.includes('package.json: @sentry/nextjs'));
    }
  });

  it('a kind that is no longer detected is left alone', () => {
    syncDetectedSources('ws-gone', repo('sentry'));
    syncDetectedSources('ws-gone', repo('negative'));
    assert.equal(getSourceByKind('ws-gone', 'sentry')?.status, 'detected');
  });

  it('keeps Workspaces apart', () => {
    syncDetectedSources('ws-1', repo('sentry'));
    assert.equal(getSourceByKind('ws-2', 'sentry'), null);
  });
});

describe('rescan triggers', () => {
  const base = { now: 10_000, lastScanAt: 9_000, prev: { 'package.json': 1 }, next: { 'package.json': 1 } };
  it('shouldRescan: added and merge always; otherwise only on change, a first scan or a day', () => {
    assert.equal(shouldRescan({ ...base, trigger: 'workspace-added' }).rescan, true);
    assert.equal(shouldRescan({ ...base, trigger: 'merge' }).rescan, true);
    assert.equal(shouldRescan({ ...base, trigger: 'poll' }).rescan, false);
    assert.equal(shouldRescan({ ...base, trigger: 'daily' }).rescan, false);
    assert.equal(shouldRescan({ ...base, trigger: 'poll', lastScanAt: null }).why, 'never scanned');
    assert.equal(shouldRescan({ ...base, trigger: 'poll', next: { 'package.json': 2 } }).why, 'manifest changed');
    assert.equal(shouldRescan({ ...base, trigger: 'poll', next: { 'package.json': 1, 'x/package.json': 1 } }).rescan, true);
    assert.equal(shouldRescan({ ...base, trigger: 'daily', now: 9_000 + 86_400_000 }).why, 'daily');
    assert.equal(shouldRescan({ ...base, trigger: 'poll', now: 9_000 + 86_400_000 }).rescan, false);
  });

  it('manifestSnapshot lists only manifests', () => {
    const root = repo('sentry', { 'src/a.ts': '' });
    assert.deepEqual(Object.keys(manifestSnapshot(root)).sort(), ['package.json', 'sentry.client.config.ts']);
  });

  it('rescanIfNeeded: scans once, skips while unchanged, rescans after a manifest mtime change', () => {
    const root = repo('sentry');
    const a = rescanIfNeeded('ws-t', root, 'workspace-added', { now: 1 });
    assert.equal(a.rescanned, true);
    assert.equal(rescanIfNeeded('ws-t', root, 'poll', { now: 2 }).rescanned, false);
    assert.equal(rescanIfNeeded('ws-t', root, 'daily', { now: 3 }).rescanned, false);
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(root, 'package.json'), later, later);
    const c = rescanIfNeeded('ws-t', root, 'poll', { now: 4 });
    assert.deepEqual([c.rescanned, c.why], [true, 'manifest changed']);
    assert.equal(rescanIfNeeded('ws-t', root, 'merge', { now: 5 }).rescanned, true);
  });
});

