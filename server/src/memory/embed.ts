/**
 * Local text vectors for memory search: no model download, no dependency, no network. Pure.
 *
 * `hashEmbed(text)` is a feature-hashed bag of:
 * - word stems (a light English stemmer, stopwords dropped),
 * - concepts: words of one meaning in this domain share a feature (`login` / `auth` / `sso`, `ship` / `deploy` /
 *   `release`, `pnpm` / `npm` / `dependency`…), which is what lets "sign-in bug" find "fix the OAuth callback",
 * - character trigrams of each word (typos, compounds, `worktree` ↔ `worktrees`),
 * - adjacent-stem bigrams (word order a little).
 * L2-normalised, so a dot product is the cosine. `HASH_MODEL` names the scheme: a stored vector with another model id
 * is recomputed (memory.ts backfill).
 *
 * The optional Ollama embedder (ollama.ts) gives true semantic vectors when the user turns it on; this one is always
 * there, and is what the eval (eval.test.ts) measures.
 */

export const DIM = 512;
export const HASH_MODEL = 'hash-v1';

const STOPWORDS = new Set(
  `a an the and or but if then else of to in on at by for with from into onto over under about as is are was were be been
  being it its this that these those there here i me my we us our you your he she they them their what which who whom
  whose when where why how all any both each few more most other some such no nor not only own same so than too very can
  will just should would could do does did doing have has had having am also up down out off again further once get got
  let lets please pls thanks ok okay yes yeah hey hi make sure via per etc vs one two new like`
    .split(/\s+/)
    .filter(Boolean),
);

/**
 * Concept groups: each word maps to its group's feature. Kept to this product's world (agents, repos, shipping, the
 * Mac and iPhone apps). Words are matched before and after stemming.
 */
const CONCEPTS: Record<string, string[]> = {
  auth: ['auth', 'authentication', 'authenticate', 'login', 'logins', 'logout', 'signin', 'signup', 'oauth', 'sso', 'session', 'sessions', 'password', 'passkey', 'credential', 'credentials', 'jwt'],
  deploy: ['deploy', 'deploys', 'deployed', 'deployment', 'release', 'releases', 'released', 'ship', 'ships', 'shipped', 'shipping', 'rollout', 'launch', 'launched', 'publish', 'testflight', 'production', 'prod'],
  test: ['test', 'tests', 'tested', 'testing', 'spec', 'specs', 'e2e', 'unittest', 'qa', 'coverage', 'eval', 'evals'],
  bug: ['bug', 'bugs', 'fix', 'fixes', 'fixed', 'error', 'errors', 'crash', 'crashes', 'crashed', 'regression', 'broken', 'broke', 'defect', 'fail', 'fails', 'failing', 'failure', 'exception'],
  pr: ['pr', 'prs', 'pull', 'merge', 'merged', 'merging', 'review', 'reviewed', 'squash'],
  ui: ['ui', 'ux', 'frontend', 'layout', 'css', 'style', 'styling', 'screen', 'screens', 'view', 'views', 'button', 'card', 'cards', 'design', 'mockup', 'swiftui'],
  db: ['db', 'database', 'sqlite', 'postgres', 'postgresql', 'sql', 'schema', 'migration', 'migrations', 'table', 'tables', 'fts5', 'query'],
  mobile: ['iphone', 'ios', 'mobile', 'phone', 'android', 'simulator', 'emulator', 'expo'],
  mac: ['mac', 'macos', 'desktop', 'appkit', 'menubar'],
  pkg: ['npm', 'pnpm', 'yarn', 'bun', 'package', 'packages', 'dependency', 'dependencies', 'install', 'lockfile', 'node_modules'],
  lint: ['lint', 'linter', 'typecheck', 'tsc', 'eslint', 'prettier', 'format', 'formatting', 'types'],
  notify: ['notification', 'notifications', 'notify', 'push', 'alert', 'alerts', 'ping', 'apns'],
  meeting: ['meeting', 'meetings', 'calendar', 'standup', 'standups', 'call', 'invite', 'book'],
  cost: ['cost', 'costs', 'price', 'pricing', 'billing', 'budget', 'cheap', 'cheaper', 'expensive', 'spend', 'tokens'],
  speed: ['slow', 'slower', 'fast', 'faster', 'latency', 'performance', 'perf', 'speed', 'lag', 'laggy', 'load', 'cpu', 'memory-usage'],
  docs: ['doc', 'docs', 'documentation', 'readme', 'structure', 'changelog'],
  secret: ['secret', 'secrets', 'apikey', 'token', 'tokens', 'redact', 'redaction', 'leak', 'leaked', 'privacy', 'private'],
  memory: ['memory', 'memories', 'recall', 'remember', 'forget', 'context'],
  git: ['branch', 'branches', 'worktree', 'worktrees', 'git', 'commit', 'commits', 'rebase', 'checkout', 'main'],
  ci: ['ci', 'pipeline', 'actions', 'workflow', 'checks', 'build', 'builds', 'xcodebuild'],
  theme: ['dark', 'light', 'theme', 'color', 'colour', 'colors', 'palette', 'font', 'fonts', 'typography'],
  model: ['model', 'models', 'haiku', 'opus', 'sonnet', 'fable', 'claude', 'llm', 'gpt', 'anthropic'],
  cloud: ['cloud', 'sandbox', 'box', 'remote', 'vm', 'container', 'docker'],
  plan: ['plan', 'plans', 'prd', 'roadmap', 'ticket', 'tickets', 'issue', 'issues', 'linear', 'backlog'],
  email: ['email', 'emails', 'mail', 'gmail', 'inbox', 'newsletter'],
  chat: ['chat', 'message', 'messages', 'reply', 'replies', 'answer', 'answers', 'response', 'responses', 'conversation', 'thread'],
  agent: ['agent', 'agents', 'worker', 'workers', 'orchestrator', 'subagent', 'fleet', 'herdr'],
  pay: ['payment', 'payments', 'stripe', 'checkout', 'invoice', 'subscription', 'subscriptions', 'paywall'],
  analytics: ['analytics', 'posthog', 'metrics', 'metric', 'tracking', 'events', 'dashboard', 'funnel'],
  search: ['search', 'find', 'lookup', 'retrieval', 'retrieve', 'rank', 'ranking', 'embedding', 'embeddings', 'vector'],
  voice: ['voice', 'audio', 'speech', 'transcribe', 'transcript', 'dictation', 'wispr'],
  user: ['client', 'clients', 'customer', 'customers', 'user', 'users'],
  short: ['short', 'brief', 'concise', 'terse', 'tldr', 'succinct', 'verbose', 'long', 'wordy'],
};

