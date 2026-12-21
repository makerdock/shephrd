/**
 * Secret redaction: the one function every path that turns an agent's tool calls or messages into text goes through
 * (activity lines, `[report]` facts, the ledger and recall memory, transcript messages, SSE to the Mac and the phone,
 * the API and LAN routes, health-check facts). A Session can run a command with a raw credential in it
 * (`CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-… claude -p …`); none of that may reach a model's context, the database or a
 * screen.
 *
 * - Typed tokens keep a short prefix so you can still tell what it was: `sk-ant-oat01-…[redacted]`, `ghp_…[redacted]`.
 * - Named values lose the value and keep the name: `GITHUB_TOKEN=[redacted]`, `Authorization: Bearer [redacted]`.
 * - Idempotent: redacting redacted text changes nothing, so it is safe to apply at ingestion AND at render.
 * - No pattern consumes a `"` or a `\`, so even JSON text stays valid JSON (callers with objects use `redactDeep`).
 *
 * Applied at ingestion by `store/db.ts` (every string a statement writes) and the in-memory stores (activity log,
 * report batches), and again at render (`apiRouter`'s `res.json`, the SSE stream, the Workspace agent's context and
 * tool results, the PA's MCP tool results). `store/purge-secrets.ts` uses it to clean rows written before this existed.
 */

export const REDACTED = '[redacted]';

interface Rule {
  name: string;
  re: RegExp;
  to: string | ((...m: string[]) => string);
}

/** A value is not a secret when it is already redacted or is a reference to one (`$TOKEN`, `${{ secrets.X }}`, env lookups). */
const NOT_A_VALUE = String.raw`(?![^\s"'\\]*\[redacted\])(?!\$|process\.env|os\.environ|<)`;

/** A secret-looking value: token characters, not a function call (`token = makeToken()` is code, not a credential). */
const VALUE = String.raw`(?![A-Za-z0-9._~+/=:@#%^&*!-]*\()[A-Za-z0-9._~+/=:@#%^&*!-]{6,}`;

