import { timingSafeEqual } from 'node:crypto';
import { eveChannel } from 'eve/channels/eve';
import { ForbiddenError, extractBearerToken, type AuthFn } from 'eve/channels/auth';
import { WORKSPACE_ID, env } from '../lib/shephrd.ts';

/**
 * Route auth for eve's HTTP API: the shephrd server is the only caller. This server can drive an agent with a shell on
 * the host (sandbox.ts), so it is locked as tightly as shephrd's own `guard.ts`:
 *
 * - `eve start` binds 127.0.0.1 only (server/src/eve/runtime.ts), never another interface.
 * - Every request must carry `Authorization: Bearer <SHEPHRD_EVE_SECRET>`, a random secret the server generates per
 *   run and hands only to this process. Compared in constant time. No secret configured: nothing is accepted.
 * - A request from a browser (any `Origin` header) is refused outright, whatever it carries.
 * - The Workspace comes from `X-Shephrd-Workspace` and becomes the session's principal: tools, instructions and the
 *   sandbox folder are all scoped by it (lib/shephrd.ts `workspaceOf`). Without the header the caller is `shephrd:control`, with no Workspace.
 *
 * There is deliberately no `localDev()` and no `none()`: an unauthenticated request gets a 401.
 */
export function shephrdServer(): AuthFn<Request> {
  return (request): ReturnType<AuthFn<Request>> => {
    const secret = env('SHEPHRD_EVE_SECRET');
    if (!secret) return null;
    if (request.headers.get('origin')) throw new ForbiddenError({ message: 'browser requests are refused' });
    const token = extractBearerToken(request.headers.get('authorization'));
    if (!token) return null;
    const a = Buffer.from(token);
    const b = Buffer.from(secret);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    const header = request.headers.get('x-shephrd-workspace');
    // No header: the secret's holder calling eve's own control routes (`eve eval` probes /info this way). Such a
    // principal has no Workspace, so it can run no tool, read no Workspace's instructions and open no sandbox (lib/shephrd.ts `workspaceOf`).
    if (header === null) return { authenticator: 'shephrd', principalId: 'shephrd:control', principalType: 'service' as const, attributes: {} };
    const workspaceId = header;
    if (!WORKSPACE_ID.test(workspaceId)) throw new ForbiddenError({ message: 'X-Shephrd-Workspace is invalid' });
    return {
      authenticator: 'shephrd',
      principalId: `workspace:${workspaceId}`,
      principalType: 'service' as const,
      attributes: { workspaceId },
    };
  };
}

export default eveChannel({ auth: [shephrdServer()] });
