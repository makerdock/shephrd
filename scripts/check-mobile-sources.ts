// The iPhone app compiles a hand-picked list of Mac files as-is (mobile/project.yml). A file on that list (or in mobile/Sources)
// that uses a type declared in a Mac file NOT on the list breaks the iPhone build, which nothing on a PR builds
// (#625 added CanvasChips.swift and Wire.swift started using `CanvasChip`; main's iPhone target stopped building).
// This finds those references with a name match, no Mac needed:
//
//   node scripts/check-mobile-sources.ts   exit 1 and name the file to add to project.yml (npm run lint)
//
// Only top-level declarations (column 0) count: a nested `Entry` or a generic `T` is not a type the next file can name.
// A type name declared in two files is skipped (ambiguous); a Mac-only file that is meant to stay out of the iPhone app,
// whose type a shared file only names inside `#if os(macOS)`, goes in MAC_ONLY with the reason.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Mac files that stay out of the iPhone target on purpose (repo-relative), each with why. */
export const MAC_ONLY: Record<string, string> = {
  // RealtimeCall.swift means Foundation's `Thread` (Thread.isMainThread); ReplySnapshot's `Thread` is a Mac snapshot fixture.
  'mac/Sources/Shephrd/Views/Chat/ReplySnapshot.swift': 'its `Thread` is a name Foundation also has',
};

const DECL = /^(?:@\w+(?:\([^)]*\))?\s+)*(?:(?:public|internal|private|fileprivate|final|indirect|nonisolated)\s+)*(?:struct|class|enum|protocol|actor|typealias)\s+([A-Z]\w*)/gm;

/** Source with comments and string literals blanked, so a name in prose or a log line is not a use. */
export function code(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ')
    .replace(/"""[\s\S]*?"""/g, '""')
    .replace(/"(?:\\.|[^"\\\n])*"/g, '""');
}

export function declaredTypes(src: string): string[] {
  return [...code(src).matchAll(DECL)].map((m) => m[1]!);
}

export function listedPaths(yml: string): string[] {
  return [...yml.matchAll(/^\s*-\s*path:\s*(\S+)/gm)].map((m) => m[1]!);
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.swift')) out.push(p);
  }
  return out;
}

/** Problems found: [consumer file, type, file that declares it]. Pure over file contents so a test can feed it. */
export function check(files: Map<string, string>, shared: Set<string>, consumers: Set<string>): { problems: string[][]; missing: string[] } {
  const owners = new Map<string, string[]>();
  for (const [f, src] of files) for (const t of declaredTypes(src)) owners.set(t, [...(owners.get(t) ?? []), f]);
  const problems: string[][] = [];
  for (const f of consumers) {
    const src = files.get(f);
    if (src === undefined) continue;
    const used = new Set(code(src).match(/\b[A-Z]\w*/g) ?? []);
    for (const t of used) {
      const o = owners.get(t);
      if (!o || o.length !== 1 || shared.has(o[0]!) || consumers.has(o[0]!) || o[0]! in MAC_ONLY) continue;
      problems.push([f, t, o[0]!]);
    }
  }
  return { problems, missing: [...shared].filter((f) => !files.has(f)) };
}

function main(): void {
  const yml = fs.readFileSync(path.join(root, 'mobile/project.yml'), 'utf8');
  const shared = new Set(
    listedPaths(yml).filter((p) => p.endsWith('.swift') && p.startsWith('../mac/')).map((p) => p.slice(3)),
  );
  const files = new Map<string, string>();
  for (const f of walk(path.join(root, 'mac/Sources/Shephrd'))) files.set(path.relative(root, f), fs.readFileSync(f, 'utf8'));
  const mobile = walk(path.join(root, 'mobile/Sources')).map((f) => path.relative(root, f));
  for (const f of mobile) files.set(f, fs.readFileSync(path.join(root, f), 'utf8'));
  const { problems, missing } = check(files, shared, new Set([...shared, ...mobile]));
  const lines = [
    ...missing.map((f) => `mobile/project.yml lists ${f}, which does not exist`),
    ...problems.map(([f, t, o]) => `${f} uses ${t}, declared in ${o}, which mobile/project.yml does not compile in`),
  ];
  if (lines.length === 0) { console.log('mobile sources: every Mac file the iPhone target uses is in project.yml'); return; }
  console.error([...lines, '', 'Add the file to mobile/project.yml (group: Shared), or list it in MAC_ONLY in scripts/check-mobile-sources.ts with a reason.'].join('\n'));
  process.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