const RULES: Rule[] = [
  // PEM private keys, with or without their END line (a cut-off key is still a key).
  {
    name: 'private-key',
    re: /-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY-----(?!\[redacted\])(?:[A-Za-z0-9+/=\s\\:,.-]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|[A-Za-z0-9+/=\s\\:,.-]*)/g,
    to: (_m, kind) => `-----BEGIN ${kind}PRIVATE KEY-----${REDACTED}-----END ${kind}PRIVATE KEY-----`,
  },
  // Anthropic API keys and Claude OAuth tokens: sk-ant-api03-…, sk-ant-oat01-…, sk-ant-ort01-…
  { name: 'anthropic', re: /\b(sk-ant-(?:[a-z]+\d*-)?)[A-Za-z0-9_-]{8,}/g, to: `$1…${REDACTED}` },
  // OpenAI-style keys (sk-…, sk-proj-…), after Anthropic so those keep their richer prefix.
  { name: 'openai', re: /\b(sk-(?:proj-|svcacct-|admin-)?)(?!ant-)[A-Za-z0-9_-]{20,}/g, to: `$1…${REDACTED}` },
  // GitHub: classic (ghp_/gho_/ghu_/ghs_/ghr_) and fine-grained PATs.
  { name: 'github', re: /\b(gh[pousr]_)[A-Za-z0-9]{16,}/g, to: `$1…${REDACTED}` },
  { name: 'github-pat', re: /\b(github_pat_)[A-Za-z0-9_]{16,}/g, to: `$1…${REDACTED}` },
  // AWS access key ids (the secret half is caught by the AWS_SECRET_ACCESS_KEY= assignment rule below).
  { name: 'aws', re: /\b((?:AKIA|ASIA|ABIA|ACCA|AGPA|AIDA|AROA)[A-Z0-9]{2})[A-Z0-9]{14}\b/g, to: `$1…${REDACTED}` },
  // Slack bot/user/app tokens and incoming webhooks.
  { name: 'slack', re: /\b(xox[abposre]-)[A-Za-z0-9-]{10,}/g, to: `$1…${REDACTED}` },
  { name: 'slack-app', re: /\b(xapp-)[A-Za-z0-9-]{10,}/g, to: `$1…${REDACTED}` },
  { name: 'slack-webhook', re: /(https:\/\/hooks\.slack\.com\/services\/)[A-Za-z0-9/_-]{10,}/g, to: `$1${REDACTED}` },
  // A few other common shapes.
  { name: 'stripe', re: /\b((?:sk|rk)_(?:live|test)_)[A-Za-z0-9]{10,}/g, to: `$1…${REDACTED}` },
  { name: 'google', re: /\b(AIza)[0-9A-Za-z_-]{30,}/g, to: `$1…${REDACTED}` },
  { name: 'npm', re: /\b(npm_)[A-Za-z0-9]{30,}/g, to: `$1…${REDACTED}` },
  // Composio project API keys (ak_…), Shephrd's Composio integration (composio/).
  // Figma personal access tokens (figd_…), the design canvas's Figma client (figma/).
  { name: 'figma', re: /\b(figd_)[A-Za-z0-9_-]{20,}/g, to: `$1…${REDACTED}` },
  { name: 'composio', re: /\b(ak_)[A-Za-z0-9_-]{16,}/g, to: `$1…${REDACTED}` },
  // `Bearer <token>` anywhere (headers, curl -H, fetch options).
  { name: 'bearer', re: new RegExp(String.raw`\b(Bearer\s+)${NOT_A_VALUE}[A-Za-z0-9._~+/=-]{8,}`, 'gi'), to: `$1${REDACTED}` },
  // Authorization / API-key headers with any other scheme (Basic, token, a bare key).
  {
    name: 'auth-header',
    re: new RegExp(String.raw`\b((?:Proxy-)?Authorization|X-Api-Key|Api-Key|Private-Token|X-Auth-Token)(["']?\s*[:=]\s*["']?)(?!Bearer\s)((?:Basic|Token|Digest)\s+)?${NOT_A_VALUE}[^\s"'\\,;]{6,}`, 'gi'),
    to: (_m, name, sep, scheme) => `${name}${sep}${scheme ?? ''}${REDACTED}`,
  },
  // Credentials passed as CLI flags: --token X, --password=X, --api-key X …
  {
    name: 'cli-flag',
    re: new RegExp(String.raw`(--(?:token|password|passwd|secret|api-key|apikey|auth-token|access-token|client-secret)(?:=|\s+))(["']?)${NOT_A_VALUE}[^\s"'\\]{8,}`, 'gi'),
    to: `$1$2${REDACTED}`,
  },
  // Env-style assignments: FOO_TOKEN=…, AWS_SECRET_ACCESS_KEY=…, DB_PASSWORD: …, export API_KEY="…"
  {
    name: 'assignment',
    re: new RegExp(String.raw`\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|_KEY|APIKEY)[A-Z0-9_]*)(["']?\s*[=:]\s*)(["']?)${NOT_A_VALUE}${VALUE}`, 'g'),
    to: `$1$2$3${REDACTED}`,
  },
  // The same in lower case for the usual config names (password: …, api_key = …).
  {
    name: 'assignment-lower',
    re: new RegExp(String.raw`\b((?:[a-z0-9_]*_)?(?:token|secret|password|passwd|api_key|apikey|access_key|secret_key|client_secret))(["']?\s*[=:]\s*)(["']?)${NOT_A_VALUE}${VALUE}`, 'g'),
    to: `$1$2$3${REDACTED}`,
  },
  // Credentials in a URL: https://user:pass@host
  { name: 'url-userinfo', re: /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@"'\\]+:)(?![^\s@/"'\\]*\[redacted\])[^\s@/"'\\]{3,}@/gi, to: `$1${REDACTED}@` },
];

/** Cheap pre-check, so text with nothing secret-shaped skips the full rule set. */
const MAYBE = /sk-|gh[pousr]_|github_pat_|AKIA|ASIA|ABIA|ACCA|AGPA|AIDA|AROA|xox|xapp-|hooks\.slack|_live_|_test_|AIza|npm_|\bak_|figd_|bearer|authorization|api-key|private-token|auth-token|--|token|secret|passw|_key|apikey|credential|PRIVATE KEY|:\/\/[^\s/@]+:/i;

/**
 * Exact values to redact wherever they show up, whatever their shape: the secrets users pasted on a `request_secret`
 * card (secrets/requests.ts). Registered before the value is written and kept for the life of the process, in memory
 * only, so an agent that later `cat`s the env file still can't carry the value into a transcript, event or store.
 * Short values (under `MIN_LITERAL` characters) are not registered: redacting every "abc" would wreck ordinary text.
 */
const registered = new Set<string>();
/** `registered`, longest first, so a value that contains another is replaced whole. */
let literals: string[] = [];
const MIN_LITERAL = 8;
const MAX_LITERALS = 256;

