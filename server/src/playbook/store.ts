import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PlaybookChange, PlaybookEdit, PlaybookEditResult, PlaybookOp, PlaybookScope, PlaybookView } from '@shephrd/shared';
import { config } from '../config.ts';
import { DEFAULT_PLAYBOOK } from './default.ts';

/**
 * The Workspace agent's playbook on disk: plain markdown files the user may also edit by hand, read fresh on every call
 * (no cache), so an edit in an editor is picked up on the agent's next turn.
 *
 *   <dataDir>/playbook/global.md                    the global playbook (seeded with DEFAULT_PLAYBOOK on first read)
 *   <dataDir>/playbook/workspaces/<workspaceId>.md  a Workspace's override, layered on top of the global one
 *   <dataDir>/playbook/history.jsonl                one PlaybookChange per line (append-only, except `undoneBy`)
 *
 * Markdown model: `## Heading` starts a section; rules are `- ` bullet lines inside it.
 */

const HISTORY_LIMIT = 50;
/** The heading the override is layered under in the effective playbook. */
export const OVERRIDE_HEADING = '## This workspace (overrides the global playbook where they conflict)';

/** A bad edit: 400 (invalid), 404 (no such section / change), 409 (stale undo). */
export class PlaybookError extends Error {
  readonly status: 400 | 404 | 409;
  constructor(status: 400 | 404 | 409, message: string) {
    super(message);
    this.status = status;
  }
}

// ---- Change listeners (the HTTP routes turn these into `playbook` ServerEvents) ------------------------------------

type Listener = (workspaceId: string | null, change: PlaybookChange) => void;
const listeners = new Set<Listener>();

