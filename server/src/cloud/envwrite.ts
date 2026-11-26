/**
 * `request_secret` from a cloud box (#188): the script that writes the pasted value into the **box's** env file,
 * `~/.config/shephrd/env`, and the writer the secret request (`secrets/requests.ts`) calls when the user saves.
 *
 * The value only ever travels inside the script, base64'd, and the script goes to the box on **stdin**
 * (`BoxProvider.exec` → `instabox exec --stdin -- bash -s`), never in argv, so it isn't in `ps` on the Mac or the box.
 * The script:
 * - `umask 077`, creates `~/.config/shephrd` (0700), refuses an env file that is a symlink or not a regular file;
 * - drops every existing `NAME=` / `export NAME=` line and appends the new one (other lines kept), through a temp file in
 *   the same folder and `mv -f`, so a reader never sees half a file; the result is 0600;
 * - never runs `set -x`, never echoes the value, and prints only `SHEPHRD_ENV_OK` on success.
 * Errors from it are the box's stderr, passed through `redact` and length-capped before they reach a reply.
 */
import { checkName, checkValue, formatValue } from '../secrets/envfile.ts';
import type { BoxProvider } from './provider.ts';
import { redact } from './secrets.ts';

/** Where a box's secrets go: what the tool reports as `path`. Agents `source` it (or read it) in the box. */
export const BOX_ENV_PATH = '~/.config/shephrd/env';
const OK = 'SHEPHRD_ENV_OK';
const MAX_ERR = 300;

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

export class BoxEnvWriteError extends Error {}

/**
 * The bash script (for stdin) that sets `name` in the box's env file. `name` is checked against the env-name pattern
 * (it goes into a grep pattern bare); the `NAME=value` line goes in base64 only.
 */
export function envWriteScript(name: string, value: string): string {
  const n = checkName(name);
  const line = `${n}=${formatValue(checkValue(value))}`;
  return `set -euo pipefail
set +x
umask 077
d="$HOME/.config/shephrd"
f="$d/env"
mkdir -p "$d"
chmod 700 "$d"
if [ -L "$f" ] || { [ -e "$f" ] && [ ! -f "$f" ]; }; then echo "$f is not a regular file" >&2; exit 3; fi
t="$(mktemp "$d/.env.XXXXXX")"
trap 'rm -f "$t"' EXIT
if [ -f "$f" ]; then grep -v -E '^[[:space:]]*(export[[:space:]]+)?${n}[[:space:]]*=' "$f" > "$t" || true; fi
if [ -s "$t" ] && [ -n "$(tail -c 1 "$t")" ]; then printf '\\n' >> "$t"; fi
printf %s '${b64(line)}' | base64 -d >> "$t"
printf '\\n' >> "$t"
chmod 600 "$t"
mv -f "$t" "$f"
trap - EXIT
echo ${OK}
`;
}

/**
 * Write `name=value` into the box's env file. Throws `BoxEnvWriteError` with a redacted, capped message (never the
 * value) when the box didn't confirm.
 */
export async function writeBoxEnv(provider: BoxProvider, boxId: string, name: string, value: string): Promise<void> {
  const script = envWriteScript(name, value);
  let out: Awaited<ReturnType<BoxProvider['exec']>>;
  try {
    out = await provider.exec(boxId, script, { timeoutMs: 30_000 });
  } catch (err) {
    throw new BoxEnvWriteError(scrub((err as Error).message, value) || 'the box did not answer');
  }
  if (out.code === 0 && out.stdout.includes(OK)) return;
  throw new BoxEnvWriteError(scrub(out.stderr, value) || `exit ${out.code}`);
}

/** Redacted, the value cut out even if the redactor didn't know its shape, one line, capped. */
function scrub(s: string, value: string): string {
  let t = redact(s ?? '');
  if (value) t = t.split(value).join('[redacted]');
  t = t.replace(/\s+/g, ' ').trim();
  return t.length > MAX_ERR ? `${t.slice(0, MAX_ERR)}…` : t;
}