/** Redact `value` verbatim from everything `redact` sees from now on. Returns whether it was registered. */
export function addLiteralSecret(value: string): boolean {
  if (typeof value !== 'string' || value.length < MIN_LITERAL) return false;
  registered.delete(value);
  registered.add(value);
  // The oldest goes first when there are too many.
  if (registered.size > MAX_LITERALS) registered.delete(registered.values().next().value!);
  literals = [...registered].sort((a, b) => b.length - a.length);
  return true;
}

/** Redact every secret-shaped substring of `text`. */
export function redact<T extends string | null | undefined>(text: T): T {
  if (!text) return text;
  let out: string = text;
  for (const lit of literals) if (out.includes(lit)) out = out.split(lit).join(REDACTED);
  if (!MAYBE.test(out)) return out as T;
  for (const r of RULES) out = out.replace(r.re, r.to as (substring: string, ...args: string[]) => string);
  return out as T;
}

/** Rules that match a token by its own shape (high confidence), as opposed to a value by the name next to it. */
export const TYPED_RULES = new Set(['private-key', 'anthropic', 'openai', 'github', 'github-pat', 'aws', 'slack', 'slack-app', 'slack-webhook', 'stripe', 'google', 'npm', 'composio', 'figma']);

/** How many secrets `text` holds per rule name, for reports that must count without showing anything. */
export function secretCounts(text: string): Record<string, number> {
  const counts: Record<string, number> = {};
  if (!text || !MAYBE.test(text)) return counts;
  let out = text;
  // Redacted output never matches a later rule, so counting each rule on the progressively redacted text counts each secret once.
  for (const r of RULES) {
    const n = out.match(r.re)?.length ?? 0;
    if (!n) continue;
    counts[r.name] = n;
    out = out.replace(r.re, r.to as (substring: string, ...args: string[]) => string);
  }
  return counts;
}

/** How many secrets `text` holds. */
export const countSecrets = (text: string): number => Object.values(secretCounts(text)).reduce((a, b) => a + b, 0);

/**
 * `redact` over every string in a JSON-like value (objects, arrays, nested). Returns the same reference when nothing
 * changed, so callers can tell (and nothing is copied for clean data).
 */
export function redactDeep<T>(value: T): T {
  if (typeof value === 'string') return redact(value) as T;
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((v) => {
      const r = redactDeep(v);
      if (r !== v) changed = true;
      return r;
    });
    return (changed ? out : value) as T;
  }
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    let out: Record<string, unknown> | null = null;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const r = redactDeep(v);
      if (r !== v) (out ??= { ...(value as Record<string, unknown>) })[k] = r;
    }
    return (out ?? value) as T;
  }
  return value;
}

/**
 * Redact a stored string that may be a JSON document: parsed and redacted value by value when it is one (so the result
 * still parses), else as plain text.
 */
export function redactStored(text: string): string {
  const t = text.trimStart();
  if (t.startsWith('{') || t.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(text);
      const clean = redactDeep(parsed);
      return clean === parsed ? text : JSON.stringify(clean);
    } catch {
      // not JSON after all
    }
  }
  return redact(text);
}


// ---- Personal data (prod watch) ----------------------------------------------------------------------------
// `redact()` has no rule for email addresses or IP addresses, and changing it would alter every other feature's output.
// Prod watch's boundaries (evidence, briefs, cards, issues, SSE) use `redactPersonal` instead.

/** An address ends in an alphabetic TLD, so `web@1.4.2` (a release) and `pkg@2.0.0-beta.1` are not mistaken for one. */
const EMAIL = /[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}(?![A-Za-z0-9-])/g;
const OCTET = String.raw`(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)`;
const IPV4 = new RegExp(String.raw`(?<![\w.])${OCTET}(?:\.${OCTET}){3}(?![\w]|\.\d)`, 'g');
/** Full form (eight groups), or any form with `::` (hex groups around it, optionally an IPv4 tail). Plain `12:30:00` times match neither. */
const H = '[0-9a-fA-F]{1,4}';
const IPV6 = new RegExp(
  String.raw`(?<![\w:])(?:::ffff:${OCTET}(?:\.${OCTET}){3}|(?:${H}:){7}${H}|(?:${H}:){1,7}:(?:${H}(?::${H}){0,6})?|::(?:${H}(?::${H}){0,6})?)(?![\w:])`,
  'g',
);

/** Emails and IP addresses out of a string (redact.ts has no rule for them). */
export function stripPersonal(text: string): string {
  return text.replace(EMAIL, '[email]').replace(IPV6, '[ip]').replace(IPV4, '[ip]');
}

/** `redact()` plus emails and IP addresses out: what every prod watch output goes through. Idempotent. */
export function redactPersonal<T extends string | null | undefined>(text: T): T {
  if (!text) return text;
  return stripPersonal(redact(text)) as T;
}
