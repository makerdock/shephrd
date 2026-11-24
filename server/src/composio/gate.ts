import { redact } from '../redact.ts';

/**
 * Which Composio tool calls reach outside Shephrd (send an email, post a message, create an issue, delete a file) and
 * so wait for the user's OK, and which only read. Pure, unit-tested. Fail closed: anything not clearly a read asks.
 *
 * Composio's session MCP server exposes meta tools (https://docs.composio.dev/toolkits/meta-tools):
 * - `COMPOSIO_SEARCH_TOOLS`, `COMPOSIO_GET_TOOL_SCHEMAS`, `COMPOSIO_WAIT_FOR_CONNECTIONS`: discovery, never ask.
 * - `COMPOSIO_MANAGE_CONNECTIONS`: makes a connect link; asks only when it would remove or disconnect an account.
 * - `COMPOSIO_MULTI_EXECUTE_TOOL`: runs app tools (`tools: [{tool_slug, arguments}]`); asks unless every slug is a read.
 * - `COMPOSIO_PROXY_EXECUTE`: a raw API call; asks unless it is a GET/HEAD.
 * - `COMPOSIO_REMOTE_WORKBENCH`, `COMPOSIO_REMOTE_BASH_TOOL`: code in Composio's sandbox, which can call any tool: always asks.
 * Any other name is taken as an app tool slug itself (a session with direct tools) and judged like one.
 */

const DISCOVERY = new Set(['COMPOSIO_SEARCH_TOOLS', 'COMPOSIO_GET_TOOL_SCHEMAS', 'COMPOSIO_WAIT_FOR_CONNECTIONS', 'COMPOSIO_SUBMIT_FEEDBACK']);
const SANDBOX = new Set(['COMPOSIO_REMOTE_WORKBENCH', 'COMPOSIO_REMOTE_BASH_TOOL']);

/** A verb that writes, sends or changes something; wins over any read verb in the same slug. */
const WRITE_VERB =
  /_(SEND|POST|CREATE|DELETE|REMOVE|UPDATE|PATCH|PUT|REPLY|FORWARD|ARCHIVE|UNARCHIVE|MOVE|ADD|INVITE|SHARE|UPLOAD|PUBLISH|MERGE|CLOSE|REOPEN|SET|INSERT|COMMENT|REACT|SCHEDULE|CANCEL|ASSIGN|UNASSIGN|DRAFT|MODIFY|EDIT|TRASH|UNTRASH|STAR|UNSTAR|MARK|EXECUTE|RUN|TRIGGER|APPROVE|ACCEPT|DECLINE|REJECT|LEAVE|JOIN|KICK|BAN|RENAME|COPY|IMPORT|SUBMIT|TRANSFER|PAY|CHARGE|REFUND|ENABLE|DISABLE|PIN|UNPIN|INVOKE|CALL|WRITE|APPEND|REPLACE|CLEAR|BATCH|MUTE|UNMUTE|BLOCK|UNBLOCK|FOLLOW|UNFOLLOW|LIKE|SUBSCRIBE|UNSUBSCRIBE|START|STOP|RESTART|DEPLOY|RESTORE|DUPLICATE|CONVERT|SYNC|RESOLVE|LOCK|UNLOCK|UPSERT|SAVE|TAG|LABEL)(_|$)/;
/** A verb that only reads. */
const READ_VERB = /_(GET|LIST|SEARCH|FETCH|FIND|READ|RETRIEVE|QUERY|COUNT|LOOKUP|DESCRIBE|VIEW|CHECK|DOWNLOAD|EXPORT|PREVIEW|WHOAMI|ME)(_|$)/;

/** An app tool slug (`GMAIL_SEND_EMAIL`) only reads. */
export function isReadOnlySlug(slug: string): boolean {
  const s = `_${slug.toUpperCase()}`;
  return !WRITE_VERB.test(s) && READ_VERB.test(s);
}

export interface GateVerdict {
  /** It must wait for the user's OK. */
  ask: boolean;
  /** The app tools it would run (for the card), or the meta tool's own name. */
  slugs: string[];
  /** The card's title, e.g. `Send with Composio: GMAIL_SEND_EMAIL?`. */
  title: string;
  /** What exactly would run: the arguments, redacted and cut. */
  detail: string;
}

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const json = (v: unknown) => cut(redact(JSON.stringify(v ?? {}, null, 2)), 2000);

/** The verdict for one `tools/call` (its `name` and `arguments`). */
export function classify(name: string, args: unknown): GateVerdict {
  const a = obj(args);
  const verdict = (ask: boolean, slugs: string[], what: unknown, verb = 'Act'): GateVerdict => ({
    ask,
    slugs,
    title: `${verb} with Composio: ${slugs.join(', ') || name}?`,
    detail: json(what),
  });
  if (DISCOVERY.has(name)) return verdict(false, [name], a);
  if (name === 'COMPOSIO_MANAGE_CONNECTIONS') return verdict(/remove|delete|disconnect|revoke/i.test(JSON.stringify(a)), [name], a, 'Change connections');
  if (SANDBOX.has(name)) return verdict(true, [name], a, 'Run code');
  if (name === 'COMPOSIO_MULTI_EXECUTE_TOOL') {
    const tools = Array.isArray(a.tools) ? a.tools.map(obj) : [];
    const slugs = tools.map((t) => String(t.tool_slug ?? t.slug ?? '')).filter(Boolean);
    // No readable slug at all is not a read.
    const ask = slugs.length === 0 || slugs.length !== tools.length || !slugs.every(isReadOnlySlug);
    return verdict(ask, slugs, tools.map((t) => ({ tool: t.tool_slug ?? t.slug, arguments: t.arguments })), ask ? 'Send' : 'Read');
  }
  if (name === 'COMPOSIO_PROXY_EXECUTE') {
    const method = String(a.method ?? 'GET').toUpperCase();
    return verdict(method !== 'GET' && method !== 'HEAD', [`${method} ${String(a.endpoint ?? '')}`.trim()], a, 'Call an API');
  }
  return verdict(!isReadOnlySlug(name), [name], a, 'Send');
}
