/**
 * Secret hygiene for cloud Sessions. Pure, unit-tested.
 *
 * - A box gets its credentials **by name**: Instabox Secrets (`CLAUDE_CODE_OAUTH_TOKEN`, the GitHub token) are attached
 *   at create, and the box only ever sees a placeholder that Instabox's egress proxy swaps for the real value on
 *   requests to the Secret's allowed hosts. Shephrd never reads, holds or passes a token value.
 * - Everything Shephrd does pass at create time (`--env`) is non-secret: ids, the branch, the cloud flag.
 *   `plainEnv` refuses a name or value that looks like a credential, so a mistake fails loudly instead of leaking into
 *   argv (visible in `ps`) or the box's environment.
 * - `redact` scrubs anything token-shaped from text before it reaches a log, an error or the Workspace agent.
 */

/** The Instabox Secret names a cloud box is created with. Configurable, because Secrets are per account. */
export interface CloudSecretNames {
  claude: string;
  github: string;
}

export function secretNames(env: NodeJS.ProcessEnv = process.env): CloudSecretNames {
  return {
    claude: env.SHEPHRD_CLOUD_CLAUDE_SECRET || 'CLAUDE_CODE_OAUTH_TOKEN',
    github: env.SHEPHRD_CLOUD_GH_SECRET || 'GH_TOKEN',
  };
}

const NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
/** Names that are never plain env: they hold credentials. */
const SECRET_NAME_RE = /(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE|CREDENTIAL|AUTH)/;

/** Token shapes we know: GitHub (classic, fine-grained, app, OAuth), Anthropic API and OAuth, bearer headers, PEM keys. */
const TOKEN_PATTERNS: RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{10,}/g,
  /\bsk-[A-Za-z0-9]{20,}\b/g,
  /\b(Bearer|token)\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(CLAUDE_CODE_OAUTH_TOKEN|GH_TOKEN|GITHUB_TOKEN|ANTHROPIC_API_KEY|INSTABOX_API_KEY)=\S+/g,
];

export function looksLikeSecret(value: string): boolean {
  return TOKEN_PATTERNS.some((re) => {
    re.lastIndex = 0;
    return re.test(value);
  });
}

/** Replace every token-shaped substring with `[redacted]`. Safe on any text. */
export function redact(text: string): string {
  let out = text;
  for (const re of TOKEN_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, (m) => {
      const eq = m.indexOf('=');
      // Keep `NAME=` so the log still says which variable it was.
      return eq > 0 && /^[A-Z_]+=/.test(m) ? `${m.slice(0, eq + 1)}[redacted]` : '[redacted]';
    });
  }
  return out;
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
