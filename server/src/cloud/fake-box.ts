/**
 * Test helper: a `FakeProvider` whose boxes are real temp folders, answering the exact scripts the bridge and the call
 * handlers send on stdin, the way the bash in a box does. One provider serves several boxes, each with its own "home".
 *
 * It gathers the per-test fakes of `calls.test.ts` / `hooks.test.ts` (outbox read, inbox write), `secrets/cloud.test.ts`
 * (the env write, run for real by bash) and `pull.test.ts` (the pull manifest and read scripts, Node's fs standing in for
 * `realpath`/`stat`/`find`), so a suite that drives every tool through one box (`parity.test.ts`) needs no new protocol
 * fake. Not used by the server itself.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { FakeProvider } from './provider.ts';

const unb64 = (s: string) => Buffer.from(s, 'base64').toString('utf8');
const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64');

/** A fresh box home: `~/.shephrd/{outbox.jsonl,inbox/}` as prework leaves them. */
export function newBoxHome(root: string, name: string): string {
  const home = path.join(root, name);
  fs.mkdirSync(path.join(home, '.shephrd/inbox'), { recursive: true });
  fs.writeFileSync(path.join(home, '.shephrd/outbox.jsonl'), '');
  return home;
}

export interface FakeBoxes {
  provider: FakeProvider;
  /** box id → its home. A box with no home (a Worker box the core just made) has an empty outbox. */
  homes: Map<string, string>;
  /** Every exec, in order: which box and which marker the script carried. */
  execs: { boxId: string; script: string }[];
}

