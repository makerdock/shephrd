/**
 * Headless pairing: `npm run pair -- --scope full|phone [--name X]` (or `shephrd pair …` once `scripts/shephrd` is
 * linked). Opens a pairing code on the server running on this machine (`POST /api/lan/pairing {scope}` on
 * 127.0.0.1:$SHEPHRD_PORT, default 4848, with `X-Shephrd: 1` like every other loopback write) and prints it as a
 * terminal QR code, the link and the code.
 *
 * - `--scope phone` (default): `shephrd-mobile://pair?url&code&fp&name`, for the iPhone app.
 * - `--scope full`: `shephrd://pair?url&code&fp&name`, for the Mac app driving this server. A full-scope code can only be
 *   opened from here (a shell on the box) or by an already-paired full-scope Mac.
 * - `--name X`: the name the app shows for this server; replaces the server's own (`SHEPHRD_SERVER_NAME` / hostname).
 * - `--json`: print `{link, code, expiresAt, scope}` instead (no QR code), for scripts.
 *
 * `npm run pair --scope full` (no `--`) is the easy mistake: npm keeps `--scope`, `--name`, `--port` and `--json` as its
 * own config and hands the script none of them, only `npm_config_<flag>` in the environment. Under `npm run pair` those
 * are read back (argv still wins), so the Mac code isn't silently swapped for a phone one.
 *
 * The link itself is built by the server (`server/src/lan/link.ts`); this only swaps `name`. Runs on Node 24 type
 * stripping, like the server. The QR code comes from `qrcode-terminal` (root dependency); without it the link is still
 * printed.
 */
import type { LanPairing, LanScope, LanStatus, ServerInfo } from '@shephrd/shared';
import { withName } from '../server/src/lan/link.ts';

type Args = { scope: LanScope; name: string | null; port: number; json: boolean };

const USAGE = `Usage: npm run pair -- [--scope phone|full] [--name <server name>] [--port <port>] [--json]
       shephrd pair [--scope phone|full] [--name <server name>] [--port <port>] [--json]

Opens a pairing code on the Shephrd server running on this machine and prints a QR code and link.
  --scope phone   the iPhone app (default): shephrd-mobile://pair?…
  --scope full    the Mac app, full control of this server: shephrd://pair?…
  --name          the name the app shows for this server (default: SHEPHRD_SERVER_NAME or the hostname)
  --port          the server's API port (default: SHEPHRD_PORT or 4848)
  --json          print {link, code, expiresAt, scope, warning?} as JSON, no QR code`;

function fail(message: string): never {
  console.error(`shephrd pair: ${message}`);
  process.exit(1);
}

export function parseArgs(argv: string[], env = process.env): Args {
  const args: Args = { scope: 'phone', name: null, port: Number(env.SHEPHRD_PORT ?? 4848), json: false };
  if (env.npm_lifecycle_event === 'pair') {
    // Flags npm swallowed (see the header). A `scope` from an .npmrc is a package scope like `@acme`: ignored.
    const scope = env.npm_config_scope;
    if (scope === 'phone' || scope === 'full') args.scope = scope;
    const name = env.npm_config_name?.trim();
    if (name) args.name = name.slice(0, 64);
    const port = env.npm_config_port;
    // `--port 4849` reaches npm as a bare flag (`true`) with the number lost; `--port=4849` keeps it.
    if (port && !/^\d+$/.test(port)) fail(`pass the port after --: npm run pair -- --port <port>`);
    if (port) args.port = Number(port);
    if (env.npm_config_json === 'true') args.json = true;
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const [flag, inline] = a.startsWith('--') && a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
    const value = () => inline ?? argv[++i] ?? fail(`${flag} needs a value\n\n${USAGE}`);
    if (flag === '--scope') {
      const s = value();
      if (s !== 'phone' && s !== 'full') fail(`--scope must be 'phone' or 'full', not '${s}'`);
      args.scope = s;
    } else if (flag === '--name') {
      const n = value().trim();
      if (!n) fail('--name must not be empty');
      args.name = n.slice(0, 64);
    } else if (flag === '--port') {
      args.port = Number(value());
    } else if (flag === '--json') {
      args.json = true;
    } else if (flag === '-h' || flag === '--help') {
      console.log(USAGE);
      process.exit(0);
    } else {
      fail(`unknown option '${a}'\n\n${USAGE}`);
    }
  }
  if (!Number.isInteger(args.port) || args.port <= 0 || args.port >= 65536) fail(`bad port '${args.port}'`);
  return args;
}

