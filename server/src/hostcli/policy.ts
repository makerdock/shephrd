/**
 * The host_cli allowlist (docs/API.md "Host CLI"): which commands of the server's logged-in CLIs a cloud Session's box may
 * borrow. Pure: `decide(tool, args)` never runs anything.
 *
 * Not a deny list. A command runs only when its whole path (`vercel env ls`) is in `COMMANDS`, every flag is one that
 * command lists (so `--json` on `railway variables`, `--token`, `--cwd`, `--follow`, `-e` where it isn't listed are all
 * refused, as is any combined short flag like `-fy`), every value and positional matches a conservative charset, and
 * nothing comes before the command (`railway --json logs` is refused: global flags are not a way round the table).
 * The argv that is run is built from the parsed pieces, never from the raw string, and it is never joined into a shell
 * line (`run.ts` spawns with an argv array and no shell), so `;`, `&&`, `$(…)` and backticks are inert text; they are
 * refused anyway by the charset so a typo does not turn into a confusing CLI error.
 *
 * Verdicts: `allow` (read-only, runs at once), `approve` (a mutation: runs only after a Needs-you card is answered yes,
 * `prod` marks the ones the Workspace agent may not approve for the user), `deny` (never, with the reason the box hears).
 */

export type HostTool = 'railway' | 'vercel' | 'gh';
export const HOST_TOOLS: readonly HostTool[] = ['railway', 'vercel', 'gh'];

export type Decision =
  | {
      verdict: 'allow' | 'approve';
      tool: HostTool;
      /** What is executed, after the binary name. */
      argv: string[];
      /** The command as the box wrote it (and the card shows it): `railway redeploy --service api`. */
      display: string;
      prod: boolean;
      timeoutMs: number;
      /** A command that streams until stopped (logs): running out of time is a normal end, not a failure. */
      stream: boolean;
      /** The output is JSON from which only the key names are returned (`railway variables`: never a value). */
      keysOnly: boolean;
      /** Needs `.vercel/project.json` in the repo root (the project link) to run. */
      needsVercelLink: boolean;
      /** The command, for the audit and the card: `railway variables set`. */
      name: string;
      /** What the command changes, in words, for the card (mutations only). */
      effect: string | null;
    }
  | { verdict: 'deny'; reason: string };

/** The permission card's tool name, and the word its title carries when it is a production change (`isProdPrompt`). */
export const HOST_CLI_TOOL = 'HostCli';
export const PROD_MARK = 'PRODUCTION';

export type Runnable = Exclude<Decision, { verdict: 'deny' }>;

export const DEFAULT_TIMEOUT_MS = 60_000;
export const STREAM_TIMEOUT_MS = 20_000;

const MAX_ARGS = 40;
const MAX_ARG_CHARS = 500;
/** A flag value or positional: no shell metacharacters, no quotes, no leading dash. */
const SAFE = /^[A-Za-z0-9_@][A-Za-z0-9_.:/@+,=%~ -]{0,299}$/;
/** A NAME=value pair for `variables set`: the value is free text, but one line, with no control characters. */
const KV = /^[A-Za-z_][A-Za-z0-9_]{0,127}=[^\x00-\x1f\x7f]{0,4000}$/;
const INT = /^[0-9]{1,5}$/;

type FlagKind = 'bool' | 'value' | 'int';

interface Cmd {
  /** The command path the box types (`['env', 'ls']`). */
  path: string[];
  mode: 'read' | 'mutate';
  /** Flags this command takes, as typed (`--service`, `-s`). */
  flags: Record<string, FlagKind>;
  /** Positional arguments: how many and the pattern (default `SAFE`). */
  positionals?: { max: number; re?: RegExp; what?: string };
  /** The path actually executed, when it differs (`variables list` → `variables`). */
  runAs?: string[];
  /** Flags added to what is executed (not offered to the box). */
  force?: string[];
  stream?: boolean;
  keysOnly?: boolean;
  needsVercelLink?: boolean;
  timeoutMs?: number;
  /** Whether a mutation is a production one, from the parsed command. Default: every mutation is. */
  prod?: (p: Parsed) => boolean;
  effect?: string;
}

interface Parsed {
  /** Flag → value ('' for a boolean). */
  flags: Map<string, string>;
  positionals: string[];
}

const flagAny = (p: Parsed, ...names: string[]) => names.some((n) => p.flags.has(n));
const flagVal = (p: Parsed, ...names: string[]) => names.map((n) => p.flags.get(n)).find((v) => v !== undefined);
const PRODISH = /^prod(uction)?$/i;
const PRODISH_LOOSE = /prod/i;

