/**
 * Runs the public artifact host on its own, against a throwaway data dir, with two example artifacts published, so you
 * can open it in a browser and leave a comment. Comments are printed (and appended to `<dir>/reports.log`) where the real
 * server would hand them to the Workspace agent as a `[report]`.
 *
 *   npm run demo:public-host -w @shephrd/server -- [--port 4850] [--password secret] [--dir /tmp/dir]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
};
const dir = arg('dir', fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-public-host-demo-')));
process.env.SHEPHRD_DATA_DIR = dir;
process.env.SHEPHRD_PUBLIC_HOST_PORT = arg('port', '4850');
process.env.SHEPHRD_PUBLIC_HOST_BIND = arg('bind', '127.0.0.1');
process.env.SHEPHRD_PUBLIC_HOST_PASSWORD = arg('password', 'demo-pass-word');

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { publishArtifact } = await import('../src/artifacts/store.ts');
const { PublicHost } = await import('../src/public-host/listener.ts');

const pub = { workspaceId: 'demo', orchestratorId: 'demo:t2', ownerName: 'Speed plan', isWorkspaceAgent: false, roots: [repo] };
for (const [title, rel, kind, summary] of [
  ['Where Shephrd’s time goes', 'docs/artifacts/examples/speed-report.html', 'report', 'Example HTML report: stats, a chart, a table'],
  ['Cloud agents: plan', 'docs/plans/cloud-agents.md', 'plan', 'The plan for Sessions in Instabox boxes, rendered from Markdown'],
] as const) {
  const { artifact } = publishArtifact({ title, path: rel, cwd: repo, kind, summary }, pub);
  console.log(`${artifact.id}  ${artifact.title}`);
}

const host = new PublicHost({
  dir: path.join(dir, 'public-host'),
  deps: {
    workspaceName: () => 'shephrd',
    deliver: (workspaceId, text) => {
      const line = `[report] ${text}\n`;
      fs.appendFileSync(path.join(dir, 'reports.log'), line);
      console.log(`\n→ Workspace agent (${workspaceId}):\n${line}`);
      return true;
    },
  },
});
await host.setEnabled(true);
const s = host.status();
console.log(`public host: ${s.running ? 'running' : `NOT running (${s.error})`}\n  ${s.urls.join('\n  ')}\n  password: ${s.password}\n  data: ${dir}`);
