import { parseArgs } from 'node:util';
import path from 'node:path';
import { importAtel } from './atel-import.ts';
import { action, actions, parseSince, search, sessions, summary, timeline, TelemetryQueryError, type ActionRow, type SessionRow } from './query.ts';
import { readTelemetrySettings, writeTelemetrySettings } from './settings.ts';
import { openTelemetryReadOnly, telemetryStore, type TelemetryStore } from './store.ts';

/**
 * `npm run telemetry -- <command>`: the command-line face of the telemetry store (docs/telemetry.md). Reads open the
 * database read-only, so it works while the server runs and never creates one; `--json` prints the same objects the MCP
 * tools return. Output is plain text, one line per row.
 */

const HELP = `shephrd telemetry: what the agent Sessions did, from the local telemetry store.

  sessions [--limit N] [--before ISO|2h|7d]
  summary SESSION
  timeline SESSION [--after SEQ] [--limit N]
  actions [--search TEXT] [--tool NAME] [--session ID] [--errors] [--since ISO|2h|7d] [--after SEQ] [--limit N]
  action ID [--input] [--output] [--output-limit N]
  search TEXT [--limit N]
  import-atel PROJECT_DIR [--as PROJECT]     ingest PROJECT_DIR/.atel/events.sqlite (read-only)
  settings [--enabled true|false] [--keep-sessions N] [--keep-days N]
  prune                                     apply the retention limits now

Global: --project NAME (only that project), --json. SESSION is an id or a unique prefix.`;