/** Railway: a mutation is not prod only when an environment is named and it doesn't look like production. */
const railwayProd = (p: Parsed) => {
  const env = flagVal(p, '--environment', '-e');
  return !env || PRODISH_LOOSE.test(env);
};
/** Vercel env add / rm: prod unless the target environment is named and isn't production. */
const vercelEnvProd = (p: Parsed) => {
  const env = p.positionals[1];
  return !env || PRODISH.test(env);
};

const RAILWAY_SCOPE = { '--service': 'value', '-s': 'value', '--environment': 'value', '-e': 'value' } as const;

const COMMANDS: Record<HostTool, Cmd[]> = {
  railway: [
    { path: ['whoami'], mode: 'read', flags: {} },
    { path: ['status'], mode: 'read', flags: { '--json': 'bool' } },
    {
      path: ['logs'],
      mode: 'read',
      stream: true,
      timeoutMs: STREAM_TIMEOUT_MS,
      flags: { ...RAILWAY_SCOPE, '--deployment': 'bool', '-d': 'bool', '--build': 'bool', '-b': 'bool', '--json': 'bool', '--lines': 'int', '-n': 'int', '--since': 'value', '--until': 'value', '--filter': 'value' },
    },
    // Values never leave: the CLI is run with --json and only the names are returned (`keysOnly`).
    { path: ['variables'], mode: 'read', flags: { ...RAILWAY_SCOPE }, force: ['--json'], keysOnly: true },
    { path: ['variables', 'list'], runAs: ['variables'], mode: 'read', flags: { ...RAILWAY_SCOPE }, force: ['--json'], keysOnly: true },
    { path: ['deployment', 'list'], mode: 'read', flags: { ...RAILWAY_SCOPE, '--json': 'bool', '--limit': 'int' } },
    { path: ['deployments'], runAs: ['deployment', 'list'], mode: 'read', flags: { ...RAILWAY_SCOPE, '--json': 'bool', '--limit': 'int' } },
    { path: ['redeploy'], mode: 'mutate', flags: { ...RAILWAY_SCOPE, '--yes': 'bool', '-y': 'bool' }, prod: railwayProd, effect: 'Redeploys the latest deployment of the service' },
    {
      path: ['variables', 'set'],
      mode: 'mutate',
      flags: { ...RAILWAY_SCOPE, '--skip-deploys': 'bool' },
      positionals: { max: 20, re: KV, what: 'NAME=value' },
      prod: railwayProd,
      effect: 'Sets environment variables (and normally redeploys)',
    },
    { path: ['domain'], mode: 'mutate', flags: { '--service': 'value', '-s': 'value' }, positionals: { max: 1 }, prod: () => true, effect: 'Adds a domain to the service' },
  ],
  vercel: [
    { path: ['whoami'], mode: 'read', flags: {} },
    { path: ['ls'], runAs: ['ls'], mode: 'read', flags: { '--json': 'bool', '--prod': 'bool', '--next': 'value' }, positionals: { max: 1 }, needsVercelLink: true },
    { path: ['list'], runAs: ['ls'], mode: 'read', flags: { '--json': 'bool', '--prod': 'bool', '--next': 'value' }, positionals: { max: 1 }, needsVercelLink: true },
    { path: ['inspect'], mode: 'read', flags: { '--json': 'bool' }, positionals: { max: 1 }, needsVercelLink: true },
    {
      path: ['logs'],
      mode: 'read',
      stream: true,
      timeoutMs: STREAM_TIMEOUT_MS,
      flags: { '--json': 'bool', '--limit': 'int', '--since': 'value', '--until': 'value', '--level': 'value', '--query': 'value' },
      positionals: { max: 1 },
      needsVercelLink: true,
    },
    { path: ['env', 'ls'], mode: 'read', flags: {}, positionals: { max: 2 }, needsVercelLink: true },
    { path: ['env', 'list'], runAs: ['env', 'ls'], mode: 'read', flags: {}, positionals: { max: 2 }, needsVercelLink: true },
    { path: ['project', 'ls'], mode: 'read', flags: { '--json': 'bool' }, needsVercelLink: true },
    { path: ['domains', 'ls'], mode: 'read', flags: {}, needsVercelLink: true },
    {
      path: ['deploy'],
      mode: 'mutate',
      flags: { '--prod': 'bool', '--target': 'value', '--yes': 'bool', '-y': 'bool', '--force': 'bool' },
      needsVercelLink: true,
      prod: (p) => flagAny(p, '--prod') || PRODISH.test(flagVal(p, '--target') ?? ''),
      effect: "Deploys the Shephrd server's checkout of the repo (not the Session's branch)",
    },
    {
      path: ['redeploy'],
      mode: 'mutate',
      flags: { '--target': 'value', '--yes': 'bool', '-y': 'bool' },
      positionals: { max: 1 },
      needsVercelLink: true,
      prod: (p) => PRODISH.test(flagVal(p, '--target') ?? ''),
      effect: 'Rebuilds an existing deployment',
    },
    { path: ['rollback'], mode: 'mutate', flags: { '--yes': 'bool', '-y': 'bool' }, positionals: { max: 1 }, needsVercelLink: true, prod: () => true, effect: 'Rolls production back to an earlier deployment' },
    { path: ['promote'], mode: 'mutate', flags: { '--yes': 'bool', '-y': 'bool' }, positionals: { max: 1 }, needsVercelLink: true, prod: () => true, effect: 'Promotes a deployment to production' },
    {
      path: ['env', 'add'],
      mode: 'mutate',
      flags: { '--value': 'value', '--yes': 'bool', '-y': 'bool', '--force': 'bool' },
      positionals: { max: 3 },
      needsVercelLink: true,
      prod: vercelEnvProd,
      effect: 'Adds an environment variable to the project',
    },
    { path: ['env', 'rm'], mode: 'mutate', flags: { '--yes': 'bool', '-y': 'bool' }, positionals: { max: 3 }, needsVercelLink: true, prod: vercelEnvProd, effect: 'Removes an environment variable from the project' },
    { path: ['domains', 'add'], mode: 'mutate', flags: { '--force': 'bool' }, positionals: { max: 2 }, needsVercelLink: true, prod: () => true, effect: 'Adds a domain to the project' },
    { path: ['domains', 'rm'], mode: 'mutate', flags: { '--yes': 'bool', '-y': 'bool' }, positionals: { max: 1 }, needsVercelLink: true, prod: () => true, effect: 'Removes a domain' },
    { path: ['alias', 'set'], mode: 'mutate', flags: {}, positionals: { max: 2 }, needsVercelLink: true, prod: () => true, effect: 'Points an alias (a domain) at a deployment' },
  ],
  gh: [
    { path: ['auth', 'status'], mode: 'read', flags: {} },
    { path: ['pr', 'list'], mode: 'read', flags: { '--json': 'value', '--limit': 'int', '-L': 'int', '--state': 'value', '-s': 'value', '--base': 'value', '-B': 'value', '--head': 'value', '-H': 'value' } },
    { path: ['pr', 'view'], mode: 'read', flags: { '--json': 'value', '--comments': 'bool' }, positionals: { max: 1 } },
    { path: ['pr', 'status'], mode: 'read', flags: { '--json': 'value' } },
    { path: ['pr', 'checks'], mode: 'read', flags: { '--json': 'value', '--required': 'bool' }, positionals: { max: 1 } },
    { path: ['issue', 'list'], mode: 'read', flags: { '--json': 'value', '--limit': 'int', '-L': 'int', '--state': 'value', '-s': 'value' } },
    { path: ['issue', 'view'], mode: 'read', flags: { '--json': 'value', '--comments': 'bool' }, positionals: { max: 1 } },
    { path: ['run', 'list'], mode: 'read', flags: { '--json': 'value', '--limit': 'int', '-L': 'int', '--branch': 'value', '-b': 'value', '--workflow': 'value', '-w': 'value', '--status': 'value', '-s': 'value' } },
    { path: ['run', 'view'], mode: 'read', flags: { '--json': 'value', '--log': 'bool', '--log-failed': 'bool', '--job': 'value', '-j': 'value' }, positionals: { max: 1, re: /^[0-9]{1,20}$/, what: 'a run id' } },
    { path: ['workflow', 'list'], mode: 'read', flags: { '--json': 'value', '--all': 'bool', '-a': 'bool' } },
    { path: ['release', 'list'], mode: 'read', flags: { '--json': 'value', '--limit': 'int', '-L': 'int' } },
    { path: ['release', 'view'], mode: 'read', flags: { '--json': 'value' }, positionals: { max: 1 } },
    { path: ['run', 'rerun'], mode: 'mutate', flags: { '--failed': 'bool', '--job': 'value', '-j': 'value' }, positionals: { max: 1, re: /^[0-9]{1,20}$/, what: 'a run id' }, prod: () => false, effect: 'Re-runs a GitHub Actions run' },
    { path: ['run', 'cancel'], mode: 'mutate', flags: {}, positionals: { max: 1, re: /^[0-9]{1,20}$/, what: 'a run id' }, prod: () => false, effect: 'Cancels a GitHub Actions run' },
    { path: ['workflow', 'run'], mode: 'mutate', flags: { '--ref': 'value', '-r': 'value' }, positionals: { max: 1 }, prod: () => false, effect: 'Starts a GitHub Actions workflow (it may deploy)' },
  ],
};

