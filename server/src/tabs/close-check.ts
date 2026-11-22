import { execFile } from 'node:child_process';
import path from 'node:path';
import type { ChannelContent, ChatMessage, CloseCheck, CloseFinding, Orchestrator } from '@shephrd/shared';
import type { NoulQuestion } from '@receptron/laya';
import { SEARCH_PATH, which } from '../pa/acpx.ts';
import type { LayaRunner } from '../triage/laya.ts';

/**
 * The Close check: before a tab is closed from the app, look for anything closing it would lose. Facts come first
 * (an agent working or waiting on you, live Spawned agents, uncommitted or unpushed git work in the agents' checkouts,
 * PRs from the recent log that are still open, read with `gh`); then Laya reads the recent log and says whether it
 * shows unsaved or unfinished work. Any `warn` finding pauses the close until you close anyway.
 */

/**
 * Laya's P(yes) at or above which its answer is a finding. Measured on the last replies of 12 live tabs: "pending" was
 * 0.54–0.68 on replies that wait on you or name next steps and at most 0.49 otherwise (0.15 on a bare "ok"); "unsaved"
 * reached 0.6 only on replies about an open PR or uncommitted work. Laya is the weak signal here: git and `gh` are the
 * facts, and they run either way.
 */
const LAYA_YES = { unsaved: 0.6, pending: 0.55 };
/** PRs looked up per check, most recently mentioned first. */
const MAX_PRS = 8;
/** Characters of the last reply Laya reads; its 512-token window truncates the rest anyway. */
const LOG_CHARS = 1200;
/** Tool names whose hint is the basename of a file this agent wrote. */
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const PR_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g;

const QUESTIONS = {
  unsaved: {
    type: 'noul',
    instructions: 'Is there unsaved or unshipped work in recent_log?',
    criteria: {
      true: 'uncommitted changes, an unpushed branch, or a PR not merged yet',
      false: 'everything is merged, or the agent only answered a question',
    },
  },
  pending: {
    type: 'noul',
    instructions: 'Does the agent say it still has steps left, or ask the user to decide something?',
    criteria: {
      true: 'it names next steps it will take, or asks a question',
      false: 'it says the work is complete, or only answers a question',
    },
  },
} satisfies Record<string, NoulQuestion>;

export interface CloseCheckDeps {
  content(paneId: string): Promise<ChannelContent | null>;
  laya: LayaRunner;
}

function run(bin: string, args: string[], cwd: string | undefined, timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(bin, args, { cwd, timeout: timeoutMs, env: { ...process.env, PATH: SEARCH_PATH }, maxBuffer: 1 << 20 }, (err, stdout) =>
      resolve(err ? null : stdout),
    );
  });
}

const git = (cwd: string, ...args: string[]) => run('git', ['-C', cwd, ...args], undefined, 5_000);

const listText = (lines: string[], max = 12) =>
  lines.slice(0, max).join('\n') + (lines.length > max ? `\n… and ${lines.length - max} more` : '');

/**
 * Uncommitted and unpushed work in the checkout at `cwd`. `edited` is the file basenames this tab's agents wrote with
 * an Edit tool; a checkout can be shared by several tabs, so it tells you which changes are likely this tab's.
 */
async function gitFindings(cwd: string, edited: Set<string> | null): Promise<CloseFinding[]> {
  const top = (await git(cwd, 'rev-parse', '--show-toplevel'))?.trim();
  if (!top) return [];
  const repo = path.basename(top);
  const out: CloseFinding[] = [];

  const status = (await git(top, 'status', '--porcelain=v1'))?.split('\n').filter(Boolean) ?? [];
  if (status.length) {
    const files = status.map((l) => l.slice(3).replace(/^.* -> /, ''));
    // Only a hint: agents often edit through the shell, which no Edit tool call records, so this always warns.
    const mine = edited ? files.filter((f) => edited.has(path.basename(f))).length : 0;
    out.push({
      kind: 'uncommitted',
      severity: 'warn',
      text: `${files.length} uncommitted file${files.length === 1 ? '' : 's'} in ${repo}${mine ? ` (${mine} edited in this tab)` : ''}`,
      detail: listText(status),
      url: null,
    });
  }

  const branch = (await git(top, 'rev-parse', '--abbrev-ref', 'HEAD'))?.trim();
  if (branch && branch !== 'HEAD') {
    const upstream = (await git(top, 'rev-parse', '--abbrev-ref', '@{u}'))?.trim();
    const log = upstream ? await git(top, 'log', '--oneline', `${upstream}..HEAD`) : await git(top, 'log', '--oneline', '-n', '50', 'HEAD', '--not', '--remotes');
    const commits = log?.split('\n').filter(Boolean) ?? [];
    if (commits.length) {
      out.push({
        kind: 'unpushed',
        severity: 'warn',
        text: `${commits.length} commit${commits.length === 1 ? '' : 's'} on ${repo}@${branch} ${upstream ? `not pushed to ${upstream}` : 'on no remote'}`,
        detail: listText(commits),
        url: null,
      });
    }
  }
  return out;
}

/** PR links in the recent log, most recently mentioned first. */
function prUrls(messages: ChatMessage[], screens: string[]): string[] {
  const seen = new Set<string>();
  const texts = [...screens.map((s) => s.match(PR_URL) ?? []).flat().reverse()];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.prUrl) texts.push(m.prUrl);
    texts.push(...(m.text.match(PR_URL) ?? []).reverse());
  }
  for (const url of texts) if (seen.size < MAX_PRS) seen.add(url);
  return [...seen];
}

