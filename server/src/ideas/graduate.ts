import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { GraduateIdeaPreview, GraduateIdeaResult, Idea } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { closeTab, getSnapshot } from '../herdr/client.ts';
import { closingScratch } from '../scratch/live.ts';
import { IDEA_TOKEN } from '../herdr/model.ts';
import type { HerdrSnapshot } from '../herdr/types.ts';
import { recordDecision } from '../workspace-agent/chat-ask.ts';
import { RootError } from '../workspaces/open.ts';
import { freeSlug, slugify } from './create.ts';
import { IdeaError, type IdeasHome, ideasHome, isInside } from './home.ts';
import { IDEA_JOB_TOKEN } from './pipeline.ts';
import { getStoredIdea, updateStoredIdea } from './store.ts';

/**
 * Graduate an idea to a Workspace (`POST /api/ideas/:id/graduate`, the MCP tool `graduate_idea`), once every checklist item
 * are done:
 *
 * 1. Close the idea's tabs in the hidden `Ideas` herdr workspace (its planning agent, any Codex job): an agent whose cwd
 *    is a folder that moves away breaks.
 * 2. Commit everything on `main` (`idea: graduate`). A repo on another branch is refused rather than committed there.
 * 3. **Move** the folder to `~/Documents/code/<slug>` (`SHEPHRD_PROJECTS_DIR`; `-2`, `-3`… on a collision, the same
 *    slug and real-path checks as a new idea). `rename`, or across volumes copy, verify and remove. Moved, not copied:
 *    the repo is the one source of truth from now on, and the experiments folder keeps only live ideas.
 * 4. Record `graduatedTo` and the idea as it was (`StoredIdea.graduatedIdea`), so the Ideas list shows it as graduated
 *    after its folder is gone.
 * 5. Open the Workspace (`Fleet.openWorkspace`, the checks of workspaces/open.ts), wait for the headless Workspace agent
 *    the herdr `workspace.created` hook auto-starts (hierarchy/auto-start.ts; a second one is never started), and send
 *    it a brief pointing at IDEA.md, the PRD, flows, screens and the chosen brand (paths, not copies).
 * 6. Put up a decision card on that Workspace agent's chat: "Create a GitHub repo for <name>?" (`Create private`
 *    recommended / `Not now`). The pick reaches the Workspace agent as a chat reply; the brief tells it to create the
 *    repo with `gh` only then, after checking `gh api user/orgs`. Never automatic.
 *
 * Steps 1–4 either all happen or the idea stays where it was. A failure after the move (herdr down) is returned as
 * `error`; posting again picks up from step 5.
 */

const run = promisify(execFile);

/** The `graduate_idea` description, the same for the plugin's tool and the headless Workspace agent's. */
export const GRADUATE_TOOL_HELP =
  'Graduate an idea whose checklist items are all done (4/4, or 6/6 for one with research and a landing page) into a real Workspace: Shephrd commits everything on main, moves its folder from the ideas folder to ~/Documents/code/<slug>, opens it as a Workspace, briefs that Workspace\'s agent, and asks the user on a card whether to create a GitHub repo. Only when the user asks to graduate it. Refused until every item is done.';

/** The commit that holds everything the idea made, on `main`. */
export const GRADUATE_COMMIT = 'idea: graduate';

/** The folder graduated ideas move into, unresolved (default `~/Documents/code`). */
export function projectsDirSetting(home = os.homedir()): string {
  const v = process.env.SHEPHRD_PROJECTS_DIR?.trim();
  if (!v) return path.join(home, 'Documents', 'code');
  return v === '~' ? home : v.startsWith('~/') ? path.join(home, v.slice(2)) : v;
}