export function fakeBoxes(): FakeBoxes {
  const provider = new FakeProvider();
  const homes = new Map<string, string>();
  const execs: { boxId: string; script: string }[] = [];
  const exec = provider.exec.bind(provider);
  provider.exec = async (boxId: string, script: string) => {
    execs.push({ boxId, script });
    return exec(boxId, script);
  };
  const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' });

  // A box the core makes (a Worker's): prework succeeds. First: the prework script names the outbox too.
  provider.handlers.push({ match: 'SHEPHRD_PREWORK_OK', reply: () => ok('SHEPHRD_PREWORK_OK\n') });
  // A Message into the box's Claude Code (prompt.ts boxPromptScript): taken and confirmed.
  provider.handlers.push({ match: 'SHEPHRD_PROMPT', reply: () => ok('SHEPHRD_PROMPT {"ok":true,"how":"transcript"}\n') });
  // The bridge's outbox read (prework.ts outboxReadScript): size, newline, the bytes from the offset.
  provider.handlers.push({
    match: 'outbox.jsonl',
    reply: (boxId, script) => {
      const home = homes.get(boxId);
      if (!home) return ok('0\n');
      const m = /tail -c \+(\d+)/.exec(script);
      const offset = m ? Number(m[1]) - 1 : 0;
      const buf = fs.readFileSync(path.join(home, '.shephrd/outbox.jsonl'));
      return ok(`${buf.length}\n${buf.length > offset ? buf.subarray(offset, offset + 512 * 1024).toString() : ''}`);
    },
  });
  // Replies into the inbox (prework.ts inboxWriteScript): base64 → dot-tmp → mv, per reply.
  provider.handlers.push({
    match: 'SHEPHRD_INBOX_OK',
    reply: (boxId, script) => {
      const home = homes.get(boxId);
      if (!home) return { code: 1, stdout: '', stderr: `no home for ${boxId}` };
      for (const m of script.matchAll(/printf %s '([A-Za-z0-9+/=]*)' \| base64 -d > "\$d\/\.([\w-]+)\.tmp" && mv -f "\$d\/\.\2\.tmp" "\$d\/\2\.json"/g)) {
        const tmp = path.join(home, '.shephrd/inbox', `.${m[2]}.tmp`);
        fs.writeFileSync(tmp, Buffer.from(m[1]!, 'base64'));
        fs.renameSync(tmp, path.join(home, '.shephrd/inbox', `${m[2]}.json`));
      }
      return ok('SHEPHRD_INBOX_OK\n');
    },
  });
  // request_secret's env write (envwrite.ts): run for real by bash with the box home as $HOME.
  provider.handlers.push({
    match: 'SHEPHRD_ENV_OK',
    reply: (boxId, script) => {
      const r = spawnSync('bash', ['-s'], { input: script, env: { PATH: process.env.PATH, HOME: homes.get(boxId) ?? '/nonexistent' }, encoding: 'utf8' });
      return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
    },
  });
  // pull.ts manifestScript: the path and cwd travel base64; answer as the box's realpath/stat/find would.
  provider.handlers.push({
    match: 'SHEPHRD_PULL_FILE',
    reply: (boxId, script) => {
      const home = homes.get(boxId);
      if (!home) return ok('SHEPHRD_PULL_ERR no such box\n');
      const inside = (p: string) => p.startsWith(`${home}/`);
      const raw = unb64(/raw=\$\(printf %s '([^']*)'/.exec(script)![1]!);
      const cwdRaw = unb64(/cwd=\$\(printf %s '([^']*)'/.exec(script)![1]!);
      const limit = Number(/-gt (\d+) \]/.exec(script)![1]);
      const cwd = cwdRaw && fs.existsSync(cwdRaw) ? cwdRaw : home;
      const abs = raw.startsWith('/') ? raw : raw === '~' ? home : raw.startsWith('~/') ? path.join(home, raw.slice(2)) : path.join(cwd, raw);
      let real: string;
      try {
        real = fs.realpathSync(abs);
      } catch {
        return ok('SHEPHRD_PULL_ERR no such file\n');
      }
      if (!inside(real)) return ok('SHEPHRD_PULL_ERR outside the box home and checkout\n');
      const st = fs.statSync(real);
      if (st.isFile()) return ok(`SHEPHRD_PULL_FILE ${st.size} ${b64(real)}\n`);
      const lines = [`SHEPHRD_PULL_DIR ${b64(real)}`];
      const visit = (dir: string) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          if (e.name.startsWith('.') || e.name === 'node_modules') continue;
          const full = path.join(dir, e.name);
          if (e.isDirectory()) visit(full);
          else if (e.isFile() && lines.length <= limit) lines.push(`F ${fs.statSync(full).size} ${b64(path.relative(real, full))}`);
        }
      };
      visit(real);
      return ok(`${lines.join('\n')}\n`);
    },
  });
  // pull.ts readScript: one base64 slice per `rd` line, each file re-checked against its manifest realpath.
  provider.handlers.push({
    match: 'SHEPHRD_PULL_OK',
    reply: (boxId, script) => {
      const home = homes.get(boxId) ?? '/nonexistent';
      const out: string[] = [];
      for (const m of script.matchAll(/^rd '([^']*)' (\d+) (\d+)$/gm)) {
        const f = unb64(m[1]!);
        let r: string;
        try {
          r = fs.realpathSync(f);
        } catch {
          out.push('SHEPHRD_PULL_ERR');
          continue;
        }
        if (r !== f || !fs.statSync(r).isFile() || !r.startsWith(`${home}/`)) {
          out.push('SHEPHRD_PULL_ERR');
          continue;
        }
        out.push(fs.readFileSync(r).subarray(Number(m[2]), Number(m[2]) + Number(m[3])).toString('base64'));
      }
      return ok(`${out.join('\n')}\nSHEPHRD_PULL_OK\n`);
    },
  });
  // pull.ts hashManyScript: per file the same re-check as a read, then the box's sha256 and size.
  provider.handlers.push({
    match: 'SHEPHRD_PULL_SUMS_OK',
    reply: (boxId, script) => {
      const home = homes.get(boxId) ?? '/nonexistent';
      const out: string[] = [];
      for (const m of script.matchAll(/^sm '([^']*)'$/gm)) {
        try {
          const f = unb64(m[1]!);
          const r = fs.realpathSync(f);
          if (r !== f || !fs.statSync(r).isFile() || !r.startsWith(`${home}/`)) throw new Error('refused');
          const buf = fs.readFileSync(r);
          out.push(`S ${createHash('sha256').update(buf).digest('hex')} ${buf.length}`);
        } catch {
          out.push('SHEPHRD_PULL_ERR');
        }
      }
      return ok(`${out.join('\n')}\nSHEPHRD_PULL_SUMS_OK\n`);
    },
  });
  // pull.ts hashScript (upload_artifact): the same re-check as a read, then sha256 and size.
  provider.handlers.push({
    match: 'SHEPHRD_PULL_SHA',
    reply: (boxId, script) => {
      const home = homes.get(boxId) ?? '/nonexistent';
      const f = unb64(/f=\$\(printf %s '([^']*)'/.exec(script)![1]!);
      try {
        const r = fs.realpathSync(f);
        if (r !== f || !fs.statSync(r).isFile() || !r.startsWith(`${home}/`)) return ok('SHEPHRD_PULL_ERR\n');
        const buf = fs.readFileSync(r);
        return ok(`SHEPHRD_PULL_SHA ${createHash('sha256').update(buf).digest('hex')} ${buf.length}\n`);
      } catch {
        return ok('SHEPHRD_PULL_ERR\n');
      }
    },
  });
  return { provider, homes, execs };
}