async function prFindings(urls: string[]): Promise<CloseFinding[]> {
  if (!urls.length) return [];
  if (!which('gh')) {
    return [{ kind: 'open-pr', severity: 'info', text: `Couldn't check ${urls.length} PR${urls.length === 1 ? '' : 's'} from the log: gh isn't installed`, detail: urls.join('\n'), url: null }];
  }
  const out: CloseFinding[] = [];
  const views = await Promise.all(urls.map((url) => run('gh', ['pr', 'view', url, '--json', 'state,number,title,isDraft'], undefined, 15_000)));
  const unknown: string[] = [];
  views.forEach((json, i) => {
    const url = urls[i]!;
    try {
      const pr = JSON.parse(json ?? '') as { state: string; number: number; title: string; isDraft: boolean };
      if (pr.state === 'OPEN') {
        out.push({ kind: 'open-pr', severity: 'warn', text: `PR #${pr.number} is ${pr.isDraft ? 'a draft, ' : ''}not merged: ${pr.title}`, detail: null, url });
      }
    } catch {
      unknown.push(url);
    }
  });
  if (unknown.length) {
    out.push({ kind: 'open-pr', severity: 'info', text: `Couldn't read ${unknown.length} PR${unknown.length === 1 ? '' : 's'} from the log with gh`, detail: unknown.join('\n'), url: null });
  }
  return out;
}

/** Keep the end: the latest turns matter most. */
const tail = (s: string, n: number) => (s.length > n ? `…${s.slice(-(n - 1))}` : s);

/**
 * What Laya reads: the agents' statuses and the last agent reply (a terminal agent's screen tail). Only the reply: given
 * the turns before it too, Laya reads your last instruction as work still pending, even once the agent has done it.
 */
function logState(o: Orchestrator, messages: ChatMessage[], screens: string[]): Record<string, string> {
  const last = [...messages].reverse().find((m) => m.role === 'assistant' && m.text.trim());
  const log = last ? `agent: ${last.text.trim()}` : screens.join('\n\n').trim();
  return {
    agents: o.agents.map((a) => `${a.kind} ${a.status}`).join(', '),
    recent_log: tail(log || '(empty)', LOG_CHARS),
  };
}

export async function closeCheck(o: Orchestrator, deps: CloseCheckDeps): Promise<CloseCheck> {
  const findings: CloseFinding[] = [];

  for (const a of o.agents) {
    if (a.status === 'working') findings.push({ kind: 'working', severity: 'warn', text: `@${a.handle} is working right now; its turn would be cut off`, detail: a.topic || null, url: null });
    if (a.status === 'blocked') findings.push({ kind: 'blocked', severity: 'warn', text: `@${a.handle} is waiting on you; its question would go unanswered`, detail: a.topic || null, url: null });
  }
  const spawned = o.spawned.length + o.spawnCount.planners.inProcess;
  if (spawned) {
    findings.push({
      kind: 'spawned',
      severity: 'warn',
      text: `${spawned} Spawned agent${spawned === 1 ? '' : 's'} still alive; they keep running with no Orchestrator`,
      detail: o.spawned.map((s) => `${s.role} ${s.kind} ${s.status} · ${s.topic || s.paneId}`).join('\n') || null,
      url: null,
    });
  }

  // The recent log: every member's transcript, or its terminal when it has none.
  const messages: ChatMessage[] = [];
  const screens: string[] = [];
  let edited: Set<string> | null = new Set();
  for (const a of o.agents) {
    const content = await deps.content(a.paneId).catch(() => null);
    if (content?.mode === 'transcript') {
      messages.push(...content.messages);
      for (const m of content.messages) for (const t of m.tools ?? []) if (EDIT_TOOLS.has(t.name) && t.hint) edited?.add(t.hint);
    } else {
      if (content?.mode === 'terminal') screens.push(content.text);
      // Without a transcript, nothing says which files this agent touched.
      edited = null;
    }
  }
  messages.sort((x, y) => x.ts - y.ts);

  const cwds = [...new Set(o.agents.map((a) => a.cwd).filter(Boolean))];
  const state = logState(o, messages, screens);
  const [gitResults, prs, laya] = await Promise.all([
    Promise.all(cwds.map((cwd) => gitFindings(cwd, edited))),
    prFindings(prUrls(messages, screens)),
    deps.laya.noul(state, QUESTIONS),
  ]);
  findings.push(...gitResults.flat(), ...prs);

  if (laya) {
    const last = [...messages].reverse().find((m) => m.role === 'assistant')?.text ?? screens.at(-1) ?? null;
    const detail = last ? tail(last.trim(), 600) : null;
    if (laya.unsaved >= LAYA_YES.unsaved) {
      findings.push({ kind: 'laya', severity: 'warn', text: `Laya reads the recent log as holding unsaved work (${Math.round(laya.unsaved * 100)}%)`, detail, url: null });
    }
    if (laya.pending >= LAYA_YES.pending && !o.agents.some((a) => a.status === 'working' || a.status === 'blocked')) {
      findings.push({ kind: 'laya', severity: 'warn', text: `Laya reads the recent log as unfinished or waiting on you (${Math.round(laya.pending * 100)}%)`, detail, url: null });
    }
  }

  const status = deps.laya.status();
  return {
    orchestratorId: o.id,
    findings,
    laya: laya
      ? { ran: true, problem: null, unsaved: laya.unsaved, pending: laya.pending }
      : { ran: false, problem: status.problem ?? "Laya couldn't read the log this time.", unsaved: null, pending: null },
    checkedAt: Date.now(),
  };
}