/** The projects folder's real path (made when missing). Throws (500) when it is not a folder inside the home folder. */
export function resolveProjectsDir(raw: string, home = os.homedir()): string {
  if (!path.isAbsolute(raw) || raw.includes('\0')) throw new IdeaError(500, 'SHEPHRD_PROJECTS_DIR must be an absolute path');
  const realHome = fs.realpathSync(home);
  if (!fs.existsSync(raw)) {
    if (!isInside(path.resolve(raw), path.resolve(home)) && !isInside(path.resolve(raw), realHome)) throw new IdeaError(500, 'The projects folder must be inside your home folder');
    fs.mkdirSync(raw, { recursive: true });
  }
  const real = fs.realpathSync(raw);
  if (!isInside(real, realHome)) throw new IdeaError(500, 'The projects folder must be inside your home folder');
  if (!fs.statSync(real).isDirectory()) throw new IdeaError(500, `${raw} is not a folder`);
  return real;
}

/**
 * Where an idea would move to: a free `<slug>` in `projectsDir` (real path), never the ideas folder or inside it. `slug`
 * is the slug of the idea's name (its id can carry a `-2` from the ideas folder that means nothing here).
 */
export function destinationFor(projectsDir: string, slug: string, ideasDir: string | null): string {
  const taken = (p: string) => {
    try {
      fs.lstatSync(p);
      return true;
    } catch {
      return false;
    }
  };
  const dest = path.join(projectsDir, freeSlug(projectsDir, slugify(slug), taken));
  if (path.dirname(dest) !== projectsDir) throw new IdeaError(400, 'The destination resolved outside the projects folder');
  if (ideasDir && (dest === ideasDir || isInside(dest, ideasDir) || isInside(ideasDir, dest))) throw new IdeaError(400, 'The destination is the ideas folder');
  return dest;
}

/** Why `idea` can't graduate now, or null when it can. */
export function notReady(idea: Idea): string | null {
  if (idea.graduatedTo?.workspaceId) return `Already graduated to ${idea.graduatedTo.root}`;
  // Every item of its own checklist: 4/4 for an older idea, 6/6 for one with Research and Landing page.
  const total = Math.max(idea.items.length, 1);
  if (idea.done < total) return `Only a ${total}/${total} idea graduates; this one is ${idea.done}/${total}`;
  return null;
}

/** Every file under `root` with its size (symlinks as their target text), relative and sorted: what a copy must match. */
export function treeListing(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) out.push(`${r} -> ${fs.readlinkSync(full)}`);
      else if (e.isDirectory()) {
        out.push(`${r}/`);
        walk(full, r);
      } else if (e.isFile()) out.push(`${r} ${fs.statSync(full).size}`);
    }
  };
  walk(root, '');
  return out;
}

export interface MoveOps {
  rename: (from: string, to: string) => void;
}

/**
 * Move folder `src` to `dest` (which must not exist). `rename` when both are on one volume; across volumes (`EXDEV`)
 * copy, check the copy lists the same files with the same sizes, then remove `src`. A copy that doesn't match is
 * removed and the idea stays where it was.
 */
export function moveFolder(src: string, dest: string, ops: MoveOps = { rename: fs.renameSync }): 'renamed' | 'copied' {
  if (fs.existsSync(dest)) throw new IdeaError(409, `${dest} already exists`);
  try {
    ops.rename(src, dest);
    return 'renamed';
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
  }
  try {
    fs.cpSync(src, dest, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true, preserveTimestamps: true });
    const a = treeListing(src);
    const b = treeListing(dest);
    if (a.length !== b.length || a.some((x, i) => x !== b[i])) throw new IdeaError(500, `The copy of ${path.basename(src)} did not match; nothing was moved`);
  } catch (err) {
    fs.rmSync(dest, { recursive: true, force: true });
    throw err;
  }
  fs.rmSync(src, { recursive: true, force: true });
  return 'copied';
}