async function call(port: number, method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  let res: Response;
  try {
    // fetch sends `Host: 127.0.0.1:<port>`, a loopback name, as http/guard.ts requires.
    res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'X-Shephrd': '1', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    fail(`no Shephrd server on 127.0.0.1:${port}. Start it first (npm start, or its service), or pass --port.`);
  }
  let json: any = null;
  try {
    json = await res.json();
  } catch {}
  return { status: res.status, json };
}

async function qr(text: string): Promise<string | null> {
  try {
    // Through a variable: the package has no types, and a missing install must not stop the link being printed.
    const pkg = 'qrcode-terminal';
    const mod: any = await import(pkg);
    const q = mod.default ?? mod;
    return await new Promise((resolve) => q.generate(text, { small: true }, (out: string) => resolve(out)));
  } catch {
    return null;
  }
}

const pretty = (code: string) => (code.length === 10 ? `${code.slice(0, 5)}-${code.slice(5)}` : code);

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const opened = await call(args.port, 'POST', '/api/lan/pairing', { scope: args.scope });
  if (opened.status === 409) {
    // Not listening: say why (off, or on but failed to bind).
    const st = (await call(args.port, 'GET', '/api/lan')).json as LanStatus | null;
    if (st?.enabled && st.error) fail(`the LAN listener is on but not listening: ${st.error}`);
    fail(
      'the LAN listener is off. Turn it on with SHEPHRD_LAN=1 in the server\'s environment (and restart it), or from the Mac app ' +
        '(Settings → Phone), or: curl -X PUT -H "X-Shephrd: 1" -H "Content-Type: application/json" ' +
        `-d '{"enabled":true}' http://127.0.0.1:${args.port}/api/lan`,
    );
  }
  if (opened.status !== 200) fail(`the server refused (${opened.status}): ${opened.json?.error ?? 'no details'}`);
  const pairing = (opened.json as LanStatus).pairing as LanPairing | null;
  if (!pairing) fail('the server opened no pairing (is it an older version?)');
  const warning = ((await call(args.port, 'GET', '/api/server')).json as ServerInfo | null)?.hostWarning ?? null;
  const link = args.name ? withName(pairing.link, args.name) : pairing.link;

  if (args.json) {
    console.log(JSON.stringify({ link, code: pairing.code, expiresAt: pairing.expiresAt, scope: pairing.scope, ...(warning ? { warning } : {}) }, null, 2));
    return;
  }
  const code = await qr(link);
  console.log(code ?? '(no QR code: run `npm ci` at the repo root for qrcode-terminal)');
  const minutes = Math.max(1, Math.round((pairing.expiresAt - Date.now()) / 60_000));
  console.log(
    pairing.scope === 'full'
      ? 'Full control of this server, for the Shephrd Mac app: open this link on the Mac.'
      : 'For the Shephrd iPhone app: scan the QR code with the iPhone camera, or type the code in the app.\n' +
          'For the Mac app instead: npm run pair -- --scope full (or shephrd pair --scope full).',
  );
  console.log(`\n  ${link}\n`);
  console.log(`  Code ${pretty(pairing.code)} · single use · expires in ${minutes} min`);
  if (warning) console.log(`\n  Warning: ${warning}`);
}

// Run only as a script (`node scripts/pair.ts`), so the argument parser can be imported.
if (import.meta.main) await main();