/** Called after every recorded change, with the Workspace whose override changed (null: the global playbook) and the change. */
export function onPlaybookChange(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// ---- Files -----------------------------------------------------------------------------------------------------

const root = () => path.join(config.dataDir, 'playbook');
const globalPath = () => path.join(root(), 'global.md');
const historyPath = () => path.join(root(), 'history.jsonl');

function checkWorkspaceId(id: string | null | undefined): string {
  if (!id || !/^[\w.-]+$/.test(id) || id === '.' || id === '..') throw new PlaybookError(400, `Invalid workspaceId "${id ?? ''}": need letters, digits, "_", "." or "-".`);
  return id;
}

const workspacePath = (id: string) => path.join(root(), 'workspaces', `${checkWorkspaceId(id)}.md`);

function readText(p: string): string | null {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** Atomic write (tmp + rename); null removes the file. */
function writeText(p: string, text: string | null) {
  if (text === null) {
    fs.rmSync(p, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, p);
}

/**
 * Fingerprints (`fingerprintOf`) of every DEFAULT_PLAYBOOK shipped before the current one, newest first (the one at the
 * request-shaping move, T5, is first). `global.md` is seeded once, so an install whose file still equals one of these was
 * never edited and is upgraded in place. Append the outgoing default's fingerprint here whenever default.ts changes
 * (`fingerprintOf(DEFAULT_PLAYBOOK)` at the old commit).
 */
export const EARLIER_DEFAULT_FINGERPRINTS: readonly string[] = [
  '0cfba765800c', // c67cec1c intake triage and plan registry
  'ff9a0b84d826', // 64aec9ee visual proof
  '49c5d3e1ce91', // 0352cef1 Session outcomes
  '0963f14d19e9', // 66c88892 reminders merge
  '8f8b3783e28b', // f42c3868 playbook core
];

/** `reason` of the change that records the automatic upgrade (see `readGlobal`). */
export const UPGRADE_REASON = 'Upgraded to the new default playbook (the Supervisor now shapes requests; Workspace agents manage)';

/**
 * The global playbook, seeded with the default the first time (no history entry for the seed). A copy that still equals an
 * earlier shipped default is replaced by the current one, once: the old file is kept as `global.md.bak-<fingerprint>`, the
 * change is recorded (Undo works) and a marker file stops it running again, so an Undo is never re-applied.
 */
function readGlobal(): string {
  const text = readText(globalPath());
  if (text === null) {
    writeText(globalPath(), DEFAULT_PLAYBOOK);
    return DEFAULT_PLAYBOOK;
  }
  const old = fingerprintOf(text);
  const marker = path.join(root(), `.upgraded-${fingerprintOf(DEFAULT_PLAYBOOK)}`);
  if (text !== DEFAULT_PLAYBOOK && EARLIER_DEFAULT_FINGERPRINTS.includes(old) && readText(marker) === null) {
    writeText(`${globalPath()}.bak-${old}`, text);
    writeText(globalPath(), DEFAULT_PLAYBOOK);
    writeText(marker, `${old}\n`);
    record({ scope: 'global', workspaceId: null, op: 'replace', section: null, rule: null, reason: UPGRADE_REASON, by: 'agent', before: text, after: DEFAULT_PLAYBOOK });
    return DEFAULT_PLAYBOOK;
  }
  return text;
}

function readOverride(workspaceId: string): string | null {
  return readText(workspacePath(workspaceId));
}

function readHistory(): PlaybookChange[] {
  const raw = readText(historyPath());
  if (!raw) return [];
  const out: PlaybookChange[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as PlaybookChange);
    } catch {
      // A hand-mangled line: skip it rather than lose the rest.
    }
  }
  return out;
}

function appendHistory(c: PlaybookChange) {
  fs.mkdirSync(root(), { recursive: true });
  fs.appendFileSync(historyPath(), JSON.stringify(c) + '\n');
}

function rewriteHistory(all: PlaybookChange[]) {
  writeText(historyPath(), all.map((c) => JSON.stringify(c)).join('\n') + (all.length ? '\n' : ''));
}

// ---- Layering ----------------------------------------------------------------------------------------------------

/** Global, then the override (when it has any content) under OVERRIDE_HEADING. */
export function layerPlaybook(global: string, override: string | null): string {
  const g = global.trimEnd();
  if (!override || !override.trim()) return g;
  return `${g}\n\n${OVERRIDE_HEADING}\n\n${override.trim()}`;
}

/** What a Workspace's agent sees in its "User playbook" section (the global playbook alone for null). */
export function effectivePlaybook(workspaceId: string | null): string {
  return layerPlaybook(readGlobal(), workspaceId ? readOverride(workspaceId) : null);
}

/** A short hash of a text: the agent compares these to notice an edit between turns. */
export function fingerprintOf(text: string): string {
  return createHash('sha1').update(text).digest('hex').slice(0, 12);
}

/** Fingerprint of a Workspace's effective playbook, read fresh. */
export function playbookFingerprint(workspaceId: string | null): string {
  return fingerprintOf(effectivePlaybook(workspaceId));
}

export function readPlaybookView(workspaceId: string | null): PlaybookView {
  const id = workspaceId ? checkWorkspaceId(workspaceId) : null;
  const global = readGlobal();
  const workspace = id ? readOverride(id) : null;
  const history = readHistory()
    .filter((c) => c.scope === 'global' || (id !== null && c.workspaceId === id))
    .reverse()
    .slice(0, HISTORY_LIMIT);
  return { workspaceId: id, global, workspace, effective: layerPlaybook(global, workspace), defaultText: DEFAULT_PLAYBOOK, history };
}

// ---- Markdown edits (pure) ----------------------------------------------------------------------------------------

const BULLET = /^\s*[-*]\s+(.*)$/;
const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
/** `## Foo` / `Foo` → `Foo`. */
const cleanSection = (s: string) => s.replace(/^\s*#+\s*/, '').trim();
/** `- foo` / `foo` → `foo`. */
const cleanRule = (s: string) => s.trim().replace(/^[-*]\s+/, '').trim();

/** The line range [start, end) of `## section`, start at the heading; null when missing. */
function findSection(lines: string[], section: string): { start: number; end: number } | null {
  const want = norm(section);
  const start = lines.findIndex((l) => /^##\s+/.test(l) && norm(l.replace(/^##\s+/, '')) === want);
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && !/^#{1,2}\s+/.test(lines[end]!)) end++;
  return { start, end };
}

/** The bullets' texts in `lines`. */
function bulletsOf(lines: string[]): string[] {
  return lines.map((l) => BULLET.exec(l)?.[1]?.trim()).filter((b): b is string => !!b);
}

/** A section appended at the end of the file. */
function appendSection(text: string, section: string, body: string[]): string {
  const head = text.trimEnd();
  return `${head ? `${head}\n\n` : ''}## ${section}\n${body.join('\n')}\n`;
}

/** Replaces `section`'s body (creating the section at the end when missing). */
export function setSection(text: string, section: string, body: string): string {
  const name = cleanSection(section);
  if (!name) throw new PlaybookError(400, 'set-section needs a section.');
  const bodyLines = body.trim() ? body.trim().split('\n') : [];
  const lines = text.split('\n');
  const at = findSection(lines, name);
  if (!at) return appendSection(text, name, bodyLines);
  const after = lines.slice(at.end);
  const out = [...lines.slice(0, at.start + 1), ...bodyLines];
  if (after.length) out.push('', ...after);
  else out.push('');
  return out.join('\n');
}

/** Adds `- rule` at the end of `section` (creating it when missing). Unchanged when an identical bullet is there. */
export function appendRule(text: string, section: string, rule: string): string {
  const name = cleanSection(section);
  const r = cleanRule(rule);
  if (!name) throw new PlaybookError(400, 'append-rule needs a section.');
  if (!r) throw new PlaybookError(400, 'append-rule needs a rule.');
  const lines = text.split('\n');
  const at = findSection(lines, name);
  if (!at) return appendSection(text, name, [`- ${r}`]);
  if (bulletsOf(lines.slice(at.start + 1, at.end)).some((b) => norm(b) === norm(r))) return text;
  let last = at.end - 1;
  while (last > at.start && !lines[last]!.trim()) last--;
  lines.splice(last + 1, 0, `- ${r}`);
  return lines.join('\n');
}

/**
 * Removes exactly one bullet of `section`: the one whose text matches `rule` (trimmed, case-insensitive), else the one
 * bullet containing it. No match or several matches → PlaybookError listing the section's bullets.
 */
export function removeRule(text: string, section: string, rule: string): { text: string; removed: string } {
  const name = cleanSection(section);
  const r = norm(cleanRule(rule));
  if (!name || !r) throw new PlaybookError(400, 'remove-rule needs a section and a rule.');
  const lines = text.split('\n');
  const at = findSection(lines, name);
  if (!at) throw new PlaybookError(404, `No section "## ${name}" in this playbook.`);
  const bullets: { line: number; text: string }[] = [];
  for (let i = at.start + 1; i < at.end; i++) {
    const m = BULLET.exec(lines[i]!);
    if (m) bullets.push({ line: i, text: m[1]!.trim() });
  }
  const list = bullets.length ? bullets.map((b) => `- ${b.text}`).join('\n') : '(no bullets)';
  let hits = bullets.filter((b) => norm(b.text) === r);
  if (!hits.length) hits = bullets.filter((b) => norm(b.text).includes(r));
  if (hits.length !== 1) {
    const why = hits.length ? `"${rule.trim()}" matches ${hits.length} rules` : `No rule matching "${rule.trim()}"`;
    throw new PlaybookError(400, `${why} in "## ${name}". Its rules:\n${list}`);
  }
  const hit = hits[0]!;
  lines.splice(hit.line, 1);
  return { text: lines.join('\n'), removed: hit.text };
}

// ---- Edits -------------------------------------------------------------------------------------------------------

const EDIT_OPS: readonly Exclude<PlaybookOp, 'undo'>[] = ['replace', 'set-section', 'append-rule', 'remove-rule', 'reset'];

function newChangeId(): string {
  return `pbc_${randomBytes(4).toString('hex')}`;
}

function fileOf(scope: PlaybookScope, workspaceId: string | null): { path: string; read: () => string | null } {
  if (scope === 'global') return { path: globalPath(), read: () => readGlobal() };
  const id = checkWorkspaceId(workspaceId);
  return { path: workspacePath(id), read: () => readOverride(id) };
}

function record(c: Omit<PlaybookChange, 'id' | 'at' | 'undoneBy'>): PlaybookChange {
  const change: PlaybookChange = { id: newChangeId(), at: Date.now(), undoneBy: null, ...c };
  appendHistory(change);
  for (const fn of listeners) {
    try {
      fn(change.workspaceId, change);
    } catch {
      // a listener's failure never undoes the edit
    }
  }
  return change;
}

/** Bullets in `before` that are not in `after` (by normalised text). */
function vanished(before: string | null, after: string | null): string[] {
  const kept = new Set(bulletsOf((after ?? '').split('\n')).map(norm));
  return bulletsOf((before ?? '').split('\n')).filter((b) => !kept.has(norm(b)));
}

/**
 * Applies one edit to the global playbook or a Workspace's override and records it. An edit that changes nothing
 * records nothing and returns `change: null`. An agent's `set-section` / `replace` returns the bullets it dropped.
 */
export function editPlaybook(edit: PlaybookEdit): PlaybookEditResult {
  if (!edit || typeof edit !== 'object') throw new PlaybookError(400, 'Body must be a PlaybookEdit.');
  if (edit.scope !== 'global' && edit.scope !== 'workspace') throw new PlaybookError(400, 'scope must be "global" or "workspace".');
  if (!EDIT_OPS.includes(edit.op)) throw new PlaybookError(400, `op must be one of ${EDIT_OPS.join(', ')} (undo has its own route).`);
  if (typeof edit.reason !== 'string' || !edit.reason.trim()) throw new PlaybookError(400, 'reason is required.');
  const by = edit.by === 'agent' ? 'agent' : 'user';
  const workspaceId = edit.scope === 'workspace' ? checkWorkspaceId(edit.workspaceId) : null;
  const file = fileOf(edit.scope, workspaceId);
  const before = file.read();
  const base = before ?? '';
  let after: string | null;
  let section: string | null = null;
  let rule: string | null = null;
  switch (edit.op) {
    case 'replace':
      if (typeof edit.text !== 'string') throw new PlaybookError(400, 'replace needs text.');
      after = edit.text;
      break;
    case 'set-section':
      section = cleanSection(edit.section ?? '');
      after = setSection(base, section, typeof edit.body === 'string' ? edit.body : '');
      break;
    case 'append-rule':
      section = cleanSection(edit.section ?? '');
      rule = cleanRule(edit.rule ?? '');
      after = appendRule(base, section, rule);
      break;
    case 'remove-rule': {
      section = cleanSection(edit.section ?? '');
      if (before === null) throw new PlaybookError(404, `This workspace has no playbook override to remove "${edit.rule ?? ''}" from.`);
      const out = removeRule(base, section, edit.rule ?? '');
      rule = out.removed;
      after = out.text;
      break;
    }
    case 'reset':
      after = edit.scope === 'global' ? DEFAULT_PLAYBOOK : null;
      break;
  }
  if (after === before) return { view: readPlaybookView(workspaceId), change: null };
  writeText(file.path, after);
  const change = record({ scope: edit.scope, workspaceId, op: edit.op, section, rule, reason: edit.reason.trim(), by, before, after });
  const result: PlaybookEditResult = { view: readPlaybookView(workspaceId), change };
  if (by === 'agent' && (edit.op === 'set-section' || edit.op === 'replace')) result.removed = vanished(before, after);
  return result;
}

/**
 * Reverts one change: its file goes back to `before` (null removes it), an `undo` change is recorded, and the original
 * gets `undoneBy`. Only when the file still reads exactly as that change left it; otherwise 409 says what changed.
 * `workspaceId` is the view to return (defaults to the change's own Workspace).
 */
export function undoPlaybookChange(changeId: string, by: 'user' | 'agent' = 'user', workspaceId?: string | null): PlaybookEditResult {
  const all = readHistory();
  const target = all.find((c) => c.id === changeId);
  if (!target) throw new PlaybookError(404, `No playbook change ${changeId}.`);
  if (target.undoneBy) throw new PlaybookError(409, `Change ${changeId} was already undone by ${target.undoneBy}.`);
  const file = fileOf(target.scope, target.workspaceId);
  const current = target.scope === 'global' ? readText(file.path) : file.read();
  if (current !== target.after) {
    const where = target.scope === 'global' ? 'the global playbook' : `the ${target.workspaceId} override`;
    // History order, not `at`: two edits can share a millisecond.
    const later = all.slice(all.indexOf(target) + 1).filter((c) => c.scope === target.scope && c.workspaceId === target.workspaceId && !c.undoneBy);
    const why = later.length
      ? `${where} was changed again since (${later.map((c) => `${c.id} ${c.op}`).join(', ')}); undo those first`
      : `${where} was edited by hand since`;
    throw new PlaybookError(409, `Can't undo ${changeId}: ${why}.`);
  }
  writeText(file.path, target.before);
  const change = record({
    scope: target.scope,
    workspaceId: target.workspaceId,
    op: 'undo',
    section: target.section,
    rule: target.rule,
    reason: `Undo ${target.id} (${target.op}: ${target.reason})`,
    by,
    before: current,
    after: target.before,
  });
  const fresh = readHistory().map((c) => (c.id === target.id ? { ...c, undoneBy: change.id } : c));
  rewriteHistory(fresh);
  const viewId = workspaceId === undefined ? target.workspaceId : workspaceId;
  return { view: readPlaybookView(viewId), change };
}

// ---- Update available (a hand-edited global playbook) ----------------------------------------------------------------

const notifiedPath = () => path.join(root(), 'update-notified.json');

/** A minimal line diff (LCS), `- old` / `+ new`, unchanged lines left out. */
export function lineDiff(a: string, b: string): string {
  const x = a.trimEnd().split('\n');
  const y = b.trimEnd().split('\n');
  const t: number[][] = Array.from({ length: x.length + 1 }, () => new Array<number>(y.length + 1).fill(0));
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) t[i]![j] = x[i] === y[j] ? t[i + 1]![j + 1]! + 1 : Math.max(t[i + 1]![j]!, t[i]![j + 1]!);
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) (i++, j++);
    else if (j < y.length && (i === x.length || t[i]![j + 1]! >= t[i + 1]![j]!)) out.push(`+ ${y[j++]}`);
    else out.push(`- ${x[i++]}`);
  }
  return out.join('\n');
}

/**
 * The one "playbook update available" notice still owed: the global playbook was edited by hand (so it was not upgraded)
 * and differs from this version of the default, and no notice was raised for this version yet. Null otherwise.
 * `markPlaybookUpdateNotified` records that the card exists, so a restart does not raise it again.
 */
export function pendingPlaybookUpdate(): { version: string; diff: string } | null {
  const current = readGlobal();
  if (current === DEFAULT_PLAYBOOK) return null;
  const version = fingerprintOf(DEFAULT_PLAYBOOK);
  if (notifiedVersions().includes(version)) return null;
  return { version, diff: lineDiff(current, DEFAULT_PLAYBOOK) };
}

function notifiedVersions(): string[] {
  try {
    const v = JSON.parse(readText(notifiedPath()) ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function markPlaybookUpdateNotified(version: string) {
  writeText(notifiedPath(), JSON.stringify([...new Set([...notifiedVersions(), version])]));
}
