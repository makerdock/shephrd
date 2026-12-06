/**
 * `request_secret` from a cloud box (#188): the `CLOUD_CALLS` handler (`cloud/calls.ts`). It drives the same routes the
 * local plugin drives, on loopback as the box's mirror pane, so `guard.ts` and `scope.ts` judge it as they judge a
 * local Session:
 *
 *   POST /api/mcp/secret {name, why, howTo}  → the request and its Needs-you card (target: the box's `~/.config/shephrd/env`)
 *   attach the box writer              → `secretRequests.attachBoxWriter(id, boxId, writeBoxEnv(provider, boxId, …))`
 *   POST /api/mcp/secret/:id/poll      → repeated (each held ≤ 20 s) until the user saves or cancels
 *   POST /api/mcp/secret/:id/close     → on any way out that isn't a settled result
 *
 * When the user saves, `SecretRequests.answer` calls the writer: the value goes into the box over exec stdin and is
 * never written on this Mac. The reply the box gets is `{saved: true, name, path}` or `{cancelled: true, …}`, as
 * locally; every error is passed through `redact` and capped. The bridge runs the handler detached and keeps the box
 * on the fast poll (and the pane's lease) while it waits.
 */
import type { CallContext, CallSpec, ReplyBody } from '../cloud/calls.ts';
import { writeBoxEnv } from '../cloud/envwrite.ts';
import { redact } from '../redact.ts';
import { NAME_RE } from './envfile.ts';
import { type SecretRequests, WAIT_MS, secretRequests } from './requests.ts';

const MCP = '/api/mcp';
const ID_RE = /^[0-9a-f-]{36}$/;
/** One poll is held ≤ 20 s by the server; the loopback gives it room. */
const POLL_TIMEOUT_MS = 30_000;
/** Past the request's own deadline (it times out on the server first), the handler gives up. */
const HANDLER_DEADLINE_MS = WAIT_MS + 2 * 60_000;
const MAX_ERR = 500;

const capErr = (s: string) => {
  const t = redact(s);
  return t.length > MAX_ERR ? `${t.slice(0, MAX_ERR)}…` : t;
};
const errorOf = (body: unknown, status: number) =>
  body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string' ? (body as { error: string }).error : `Shephrd answered HTTP ${status}`;

/** The tool's result as the box may see it: only these keys, never anything else the route might carry. */
function cleanResult(r: unknown): Record<string, unknown> {
  const o = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
  if (o.saved === true) return { saved: true, name: o.name, path: o.path };
  return { cancelled: true, ...(typeof o.name === 'string' ? { name: o.name } : {}), ...(typeof o.reason === 'string' ? { reason: o.reason } : {}) };
}

/** The handler, over a given set of requests (tests pass their own; the server uses the singleton). */
export function requestSecretCall(requests: SecretRequests = secretRequests, now: () => number = Date.now): CallSpec {
  return {
    method: 'POST',
    route: () => `${MCP}/secret`,
    timeoutMs: HANDLER_DEADLINE_MS,
    async handler(args: Record<string, unknown>, ctx: CallContext): Promise<ReplyBody> {
      const name = typeof args.name === 'string' ? args.name : '';
      if (!NAME_RE.test(name) || name.length > 128) return { ok: false, status: 400, error: 'name must be an env var name: upper case letters, digits and _, starting with a letter (e.g. OPENAI_API_KEY)' };
      const why = typeof args.why === 'string' ? args.why.slice(0, 500) : args.why;
      const howTo = typeof args.howTo === 'string' ? args.howTo.slice(0, 2000) : args.howTo;
      // `target` is passed through only so the route can refuse anything but the box's file with its own message.
      const body: Record<string, unknown> = { name, why, howTo, ...(args.kind != null ? { kind: args.kind } : {}), ...(args.accept != null ? { accept: args.accept } : {}), ...(args.target != null ? { target: typeof args.target === 'string' ? args.target.slice(0, 500) : args.target } : {}) };
      const opened = await ctx.loopback({ method: 'POST', route: `${MCP}/secret`, paneId: ctx.paneId, body, timeoutMs: 15_000 });
      if (opened.status < 200 || opened.status >= 300) return { ok: false, status: opened.status, error: capErr(errorOf(opened.body, opened.status)) };
      const id = (opened.body as { id?: unknown } | null)?.id;
      if (typeof id !== 'string' || !ID_RE.test(id)) return { ok: false, status: 502, error: 'Shephrd opened no secret request' };
      const close = () => ctx.loopback({ method: 'POST', route: `${MCP}/secret/${id}/close`, paneId: ctx.paneId, body: {}, timeoutMs: 15_000 }).catch(() => undefined);
      if (!requests.attachBoxWriter(id, ctx.boxId, (n, v) => writeBoxEnv(ctx.provider, ctx.boxId, n, v))) {
        await close();
        return { ok: false, status: 409, error: 'This pane is not the cloud Session that opened the request' };
      }
      const deadline = now() + HANDLER_DEADLINE_MS;
      try {
        while (now() < deadline) {
          const res = await ctx.loopback({ method: 'POST', route: `${MCP}/secret/${id}/poll`, paneId: ctx.paneId, body: {}, timeoutMs: POLL_TIMEOUT_MS });
          if (res.status < 200 || res.status >= 300) {
            await close();
            return { ok: false, status: res.status, error: capErr(errorOf(res.body, res.status)) };
          }
          const out = (res.body ?? {}) as { result?: unknown; pending?: unknown };
          if (out.result) return { ok: true, status: 200, result: cleanResult(out.result) };
          if (!out.pending) return { ok: true, status: 200, result: { cancelled: true, reason: 'the request is gone' } };
        }
        await close();
        return { ok: true, status: 200, result: { cancelled: true, name, reason: 'timed out' } };
      } catch (err) {
        await close();
        return { ok: false, status: 502, error: capErr(`Shephrd couldn't run request_secret: ${(err as Error).message}`) };
      }
    },
  };
}
