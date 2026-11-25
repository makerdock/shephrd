/**
 * Read-only dry run of the ideas archive sweep (ideas/archive.ts): which ideas the first sweep would archive, and why.
 * It archives nothing and stops nothing. Shephrd's store is copied to a temp folder first and only the copy is opened;
 * the ideas folder is only read. herdr (when running) is asked for its snapshot, so ideas with live agents count their
 * last transcript write as activity.
 *
 *   node server/scripts/ideas-archive-dry-run.ts            # the real ~/.shephrd store and ideas folder
 *   SHEPHRD_DATA_DIR=… SHEPHRD_IDEAS_DIR=… node …           # elsewhere
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IdeaAgentInfo } from '../src/ideas/archive.ts';

const source = process.env.SHEPHRD_DATA_DIR ?? path.join(os.homedir(), '.shephrd');
const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-archive-dry-run-'));
for (const f of ['shephrd.db', 'shephrd.db-wal', 'shephrd.db-shm']) {
  if (fs.existsSync(path.join(source, f))) fs.copyFileSync(path.join(source, f), path.join(copy, f));
}
process.env.SHEPHRD_DATA_DIR = copy;

const { getSnapshot } = await import('../src/herdr/client.ts');
const { IdeaArchiver, ideaAgentsOf } = await import('../src/ideas/archive.ts');
const { ideasHome } = await import('../src/ideas/home.ts');

/** A live agent's last transcript write: Claude Code's `~/.claude/projects/*\/<session>.jsonl`, or a path herdr gives. */
function transcriptMtime(session: { kind: string; value: string } | null | undefined): number {
  if (!session) return 0;
  const stat = (p: string) => {
    try {
      return fs.statSync(p).mtimeMs;
    } catch {
      return 0;
    }
  };
  if (session.kind === 'path') return stat(session.value);
  const projects = path.join(os.homedir(), '.claude', 'projects');
  let best = 0;
  for (const d of fs.existsSync(projects) ? fs.readdirSync(projects) : []) best = Math.max(best, stat(path.join(projects, d, `${session.value}.jsonl`)));
  return best;
}

let agents: (IdeaAgentInfo & { lastActivityAt: number })[] = [];
try {
  const snap = await getSnapshot();
  const sessions = new Map(snap.agents.map((a) => [a.pane_id, a.agent_session]));
  agents = ideaAgentsOf(snap).map((a) => ({ ...a, lastActivityAt: transcriptMtime(sessions.get(a.paneId)) }));
} catch (err) {
  console.error(`(herdr not reachable: ${(err as Error).message}; agent activity from the store only)`);
}

const live = new Map<string, number>();
for (const a of agents) live.set(a.ideaId, Math.max(live.get(a.ideaId) ?? 0, a.lastActivityAt));
ideasHome.agentActivity = () => live;
const archiver = new IdeaArchiver({
  home: ideasHome,
  agents: async () => agents,
  closeTab: async () => {
    throw new Error('dry run');
  },
  now: Date.now,
});

const all = ideasHome.list();
const picked = archiver.preview();
const day = (iso: string | undefined) => (iso ? `${((Date.now() - Date.parse(iso)) / 86_400_000).toFixed(1)}d ago` : 'never');
console.log(`${all.length} ideas; the first sweep would archive ${picked.length}:\n`);
for (const { idea, reason } of picked.sort((a, b) => a.reason.localeCompare(b.reason) || a.idea.name.localeCompare(b.idea.name))) {
  const busy = agents.filter((a) => a.ideaId === idea.id && !['idle', 'done'].includes(a.status)).length;
  console.log(`- ${idea.name} (\`${idea.id}\`): ${reason}, last activity ${day(idea.lastActivityAt)}${busy ? `, ${busy} busy agent(s) left running` : ''}`);
}
console.log(`\nKept:`);
for (const idea of all.filter((i) => !picked.some((p) => p.idea.id === i.id))) console.log(`- ${idea.name} (\`${idea.id}\`): last activity ${day(idea.lastActivityAt)}`);
fs.rmSync(copy, { recursive: true, force: true });