const CONCEPT_OF = new Map<string, string>();
for (const [c, words] of Object.entries(CONCEPTS)) for (const w of words) if (!CONCEPT_OF.has(w)) CONCEPT_OF.set(w, c);

/** A light suffix stripper: enough to fold plurals and -ing/-ed forms together. */
export function stem(w: string): string {
  if (w.length <= 3) return w;
  if (w.endsWith('ies') && w.length > 4) return `${w.slice(0, -3)}y`;
  if (w.endsWith('sses')) return w.slice(0, -2);
  if (w.endsWith('ing') && w.length > 5) return w.slice(0, -3);
  if (w.endsWith('ed') && w.length > 4) return w.slice(0, -2);
  if (w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us') && !w.endsWith('is')) return w.slice(0, -1);
  return w;
}

/** Lowercase words of 2+ letters/digits, stopwords out. */
export function words(text: string): string[] {
  // "log in", "sign-up", "check out" → one word, as they are usually written in code and tickets.
  const joined = text.toLowerCase().replace(/\b(log|sign|check|opt)[\s-]+(in|on|up|out)\b/g, '$1$2');
  return (joined.match(/[\p{L}\p{N}_]+(?:[-'][\p{L}\p{N}_]+)*/gu) ?? [])
    .map((w) => w.replace(/'s$/, '').replace(/'/g, ''))
    .filter((w) => w.length >= 2 && !STOPWORDS.has(w));
}

export function conceptOf(w: string): string | undefined {
  return CONCEPT_OF.get(w) ?? CONCEPT_OF.get(stem(w)) ?? (w.includes('-') ? CONCEPT_OF.get(w.replace(/-/g, '')) : undefined);
}

/** FNV-1a, 32 bit. */
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function add(v: Float32Array, feature: string, weight: number) {
  const h = hash(feature);
  v[h % DIM]! += (h & 0x80000000 ? -1 : 1) * weight;
}

export function hashEmbed(text: string): Float32Array {
  const v = new Float32Array(DIM);
  const ws = words(text).slice(0, 400);
  let prev: string | null = null;
  for (const w of ws) {
    const s = stem(w);
    add(v, `w:${s}`, 1);
    const c = conceptOf(w);
    if (c) add(v, `c:${c}`, 0.9);
    if (s.length >= 4) {
      const padded = `#${s}#`;
      const grams = padded.length - 2;
      for (let i = 0; i < grams; i++) add(v, `g:${padded.slice(i, i + 3)}`, 0.6 / Math.sqrt(grams));
    }
    if (prev) add(v, `b:${prev}_${s}`, 0.5);
    prev = s;
  }
  return normalise(v);
}

export function normalise(v: Float32Array): Float32Array {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i]! * v[i]!;
  n = Math.sqrt(n);
  if (n > 0) for (let i = 0; i < v.length; i++) v[i]! /= n;
  return v;
}

/** Cosine of two normalised vectors (0 when the lengths differ: vectors of two models never compare). */
export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0;
  let d = 0;
  for (let i = 0; i < a.length; i++) d += a[i]! * b[i]!;
  return d;
}

export const toBlob = (v: Float32Array): Uint8Array => new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));

export function fromBlob(b: Uint8Array | null | undefined): Float32Array | null {
  if (!b || b.byteLength % 4) return null;
  // Copy: a BLOB's bytes need not be 4-aligned.
  return new Float32Array(b.slice().buffer);
}

/**
 * A stable fingerprint of a memory's wording: lowercase words in order, stopwords and punctuation out. Two writes of the
 * same fact ("Always use pnpm." / "always use pnpm") share it, so the second refreshes the first instead of adding a row.
 */
export function fingerprint(text: string): string {
  return words(text).map(stem).join(' ').slice(0, 400);
}
