/**
 * One whole move between two real server processes (scripts/migration-fixture.ts), printed as the record in
 * docs/screens/workspace-migration/verification.txt. GitHub is a local bare repository; nothing leaves loopback.
 *
 *   node --disable-warning=ExperimentalWarning scripts/migration-e2e.ts       (from server/, about 20 s)
 *
 * The source project has an unpushed branch, a dirty checkout (modified, staged, untracked), two stashes (one with an
 * untracked file), a Session worktree with its own dirty file, ignored node_modules / dist / .env, a 5 MB and a 9 MB
 * upload (one and two chunks past 4 MB), a token in a record, in an upload and in `origin`, a credential helper and a
 * hook. It checks the destination has all of it, and the source is byte for byte what it was.
 */
import fs from 'node:fs';
import path from 'node:path';
import { commit, git, gitState, pair, Relay, sha256, write, checkout } from './migration-fixture.ts';

const TOKEN = `ghp_${'Zx9Q'.repeat(9)}`;

/** One check, under the fault-matrix row it belongs to. */
export interface Check {
  row: string;
  ok: boolean;
  what: string;
}

/** The whole run. `say` gets every line of the record. */
export async function moveOnce(say: (line: string) => void = () => {}): Promise<Check[]> {
  const checks: Check[] = [];
  let row = 'dirty and unpushed';
  const check = (ok: boolean, what: string) => {
    checks.push({ row, ok, what });
    say(`${ok ? 'PASS' : 'FAIL'}  [${row}] ${what}`);
  };
  const { src, dst, stop } = await pair();
  try {
    say(`machines: ${src.o.name} on 127.0.0.1:${src.port} (data ${path.basename(src.base)}), ${dst.o.name} on 127.0.0.1:${dst.port} (data ${path.basename(dst.base)})`);
    say(`node ${process.version}, git ${git(src.code, '--version').replace('git version ', '')}`);

    // ---- The source project ----------------------------------------------------------------------------------------
    const WS = 'wApp';
    const { root } = checkout(src, { owner: 'acme', repo: 'shop', ws: WS, spelling: `https://x-access-token:${TOKEN}@github.com/acme/shop.git` });
    git(root, 'branch', 'pushed-one');
    for (const n of [1, 2]) {
      write(path.join(root, 'README.md'), `stash ${n}\n`);
      if (n === 2) write(path.join(root, 'stash-only.txt'), 'u\n');
      git(root, 'stash', 'push', '-q', ...(n === 2 ? ['-u'] : []), '-m', `parked ${n}`);
    }
    git(root, 'checkout', '-q', '-b', 'work');
    commit(root, 'src/unpushed.txt', 'unpushed\n');
    write(path.join(root, 'README.md'), 'edited\n');
    write(path.join(root, 'staged.txt'), 'staged\n');
    git(root, 'add', 'staged.txt');
    write(path.join(root, 'notes/untracked.txt'), 'untracked\n');
    write(path.join(root, 'node_modules/dep/index.js'), 'module.exports = 1\n');
    write(path.join(root, 'dist/app.js'), 'built\n');
    write(path.join(root, '.env'), `API_KEY=${TOKEN}\n`);
    git(root, 'config', 'credential.helper', `store --file=${src.home}/.creds-${TOKEN}`);
    write(path.join(root, '.git/hooks/post-checkout'), `#!/bin/sh\necho ${TOKEN}\n`);
    const wt = path.join(src.dataDir, 'worktrees', 'shop', 'feat-x');
    git(root, 'worktree', 'add', '-q', '-b', 'feat/x', wt, 'main');
    commit(wt, 'x.txt', 'x\n');
    write(path.join(wt, 'draft.txt'), 'draft\n');
    const uploads = path.join(src.dataDir, 'uploads', WS);
    write(path.join(uploads, 'aaaaaaaaaaaaaaaa.bin'), Buffer.alloc(5_000_000, 1));
    write(path.join(uploads, 'bbbbbbbbbbbbbbbb.bin'), Buffer.alloc(9_000_000, 2));
    write(path.join(uploads, 'cccccccccccccccc.txt'), `key ${TOKEN}\n`);
    await src.call('POST', '/fixture/seed', { ws: WS, tab: `${WS}:tA`, token: TOKEN });
    src.state({ live: { [WS]: [{ orchestratorId: `${WS}:tLive`, name: 'Live X', agentKind: 'claude', cwd: wt, branch: 'feat/x', isWorktree: true, requestId: null, kind: null }] }, playbook: { [WS]: '## Rules\n- one' } });
    const before = { root: gitState(root), wt: gitState(wt) };
    const ROWS = `SELECT 'requests:' || id AS k FROM requests WHERE workspace_id = ?1 UNION ALL SELECT 'plans:' || orchestrator_id FROM plans WHERE workspace_id = ?1 UNION ALL SELECT 'items:' || orchestrator_id FROM list_items WHERE workspace_id = ?1 UNION ALL SELECT 'memory:' || id FROM memory_meta WHERE workspace_id = ?1 UNION ALL SELECT 'reminders:' || id FROM reminders WHERE workspace_id = ?1`;
    const rowsBefore = (await src.sql<{ k: string }>(ROWS, WS)).map((r) => r.k);
    const inv = (await src.api('GET', '/inventory')).json.projects.find((p: { workspaceId: string }) => p.workspaceId === WS);

    // ---- The move --------------------------------------------------------------------------------------------------
    const relay = new Relay(src, dst);
    const t1 = Date.now();
    const { e, job, manifest, manifestBytes, receipt } = await relay.move(WS);
    say(`move: export ${e.exportId} (${e.manifestBytes} manifest bytes, ${e.blobCount} files) → job ${job.id}: ${job.state} in ${Date.now() - t1} ms; relay read ${relay.read} and sent ${relay.sent} bytes in ${relay.puts.length} PUTs`);
    check(job.state === 'done', `job done (${job.state}${job.problem ? `: ${job.problem.message}` : ''})`);
    check(receipt.status === 200 && receipt.json?.state === 'moved', `receipt accepted, export moved (${receipt.status} ${receipt.json?.state ?? receipt.json?.error})`);
    check(sha256(manifestBytes) === e.manifestSha256, 'manifest bytes as served hash to manifestSha256');
    if (job.state !== 'done') return checks;

    const there = job.root!;
    check(there === path.join(dst.code, 'shop'), `cloned into ${path.relative(dst.home, there)}`);
    row = 'duplicate identities';
    check(dst.read().cloned.every((u) => u === 'https://github.com/acme/shop.git'), `cloned from the repo key, not the source's spelling (a token-bearing https URL): ${dst.read().cloned.join(', ')}`);
    row = 'dirty and unpushed';
    for (const b of ['main', 'pushed-one', 'work', 'feat/x']) check(git(there, 'rev-parse', b) === git(root, 'rev-parse', b), `branch ${b} at the source's commit`);
    check(git(there, 'symbolic-ref', '--short', 'HEAD') === 'work', 'checked out on work');
    check(git(there, 'stash', 'list', '--format=%H') === git(root, 'stash', 'list', '--format=%H'), 'both stashes, same commits');
    check(git(there, 'show', 'stash@{0}^3:stash-only.txt') === 'u', "the stash's untracked file");
    const read = (f: string) => fs.readFileSync(path.join(there, f), 'utf8');
    check(read('README.md') === 'edited\n' && read('staged.txt') === 'staged\n' && read('notes/untracked.txt') === 'untracked\n', 'modified, staged and untracked files (uncommitted work arrives unstaged)');
    const dwt = path.join(dst.dataDir, 'worktrees', 'shop', 'feat-x');
    check(fs.existsSync(path.join(dwt, 'draft.txt')) && git(dwt, 'symbolic-ref', '--short', 'HEAD') === 'feat/x', 'the Session worktree with its draft');
    row = 'regenerable and ignored';
    check(!['node_modules', 'dist', '.env'].some((f) => fs.existsSync(path.join(there, f))), 'node_modules, dist and .env left behind');
    const ex = manifest.exclusions.map((x) => `${x.what} (${x.count}): ${x.reason}`);
    say(`exclusions: ${ex.join(' | ')}`);
    check(!manifest.blobs.some((b) => /node_modules|dist\/|\.env/.test(b.path)), 'no excluded path in any blob');
    check(manifest.exclusions.some((x) => /\.env/.test(x.what) && x.count === 1) && manifest.exclusions.some((x) => /node_modules/.test(x.what)), 'the ignored .env is named in the exclusions; node_modules is an exclusion with a count');
    row = 'dirty and unpushed';
    check(fs.readFileSync(path.join(dst.dataDir, 'uploads', 'wDest', 'bbbbbbbbbbbbbbbb.bin')).equals(Buffer.alloc(9_000_000, 2)), 'the 9 MB upload, byte for byte');

    // ---- Accounting --------------------------------------------------------------------------------------------------
    row = 'accounting';
    const counts = Object.fromEntries(manifest.records.map((r) => [r.table, r.rows.length]));
    const fromInventory: Record<string, number> = { ...inv.counts, closed_sessions: (inv.counts.closed_sessions ?? 0) + 1 };
    const sorted = (o: Record<string, number>) => JSON.stringify(Object.entries(o).filter(([, n]) => n).sort());
    check(sorted(counts) === sorted(fromInventory), `inventory counts + 1 open Session = exported rows: ${sorted(counts)} vs ${sorted(fromInventory)}`);
    check(JSON.stringify(job.receipt!.counts) === JSON.stringify(counts) && job.receipt!.blobs === manifest.blobs.length, `receipt counts = manifest (${manifest.blobs.length} files, ${Object.keys(job.receipt!.heads).length} heads)`);

    // ---- Records, approvals, schedule, handoff ---------------------------------------------------------------------------
    row = 'remap';
    const dump = JSON.stringify(await dst.sql(`SELECT json FROM requests WHERE workspace_id = 'wDest' UNION ALL SELECT json FROM plans WHERE workspace_id = 'wDest' UNION ALL SELECT json FROM closed_sessions WHERE workspace_id = 'wDest' UNION ALL SELECT text FROM memory WHERE workspace_id = 'wDest'`));
    check(!dump.includes(WS) && !dump.includes(src.home), 'no source Workspace id or source path left in requests, plans, Sessions, memory');
    const here = (await dst.sql<{ t: string; n: number }>(`SELECT 'requests' AS t, count(*) AS n FROM requests WHERE workspace_id = 'wDest' UNION ALL SELECT 'plans', count(*) FROM plans WHERE workspace_id = 'wDest' UNION ALL SELECT 'closed_sessions', count(*) FROM closed_sessions WHERE workspace_id = 'wDest' UNION ALL SELECT 'reminders', count(*) FROM reminders WHERE workspace_id = 'wDest'`));
    check(here.every((r) => r.n === (job.receipt!.counts as Record<string, number>)[r.t]), `rows on the destination equal the receipt: ${here.map((r) => `${r.t} ${r.n}`).join(', ')}`);
    row = 'approvals and schedule';
    const reqs = (await dst.sql<{ json: string }>(`SELECT json FROM requests WHERE workspace_id = 'wDest'`)).map((r) => JSON.parse(r.json));
    check(reqs.some((r) => r.chat?.question === 'Ship it?' && r.chat.chosen === 'yes') && reqs.some((r) => r.chat?.question === 'Which name?' && r.chat.chosen === null && r.status === 'review'), 'answered decision stays answered; the unanswered one is still pending');
    const rem = JSON.parse((await dst.sql<{ json: string; next_at: number | null }>(`SELECT json, next_at FROM reminders WHERE workspace_id = 'wDest'`))[0]!.json);
    check(rem.enabled === false, 'reminder arrives paused');
    check(manifest.exclusions.some((x) => /routine/i.test(x.what) && x.count === 1), 'routines are listed as not moved');
    check(dst.read().playbook.wDest === '## Rules\n- one', "the Workspace's playbook override arrived; no global playbook is in the manifest");
    row = 'handoff';
    const live = (await dst.sql<{ id: string; json: string }>(`SELECT id, json FROM closed_sessions WHERE workspace_id = 'wDest'`)).map((r) => ({ id: r.id, ...JSON.parse(r.json) })).find((c) => c.name === 'Live X');
    check(live?.agentSessionId === null, 'the open Session arrives closed, with no resume id');
    const handoff = (await dst.sql<{ text: string; delivered_at: number | null }>(`SELECT text, delivered_at FROM migration_handoffs WHERE closed_id = ?`, live.id))[0]!;
    check(handoff.delivered_at === null && !handoff.text.includes(TOKEN) && !handoff.text.includes(src.home) && handoff.text.includes(dst.home), 'its handoff waits, with this machine’s paths and no token');
    const opened = (await dst.call('POST', '/fixture/reopen', { id: live.id, ws: 'wDest' })).json;
    const again = (await dst.call('POST', '/fixture/reopen', { id: live.id, ws: 'wDest' })).json;
    check(/Live X/.test(opened.text ?? '') && again.args.length === 0, 'opening it delivers the handoff, once');

    // ---- Secrets ---------------------------------------------------------------------------------------------------
    row = 'secrets';
    check(!manifestBytes.toString().includes(TOKEN) && !manifestBytes.toString().includes('x-access-token'), 'no token in the manifest');
    check(!dst.everything().includes(TOKEN), "no token anywhere in the destination's data folder, database or log");
    check(!fs.readdirSync(path.join(src.dataDir, 'migration', 'exports', e.exportId), { recursive: true }).some((f) => fs.statSync(path.join(src.dataDir, 'migration', 'exports', e.exportId, String(f))).isFile() && fs.readFileSync(path.join(src.dataDir, 'migration', 'exports', e.exportId, String(f))).toString('latin1').includes(TOKEN)), "no token in the source's staging");
    check(git(there, 'config', '--get', 'remote.origin.url') === 'https://github.com/acme/shop.git', `destination origin is the clean URL`);
    check(!fs.readFileSync(path.join(there, '.git', 'config'), 'utf8').includes('credential') && !fs.existsSync(path.join(there, '.git/hooks/post-checkout')), 'no credential helper or hook of the source in the destination repo');

    // ---- The source -------------------------------------------------------------------------------------------------
    row = 'dirty and unpushed';
    check(gitState(root) === before.root && gitState(wt) === before.wt, 'source refs, status, stash list, worktrees and index bytes unchanged');
    row = 'source kept';
    const rowsAfter = new Set((await src.sql<{ k: string }>(ROWS, WS)).map((r) => r.k));
    check(rowsBefore.every((k) => rowsAfter.has(k)), `no source row deleted (${rowsBefore.length} before, ${rowsAfter.size} after: archiving adds a list item for each open Session)`);
    const archived = await src.sql<{ n: number }>(`SELECT count(*) AS n FROM list_items WHERE workspace_id = ? AND archived_at IS NOT NULL`, WS);
    check(archived[0]!.n >= 1, `its list items archived (restorable): ${archived[0]!.n}`);
    check(['node_modules', 'dist', '.env', 'notes/untracked.txt'].every((f) => fs.existsSync(path.join(root, f))), 'every source file still there');

    // ---- Isolation ------------------------------------------------------------------------------------------------------
    row = 'isolation';
    const ports = [...src.ports, ...dst.ports];
    check(!ports.includes(4848), `ports used: ${ports.join(', ')} (never 4848)`);
    const calls = [...src.stubCalls(), ...dst.stubCalls()];
    check(!calls.some((c) => /\bgh\b/.test(c.split(' ')[0]!)), 'the gh stub was never called');
    check(calls.every((c) => /^ssh .*git@github\.com git-upload-pack '/.test(c)), `ssh went only to the local stand-in for GitHub (${calls.length} fetches)`);
  } finally {
    await stop();
}
return checks;
}

if (process.argv[1] === import.meta.filename) {
  const t0 = Date.now();
  const out: string[] = [];
  const checks = await moveOnce((line) => {
    out.push(line);
    console.log(line);
  });
  const failed = checks.filter((c) => !c.ok).length;
  const rows = [...new Set(checks.map((c) => c.row))];
  const end = `${failed ? 'FAILED' : 'ALL PASSED'}: ${checks.length} checks in ${rows.length} rows (${rows.join(', ')}), ${failed} failed, ${Date.now() - t0} ms; both servers stopped`;
  out.push(end);
  console.log(end);
  if (process.argv[2]) fs.writeFileSync(process.argv[2], out.join('\n') + '\n');
  process.exitCode = failed ? 1 : 0;
}
