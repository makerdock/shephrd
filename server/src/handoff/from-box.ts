/**
 * `upload_artifact` from a cloud Session's box: stream one file out of the box into the hand-off store (`store.ts`).
 *
 * The file is read the way every box pull is (`cloud/pull.ts`: a manifest, then `readScript` slices over `provider.exec`,
 * each re-checked in the box), but into the store chunk by chunk instead of into memory, so 200 MB is fine and a drop
 * costs one chunk. The box hashes the file first (`hashScript`); the server declares that sha256 when it opens the
 * upload and checks the bytes it received against it at the end. A chunk that fails is retried with backoff; when the
 * retries run out, the received part stays and the next call for the same file resumes at `received`.
 *
 * The open and the complete go through the loopback route as the mirror pane (`handoff/routes.ts`), so ownership and
 * Workspace scoping are the route's; the bytes go straight into the store. While the handler runs the upload holds a
 * lease, so the Session isn't closed and its box isn't deleted under it.
 */
import path from 'node:path';
import type { CallContext, ReplyBody } from '../cloud/calls.ts';
import { PullError, checkCwd, checkRawPath, hashScript, manifestScript, parseHash, parseManifest, readSlice } from '../cloud/pull.ts';
import { MAX_UPLOAD_BYTES, UPLOAD_CHUNK_BYTES, UploadError, appendChunk, leaseUpload } from './store.ts';

export interface FromBoxOptions {
  attempts?: number;
  backoffMs?: number;
  chunkBytes?: number;
}

const MOUNT = '/api/mcp/uploads';
const answer = (res: { status: number; body: unknown }): ReplyBody => {
  if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status, result: res.body };
  const msg = res.body && typeof res.body === 'object' && typeof (res.body as { error?: unknown }).error === 'string' ? (res.body as { error: string }).error : `Shephrd answered HTTP ${res.status}`;
  return { ok: false, status: res.status, error: msg };
};
const mb = (n: number) => `${Math.round(n / 1048576)} MB`;

export async function uploadFromBox(args: Record<string, unknown>, ctx: CallContext, opts: FromBoxOptions = {}): Promise<ReplyBody> {
  const attempts = opts.attempts ?? 5;
  const chunk = opts.chunkBytes ?? UPLOAD_CHUNK_BYTES;
  let real: string;
  let size: number;
  let sha256: string;
  try {
    const raw = checkRawPath(args.path);
    const mOut = await ctx.provider.exec(ctx.boxId, manifestScript(raw, checkCwd(args.cwd), 1), { timeoutMs: 60_000 });
    if (mOut.code !== 0) throw new PullError(`${raw}: the box couldn't look at it (exit ${mOut.code})`);
    const m = parseManifest(mOut.stdout);
    if (m.kind !== 'file') throw new PullError(`${raw}: a folder; zip or tar it first and give the file`);
    if (m.size > MAX_UPLOAD_BYTES) throw new PullError(`${raw}: ${mb(m.size)}, over the ${mb(MAX_UPLOAD_BYTES)} an upload may be`);
    real = m.real;
    const hOut = await ctx.provider.exec(ctx.boxId, hashScript(real), { timeoutMs: 5 * 60_000 });
    if (hOut.code !== 0) throw new PullError(`${raw}: the box couldn't hash it (exit ${hOut.code})`);
    ({ sha256, size } = parseHash(hOut.stdout));
    if (size !== m.size) throw new PullError(`${raw}: it changed size in the box while being read`);
  } catch (err) {
    if (err instanceof PullError) return { ok: false, status: 422, error: err.message.slice(0, 1000) };
    throw err;
  }

  const opened = answer(await ctx.loopback({ method: 'POST', route: MOUNT, paneId: ctx.paneId, body: { name: path.basename(real), size, sha256, purpose: args.purpose }, timeoutMs: 30_000 }));
  if (!opened.ok) return opened;
  const view = opened.result as { id: string; received: number; state: string };
  const release = leaseUpload(view.id, ctx.boxId);
  let received = view.state === 'done' ? size : view.received;
  const resumedFrom = received;
  try {
    while (received < size) {
      const length = Math.min(chunk, size - received);
      let last: unknown = null;
      let ok = false;
      for (let attempt = 1; attempt <= attempts && !ok; attempt++) {
        try {
          const bytes = await readSlice(ctx.provider, ctx.boxId, real, received, length);
          received = appendChunk(view.id, received, bytes).received;
          ok = true;
        } catch (err) {
          if (err instanceof UploadError) throw err;
          last = err;
          if (attempt < attempts) await new Promise((r) => setTimeout(r, (opts.backoffMs ?? 1000) * 2 ** (attempt - 1)));
        }
      }
      if (!ok) {
        return { ok: false, status: 502, error: `The upload stopped at ${received} of ${size} bytes (${(last as Error)?.message ?? 'the box did not answer'}). The part is kept: call upload_artifact again with the same path and it resumes from ${received}.` };
      }
    }
    const done = answer(await ctx.loopback({ method: 'POST', route: `${MOUNT}/${view.id}/complete`, paneId: ctx.paneId, timeoutMs: 120_000, body: {} }));
    if (!done.ok) return done;
    return { ok: true, status: 200, result: { ...(done.result as object), ...(resumedFrom > 0 ? { resumedFrom } : {}) } };
  } catch (err) {
    if (err instanceof UploadError) return { ok: false, status: err.status, error: err.message };
    throw err;
  } finally {
    release();
  }
}
