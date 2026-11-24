/**
 * Publishes the two example artifacts into a Workspace, so the Mac and iPhone viewers have something to open:
 * `docs/plans/speed.md` (Markdown, rendered to HTML) and `docs/artifacts/examples/speed-report.html` (a self-contained
 * HTML report with an inline SVG chart and a little JS).
 *
 *   npm run demo:artifacts -w @shephrd/server -- <workspaceId>
 *
 * It writes through the store into Shephrd's data dir (`SHEPHRD_DATA_DIR`, default `~/.shephrd`), owned by the Workspace
 * agent. A running server lists them on the next `GET /api/artifacts` (the apps re-read when a project opens).
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { publishArtifact } from '../src/artifacts/store.ts';

const workspaceId = process.argv[2];
if (!workspaceId) {
  console.error('usage: npm run demo:artifacts -w @shephrd/server -- <workspaceId>   (ids: curl -s 127.0.0.1:4848/api/state | jq ".workspaces[].id")');
  process.exit(2);
}
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const pub = { workspaceId, orchestratorId: null, ownerName: 'Workspace agent', isWorkspaceAgent: true, roots: [repo] };

for (const [title, rel, kind, summary] of [
  ['Plan: make Shephrd faster', 'docs/plans/speed.md', 'plan', 'Measured speed plan, rendered from Markdown'],
  ['Where Shephrd’s time goes', 'docs/artifacts/examples/speed-report.html', 'report', 'Example HTML report: stats, a chart, a table'],
] as const) {
  const { artifact } = publishArtifact({ title, path: rel, cwd: repo, kind, summary }, pub);
  console.log(`${artifact.id}  ${artifact.format.padEnd(8)}  ${artifact.title}  →  http://127.0.0.1:4848${artifact.path}`);
}