/** Commit everything in `root` on `main` as `idea: graduate` (nothing when it is all committed). Refuses another branch. */
export async function commitEverything(root: string): Promise<boolean> {
  const git = (args: string[]) => run('git', ['-C', root, ...args], { timeout: 30_000 });
  const branch = (await git(['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => ({ stdout: '' }))).stdout.trim();
  if (branch !== 'main') throw new IdeaError(409, `${path.basename(root)} is on ${branch || 'a detached HEAD'}, not main: switch it to main, then graduate`);
  await git(['add', '-A']);
  const hasHead = await git(['rev-parse', '--verify', '--quiet', 'HEAD']).then(
    () => true,
    () => false,
  );
  const staged = await git(['diff', '--cached', '--quiet']).then(
    () => false,
    () => true,
  );
  if (hasHead && !staged) return false;
  // A Mac with no git identity still gets the commit (the user's own identity when set).
  const email = (await git(['config', 'user.email']).catch(() => ({ stdout: '' }))).stdout.trim();
  const identity = email ? [] : ['-c', 'user.name=Shephrd', '-c', 'user.email=shephrd@localhost'];
  await git([...identity, 'commit', '-q', '--allow-empty', '-m', GRADUATE_COMMIT]);
  return true;
}

/** The idea as the Ideas list keeps it once graduated: its new folder, no agent, no media or preview (its files URLs are gone). */
export function graduatedRecord(idea: Idea, root: string): Idea {
  return {
    ...idea,
    root,
    agentPaneId: null,
    items: idea.items.map(({ media: _media, preview: _preview, ...it }) => ({ ...it, paneId: null })),
    brandOptions: idea.brandOptions?.map((b) => ({ ...b, logoUrl: null })),
  };
}

/** The decision card's question. */
export const githubQuestion = (name: string) => `Create a GitHub repo for ${name}?`;

/** The Workspace agent's first message about the graduated idea: where everything is (paths only) and the GitHub card. */
export function workspaceBrief(idea: Idea, root: string): string {
  const files = (id: string) => idea.items.find((i) => i.id === id)?.files ?? [];
  const list = (id: string, fallback: string) => {
    const f = files(id);
    return f.length ? f.slice(0, 12).map((x) => `\`${x}\``).join(', ') + (f.length > 12 ? ` and ${f.length - 12} more` : '') : `\`${fallback}\``;
  };
  const brand = idea.brandOptions?.find((b) => b.n === idea.brandChoice) ?? null;
  const has = (id: string) => idea.items.some((i) => i.id === id);
  return [
    `This Workspace is the idea "${idea.name}", just graduated from Shephrd's Ideas. Its folder (${root}) is the repo now: it was moved here from the ideas folder, with everything committed on main ("${GRADUATE_COMMIT}"). There is no remote yet.`,
    idea.pitch ? `Pitch: ${idea.pitch}` : '',
    '',
    'What the idea produced (read these; they are the plan):',
    `- \`IDEA.md\`: name, pitch, the checklist (all ${idea.items.length} done)`,
    ...(has('research') ? [`- Research (competitors, users, jobs to be done): ${list('research', 'research/RESEARCH.md')}`] : []),
    `- PRD: ${list('prd', 'docs/PRD.md')}`,
    `- User flows: ${list('flows', 'docs/FLOWS.md')}`,
    `- Screens: ${list('screens', 'docs/SCREENS.md')}`,
    ...(has('landing') ? [`- Landing page (built with /awwwards; its source is in \`landing/\`): ${list('landing', 'landing/')}`] : []),
    has('landing') ? `- Brand & design system (\`design/brand/DESIGN.md\`, \`tokens.json\`, \`tokens.css\`) and logos: ${list('brand', 'design/brand/')}` : `- Logos and branding: ${list('brand', 'design/brand/')}`,
    brand
      ? `- The chosen brand: option ${brand.n}, "${brand.name}" — ${brand.tagline}${brand.palette.length ? ` (palette ${brand.palette.map((c) => `${c.name} ${c.hex}`).join(', ')})` : ''}`
      : '',
    '- `docs/brief/DESCRIPTION.md`: the original description and its images',
    '',
    `Shephrd has put a card up for the user: "${githubQuestion(idea.name)}" (Create private / Not now). Their pick reaches you as a reply in this chat. Only if they pick Create private: run \`gh api user/orgs --jq '.[].login'\` first; if they belong to any org, ask with ask_decision which owner to use (their own account or an org), then \`gh repo create <owner>/${path.basename(root)} --private --source . --remote origin --push\` with a one-line --description from the pitch, and reply with the repo URL. On Not now, do nothing. Never create the repo without that pick.`,
    '',
    'For now: read IDEA.md and the PRD, then reply in at most 4 lines with what this project is and the first slice you would build. Do not start any work.',
  ]
    .filter((l, i, a) => l !== '' || a[i - 1] !== '')
    .join('\n');
}

export interface GraduateDeps {
  home: Pick<IdeasHome, 'get' | 'root' | 'dir' | 'check'>;
  /** The projects folder's real path. */
  projectsDir: () => string;
  /** Close every tab of the idea in the Ideas workspace (planning agent, Codex jobs). */
  closeIdeaTabs: (id: string) => Promise<void>;
  /** Open a Workspace on `root`; throws `RootError` (409 with `workspaceId` when it is open already). */
  openWorkspace: (root: string) => Promise<{ workspaceId: string }>;
  /** Wait (bounded) until the Workspace's headless agent is up. */
  waitForAgent: (workspaceId: string) => Promise<void>;
  sendToAgent: (workspaceId: string, text: string) => void;
  /** The decision card on the Workspace agent's chat; returns its card id. */
  askDecision: (workspaceId: string, body: Record<string, unknown>) => Promise<string>;
  move?: (src: string, dest: string) => void;
  now?: () => number;
}

/** `GET /ideas/:id/graduate`: where it would go and whether it can. */
export function previewGraduation(deps: Pick<GraduateDeps, 'home' | 'projectsDir'>, id: string): GraduateIdeaPreview {
  const idea = deps.home.get(id);
  if (!idea) throw new IdeaError(404, 'No such idea');
  if (idea.graduatedTo) return { destination: idea.graduatedTo.root, ready: !idea.graduatedTo.workspaceId, reason: notReady(idea) };
  const reason = notReady(idea);
  return { destination: destinationFor(deps.projectsDir(), idea.name, deps.home.dir()), ready: !reason, reason };
}

const graduating = new Map<string, Promise<GraduateIdeaResult>>();

/** Graduate idea `id` (see the top of this file). One run per idea at a time: a second call gets the first's result. */
export function graduateIdea(deps: GraduateDeps, id: string): Promise<GraduateIdeaResult> {
  const running = graduating.get(id);
  if (running) return running;
  const p = graduateOnce(deps, id).finally(() => graduating.delete(id));
  graduating.set(id, p);
  return p;
}

async function graduateOnce(deps: GraduateDeps, id: string): Promise<GraduateIdeaResult> {
  const now = deps.now ?? Date.now;
  const idea = deps.home.get(id);
  if (!idea) throw new IdeaError(404, 'No such idea');
  const reason = notReady(idea);
  if (reason) throw new IdeaError(409, reason);

  let root: string;
  let record: Idea;
  const stored = getStoredIdea(id);
  if (stored?.graduatedTo) {
    // Moved already; an earlier run stopped before the Workspace opened. Pick up from there.
    root = stored.graduatedTo.root;
    record = stored.graduatedIdea ?? graduatedRecord(idea, root);
    if (!fs.existsSync(path.join(root, '.git'))) throw new IdeaError(410, `${root} is gone; the idea was graduated there`);
  } else {
    const src = deps.home.root(id);
    if (!src) throw new IdeaError(404, 'No such idea');
    const dest = destinationFor(deps.projectsDir(), idea.name, deps.home.dir());
    await deps.closeIdeaTabs(id);
    try {
      await commitEverything(src);
    } catch (err) {
      if (err instanceof IdeaError) throw err;
      throw new IdeaError(500, `Committing ${id} failed: ${(err as Error).message}`);
    }
    (deps.move ?? ((a, b) => void moveFolder(a, b)))(src, dest);
    root = fs.realpathSync(dest);
    record = graduatedRecord(idea, root);
    updateStoredIdea(id, { graduatedTo: { workspaceId: null, root, at: new Date(now()).toISOString() }, graduatedIdea: record, agentPaneId: null }, now());
    deps.home.check(true);
  }

  const result = (workspaceId: string | null, card: string | null, error: string | null): GraduateIdeaResult => ({
    idea: deps.home.get(id) ?? { ...record, graduatedTo: getStoredIdea(id)?.graduatedTo ?? null },
    root,
    workspaceId,
    card,
    error,
  });

  let workspaceId: string;
  try {
    workspaceId = (await deps.openWorkspace(root)).workspaceId;
  } catch (err) {
    if (err instanceof RootError && err.status === 409 && err.workspaceId) workspaceId = err.workspaceId;
    else return result(null, null, `The idea moved to ${root}, but its Workspace did not open: ${(err as Error).message}. Graduate again to retry.`);
  }
  const prev = getStoredIdea(id)?.graduatedTo;
  updateStoredIdea(id, { graduatedTo: { workspaceId, root, at: prev?.at ?? new Date(now()).toISOString() } }, now());
  deps.home.check(true);

  let card: string | null = null;
  let error: string | null = null;
  try {
    await deps.waitForAgent(workspaceId);
    deps.sendToAgent(workspaceId, workspaceBrief(record, root));
  } catch (err) {
    error = `The Workspace agent did not get its brief: ${(err as Error).message}`;
  }
  try {
    card = await deps.askDecision(workspaceId, {
      question: githubQuestion(record.name),
      context: `${record.name} is a Workspace now (${root}), with everything committed on main and no remote. A private repo keeps it backed up and lets Sessions open PRs. The Workspace agent creates it with gh, after checking your orgs.`,
      choices: [
        { label: 'Create private', recommended: true, description: 'A private GitHub repo, pushed; PRs work from here on' },
        { label: 'Not now', description: 'Keep it local; ask the Workspace agent any time' },
      ],
    });
  } catch (err) {
    error = [error, `The GitHub card did not open: ${(err as Error).message}`].filter(Boolean).join(' ');
  }
  return result(workspaceId, card, error);
}

/** The tabs in the Ideas workspace that belong to idea `id`: its planning agent and its Codex jobs. */
export function ideaTabs(snap: Pick<HerdrSnapshot, 'panes' | 'agents'>, id: string): string[] {
  const tabs = new Set<string>();
  for (const p of snap.panes) if (p.tokens?.[IDEA_TOKEN] === id || p.tokens?.[IDEA_JOB_TOKEN] === id) tabs.add(p.tab_id);
  for (const a of snap.agents) if (a.tokens?.[IDEA_TOKEN] === id || a.tokens?.[IDEA_JOB_TOKEN] === id) tabs.add(a.tab_id);
  return [...tabs];
}

/** How long to wait for the auto-started Workspace agent before sending the brief anyway (which starts it). */
const AGENT_WAIT_MS = 20_000;

/** The graduation deps over the live fleet and herdr. */
export function graduateDeps(fleet: Fleet): GraduateDeps {
  return {
    home: ideasHome,
    projectsDir: () => resolveProjectsDir(projectsDirSetting()),
    closeIdeaTabs: async (id) => {
      const snapshot = await getSnapshot();
      for (const t of ideaTabs(snapshot, id)) {
        const freeScratch = closingScratch({ snapshot }, { tab: t });
        await closeTab(t).then(freeScratch, (err) => console.error(`[ideas] closing ${t} of ${id} failed:`, (err as Error).message));
      }
      await fleet.sync().catch(() => {});
    },
    openWorkspace: (root) => fleet.openWorkspace(root),
    waitForAgent: async (workspaceId) => {
      // The `workspace.created` hook starts it after herdr settles (auto-start.ts, 2.5 s a try); never a second one.
      const end = Date.now() + AGENT_WAIT_MS;
      while (Date.now() < end) {
        const s = fleet.workspaceAgentState?.(workspaceId);
        if (s && (s.status !== 'off' || s.sessionId)) return;
        await new Promise((r) => setTimeout(r, 500));
      }
    },
    sendToAgent: (workspaceId, text) => {
      if (!fleet.sendToWorkspaceAgent) throw new IdeaError(503, 'The headless Workspace agent is not running in this server');
      fleet.sendToWorkspaceAgent(workspaceId, text);
    },
    askDecision: async (workspaceId, body) => (await recordDecision(fleet, workspaceId, body, `agent:${workspaceId}`)).card,
  };
}