/** Subcommands we name in the refusal because a Session will try them first; everything else unlisted is refused too. */
const NEVER: Record<HostTool, Record<string, string>> = {
  railway: {
    login: 'Logging in or out is never done from a box.',
    logout: 'Logging in or out is never done from a box.',
    run: '`railway run` runs a command with the project\'s secrets in its environment; it is not available.',
    shell: '`railway shell` opens a shell with the project\'s secrets; it is not available.',
    ssh: 'No shell access to services.',
    connect: 'No database shells.',
    up: '`railway up` would upload the server\'s checkout, not your branch; ask for a redeploy instead.',
    link: 'The server\'s project link is not changed from a box.',
    unlink: 'The server\'s project link is not changed from a box.',
    init: 'Creating projects is not available.',
    delete: 'Deleting is not available.',
    down: 'Taking a deployment down is not available.',
  },
  vercel: {
    login: 'Logging in or out is never done from a box.',
    logout: 'Logging in or out is never done from a box.',
    env: '`vercel env` takes ls, add or rm only; `env pull` writes secret values and is never available.',
    pull: '`vercel pull` writes secret values to disk; it is not available.',
    link: 'The server\'s project link is not changed from a box.',
    dev: 'Not available.',
    build: 'Not available.',
    switch: 'The server\'s team is not changed from a box.',
    teams: 'Not available.',
    tokens: 'Tokens are never available.',
    token: 'Tokens are never available.',
    remove: 'Removing is not available.',
    rm: 'Removing is not available.',
  },
  gh: {
    auth: '`gh auth` takes `status` only; tokens are never available.',
    api: '`gh api` is arbitrary access to the GitHub API; it is not available.',
    secret: 'Secrets are never available.',
    ssh: 'Not available.',
    repo: 'Only reading is available, through the PR / run / release commands.',
    codespace: 'Not available.',
    extension: 'Not available.',
    alias: 'Not available.',
    config: 'Not available.',
  },
};

