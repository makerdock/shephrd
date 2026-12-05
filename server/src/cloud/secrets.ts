/**
 * Secret hygiene for cloud Sessions. Pure, unit-tested.
 *
 * - A box gets its credentials **by name**: Instabox Secrets (`CLAUDE_CODE_OAUTH_TOKEN`, the GitHub token) are attached
 *   at create, and the box only ever sees a placeholder that Instabox's egress proxy swaps for the real value on
 *   requests to the Secret's allowed hosts. Shephrd never reads, holds or passes a token value.
 * - Everything Shephrd does pass at create time (`--env`) is non-secret: ids, the branch, the cloud flag.
 *   `plainEnv` refuses a name or value that looks like a credential, so a mistake fails loudly instead of leaking into
 *   argv (visible in `ps`) or the box's environment.
 * - `redact` (the server's shared `redact.ts`) scrubs anything token-shaped from text before it reaches a log, an error or
 *   the Workspace agent.
 */
import { redact } from '../redact.ts';

/** The Instabox Secret names a cloud box is created with. Configurable, because Secrets are per account. */
export interface CloudSecretNames {
  claude: string;
  github: string;
  /** The Secret holding the NoMac key (`SHEPHRD_CLOUD_NOMAC_SECRET`, default `NOMAC_API_KEY`, the variable the `nomac` CLI reads). */
  nomac: string;
}

export function secretNames(env: NodeJS.ProcessEnv = process.env): CloudSecretNames {
  return {
    claude: env.SHEPHRD_CLOUD_CLAUDE_SECRET || 'CLAUDE_CODE_OAUTH_TOKEN',
    github: env.SHEPHRD_CLOUD_GH_SECRET || 'GH_TOKEN',
    nomac: env.SHEPHRD_CLOUD_NOMAC_SECRET || 'NOMAC_API_KEY',
  };
}

const NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
/** Names that are never plain env: they hold credentials. */
const SECRET_NAME_RE = /(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE|CREDENTIAL|AUTH)/;

/** Redaction is the server's one implementation (`server/src/redact.ts`): token shapes, bearer headers, `NAME=` forms. */
export { redact };

/** Whether a value holds anything the shared redactor would hide. */
export function looksLikeSecret(value: string): boolean {
  return redact(value) !== value;
}

export class SecretInEnvError extends Error {}

/**
 * The plain (non-secret) env a box is created with. Throws on a credential-looking name or value: those go through
 * Instabox Secrets, by name, never as values.
 */
export function plainEnv(vars: Record<string, string | null | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(vars)) {
    if (v === null || v === undefined) continue;
    if (!NAME_RE.test(k)) throw new SecretInEnvError(`bad env name ${JSON.stringify(k)}`);
    if (SECRET_NAME_RE.test(k)) throw new SecretInEnvError(`${k} looks like a credential; attach it as an Instabox Secret instead`);
    if (looksLikeSecret(v)) throw new SecretInEnvError(`the value of ${k} looks like a credential; attach it as an Instabox Secret instead`);
    if (/[\n\r\0]/.test(v) || v.length > 512) throw new SecretInEnvError(`the value of ${k} is not a short single line`);
    out[k] = v;
  }
  return out;
}