const t = (iso: string | null) => (iso ? iso.replace('T', ' ').replace(/\.\d+Z$/, 'Z') : '-');
const dur = (ms: number | null) => (ms === null ? '-' : ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`);
const one = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function sessionLine(s: SessionRow) {
  return `${s.id.slice(0, 8)}  ${t(s.startedAt)}  ${s.harness.padEnd(6)} ${s.project}  ${s.actions} actions${s.errors ? `, ${s.errors} errors` : ''}, ${s.prompts} prompts${s.branch ? `  [${s.branch}]` : ''}  ${one(s.name, 40)}`;
}
function actionLine(a: ActionRow) {
  return `${a.id}  ${t(a.startedAt)}  ${a.tool.padEnd(10)} ${a.status.padEnd(8)} ${dur(a.durationMs).padStart(7)}  ${one(a.summary, 100)}`;
}

function withStore<T>(write: boolean, fn: (s: TelemetryStore) => T): T {
  if (write) return fn(telemetryStore());
  const store = openTelemetryReadOnly();
  if (!store) throw new TelemetryQueryError(404, 'No telemetry recorded yet (no telemetry.sqlite in the data dir).');
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

export function runCli(argv: string[], out: (s: string) => void = console.log): number {
  const { values: v, positionals: p } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: 'boolean' },
      project: { type: 'string' },
      limit: { type: 'string' },
      before: { type: 'string' },
      after: { type: 'string' },
      search: { type: 'string' },
      tool: { type: 'string' },
      session: { type: 'string' },
      errors: { type: 'boolean' },
      since: { type: 'string' },
      input: { type: 'boolean' },
      output: { type: 'boolean' },
      'output-limit': { type: 'string' },
      as: { type: 'string' },
      enabled: { type: 'string' },
      'keep-sessions': { type: 'string' },
      'keep-days': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [cmd, ...rest] = p;
  if (!cmd || v.help || cmd === 'help') {
    out(HELP);
    return cmd || v.help ? 0 : 2;
  }
  const num = (x: string | undefined) => (x === undefined ? undefined : Number(x));
  const project = v.project;
  const emit = (data: unknown, text: () => string) => out(v.json ? JSON.stringify(data, null, 2) : text());
  try {
    switch (cmd) {
      case 'sessions': {
        const rows = withStore(false, (s) => sessions(s, { project, limit: num(v.limit), before: v.before }));
        emit({ sessions: rows }, () => (rows.length ? rows.map(sessionLine).join('\n') : 'No sessions recorded.'));
        return 0;
      }
      case 'summary': {
        const r = withStore(false, (s) => summary(s, need(rest[0], 'SESSION'), { project }));
        emit(r, () =>
          [
            sessionLine(r.session),
            `first prompt: ${one(r.firstPrompt.replace(/\s+/g, ' '), 200) || '-'}`,
            `${r.actions} actions, ${r.errors} failed, ${r.orphaned} never finished, ${dur(r.totalActionMs)} in tools`,
            ...r.byTool.map((x) => `  ${x.tool.padEnd(12)} ${String(x.count).padStart(4)}${x.errors ? `  ${x.errors} failed` : ''}  ${dur(x.totalMs)}`),
            ...(r.slowest.length ? ['slowest:', ...r.slowest.map((a) => `  ${actionLine(a)}`)] : []),
            ...(r.failed.length ? ['failed:', ...r.failed.map((a) => `  ${actionLine(a)}`)] : []),
          ].join('\n'),
        );
        return 0;
      }
      case 'timeline': {
        const r = withStore(false, (s) => timeline(s, need(rest[0], 'SESSION'), { project, after: num(v.after), limit: num(v.limit) }));
        emit(r, () => [...r.entries.map((e) => `${String(e.seq).padStart(6)}  ${t(e.at)}  ${e.type.padEnd(13)} ${e.tool ?? ''}${e.text ? `  ${one(e.text.replace(/\s+/g, ' '), 120)}` : ''}`), ...(r.next ? [`-- more: --after ${r.next}`] : [])].join('\n'));
        return 0;
      }
      case 'actions': {
        const r = withStore(false, (s) => actions(s, { project, session: v.session, tool: v.tool, search: v.search, errors: v.errors, since: parseSince(v.since), after: num(v.after), limit: num(v.limit) }));
        emit(r, () => (r.actions.length ? [...r.actions.map(actionLine), ...(r.next ? [`-- more: --after ${r.next}`] : [])].join('\n') : 'No matching actions.'));
        return 0;
      }
      case 'action': {
        const r = withStore(false, (s) => action(s, need(rest[0], 'ID'), { project, input: v.input, output: v.output, outputLimit: num(v['output-limit']) }));
        emit(r, () => [actionLine(r), ...(r.input !== undefined ? ['--- input', r.input] : []), ...(r.output !== undefined ? ['--- output', r.output, ...(r.outputTruncated ? ['[cut]'] : [])] : [])].join('\n'));
        return 0;
      }
      case 'search': {
        const r = withStore(false, (s) => search(s, need(rest.join(' '), 'TEXT'), { project, limit: num(v.limit) }));
        emit({ hits: r }, () => (r.length ? r.map((h) => `${t(h.at)}  ${h.kind.padEnd(6)} ${h.sessionId.slice(0, 8)}  ${h.kind === 'action' ? `${h.ref}  ` : ''}${one(h.text.replace(/\s+/g, ' '), 100)}`).join('\n') : 'No matches.') );
        return 0;
      }
      case 'import-atel': {
        const dir = path.resolve(need(rest[0], 'PROJECT_DIR'));
        const r = withStore(true, (s) => importAtel(s, dir, v.as ?? path.basename(dir)));
        emit(r, () => `Imported ${r.sessions} sessions, ${r.events} events, ${r.actions} actions from ${dir}/.atel/events.sqlite.`);
        return 0;
      }
      case 'settings': {
        const patch: Record<string, unknown> = {};
        if (v.enabled !== undefined) patch.enabled = v.enabled === 'true';
        if (v['keep-sessions']) patch.keepSessions = num(v['keep-sessions']);
        if (v['keep-days']) patch.keepDays = num(v['keep-days']);
        const s = Object.keys(patch).length ? writeTelemetrySettings(patch) : readTelemetrySettings();
        emit(s, () => `capture ${s.enabled ? 'on' : 'off'}; keeps the newest ${s.keepSessions} sessions per project, none older than ${s.keepDays} days`);
        return 0;
      }
      case 'prune': {
        const n = withStore(true, (s) => s.prune());
        emit({ removed: n }, () => `Removed ${n} sessions.`);
        return 0;
      }
      default:
        out(`Unknown command "${cmd}".\n\n${HELP}`);
        return 2;
    }
  } catch (err) {
    if (err instanceof TelemetryQueryError) {
      out(`telemetry: ${err.message}`);
      return err.status === 404 ? 4 : 2;
    }
    out(`telemetry: ${(err as Error).message}`);
    return 1;
  }
}

function need(v: string | undefined, name: string): string {
  if (!v) throw new TelemetryQueryError(400, `${name} is required`);
  return v;
}