const quote = (a: string) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : JSON.stringify(a));
const deny = (reason: string): Decision => ({ verdict: 'deny', reason });

/** The box's `args` as an argv, or the reason it is not one. */
export function cleanArgs(args: unknown): string[] | string {
  if (!Array.isArray(args)) return 'args must be an array of strings (an argv), e.g. ["logs", "--service", "api"]';
  if (args.length === 0) return 'args is empty: give a command, e.g. ["status"]';
  if (args.length > MAX_ARGS) return `at most ${MAX_ARGS} arguments`;
  for (const a of args) {
    if (typeof a !== 'string') return 'every argument must be a string';
    if (a.length > MAX_ARG_CHARS) return `an argument is over ${MAX_ARG_CHARS} characters`;
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x08\x0b-\x1f\x7f]/.test(a)) return 'arguments may not contain control characters';
  }
  return args as string[];
}

/** The command table entry whose path is the longest prefix of the leading non-flag words. */
function match(tool: HostTool, words: string[]): Cmd | undefined {
  let best: Cmd | undefined;
  for (const c of COMMANDS[tool]) {
    if (c.path.length > words.length) continue;
    if (c.path.every((w, i) => words[i] === w) && (!best || c.path.length > best.path.length)) best = c;
  }
  return best;
}

export function decide(tool: unknown, rawArgs: unknown): Decision {
  if (typeof tool !== 'string' || !(HOST_TOOLS as readonly string[]).includes(tool)) return deny(`tool must be one of ${HOST_TOOLS.join(', ')}`);
  const t = tool as HostTool;
  const args = cleanArgs(rawArgs);
  if (typeof args === 'string') return deny(args);

  // Everything before the first flag is the command. A flag first (`railway --json logs`) is refused: no global flags.
  const lead: string[] = [];
  for (const a of args) {
    if (a.startsWith('-')) break;
    lead.push(a);
  }
  if (lead.length === 0) return deny(`${t}: start with a command, e.g. ${COMMANDS[t].find((c) => c.mode === 'read')!.path.join(' ')}; flags go after it`);
  const cmd = match(t, lead);
  if (!cmd) {
    const why = NEVER[t][lead[0]!];
    const offered = COMMANDS[t].map((c) => c.path.join(' ')).join(', ');
    return deny(`${t} ${lead.slice(0, 2).join(' ')} is not available from a box.${why ? ` ${why}` : ''} Available: ${offered}.`);
  }

  const rest = args.slice(cmd.path.length);
  const parsed: Parsed = { flags: new Map(), positionals: [] };
  const posRe = cmd.positionals?.re ?? SAFE;
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]!;
    if (tok === '--') return deny('`--` is not accepted');
    if (!tok.startsWith('-')) {
      if (parsed.positionals.length >= (cmd.positionals?.max ?? 0)) return deny(`${t} ${cmd.path.join(' ')}: unexpected argument ${JSON.stringify(tok.slice(0, 60))}${cmd.positionals ? '' : ' (it takes none)'}`);
      if (!posRe.test(tok)) return deny(`${t} ${cmd.path.join(' ')}: argument ${JSON.stringify(tok.slice(0, 60))} is not ${cmd.positionals?.what ?? 'a plain value (letters, digits and . _ : / @ + , = % ~ - only)'}`);
      parsed.positionals.push(tok);
      continue;
    }
    const eq = tok.startsWith('--') ? tok.indexOf('=') : -1;
    const name = eq > 0 ? tok.slice(0, eq) : tok;
    const kind = Object.hasOwn(cmd.flags, name) ? cmd.flags[name] : undefined;
    if (!kind) return deny(`${t} ${cmd.path.join(' ')}: ${name} is not allowed${hintFor(cmd, name)}. Allowed flags: ${Object.keys(cmd.flags).join(' ') || 'none'}.`);
    if (parsed.flags.has(name)) return deny(`${name} given twice`);
    if (kind === 'bool') {
      if (eq > 0) return deny(`${name} takes no value`);
      parsed.flags.set(name, '');
      continue;
    }
    const value = eq > 0 ? tok.slice(eq + 1) : rest[++i];
    if (value === undefined) return deny(`${name} needs a value`);
    if (kind === 'int' ? !INT.test(value) : !SAFE.test(value)) return deny(`${name}: ${JSON.stringify(value.slice(0, 60))} is not ${kind === 'int' ? 'a number' : 'a plain value (letters, digits and . _ : / @ + , = % ~ - only)'}`);
    parsed.flags.set(name, value);
  }

  // Rebuild the argv from the parsed pieces: flags in the order given, then positionals, never the raw tokens' shape.
  const argv = [...(cmd.runAs ?? cmd.path)];
  for (const [f, v] of parsed.flags) argv.push(...(v === '' ? [f] : [f, v]));
  argv.push(...parsed.positionals);
  if (cmd.force) argv.push(...cmd.force);

  const mutate = cmd.mode === 'mutate';
  return {
    verdict: mutate ? 'approve' : 'allow',
    tool: t,
    argv,
    display: `${t} ${args.map(quote).join(' ')}`,
    prod: mutate ? (cmd.prod ? cmd.prod(parsed) : true) : false,
    timeoutMs: cmd.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    stream: cmd.stream === true,
    keysOnly: cmd.keysOnly === true,
    needsVercelLink: cmd.needsVercelLink === true && t === 'vercel',
    name: `${t} ${cmd.path.join(' ')}`,
    effect: mutate ? (cmd.effect ?? null) : null,
  };
}

/** A pointed hint for the flags a Session reaches for first. */
function hintFor(cmd: Cmd, flag: string): string {
  if (/^--(follow|tail)$|^-f$/.test(flag)) return ' (following is not available: logs are read for a few seconds; narrow with --since / --lines)';
  if (/^--(token|api-key|apikey|auth-token)$|^-t$/.test(flag)) return ' (credentials are never passed from a box: the server uses its own login)';
  if (flag === '--json' && cmd.keysOnly) return ' (variables always come back as names only; values are never returned)';
  if (flag === '--kv' || flag === '--set') return ' (values are never returned; to set one use the `variables set` command)';
  if (/^--(cwd|local-config|global-config|scope|repo|team|project)$|^-(R|S|A)$/.test(flag)) return ` (the project is the Workspace's linked repo on the server; it is not chosen from a box)`;
  return '';
}

/** Whether a Needs-you card for this decision names production (the Workspace agent may not approve those). */
export function isProd(d: Decision): boolean {
  return d.verdict === 'approve' && d.prod;
}
