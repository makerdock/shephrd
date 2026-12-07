import { createHash } from 'node:crypto';
import { createReadStream, openSync, readSync, closeSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * `upload_artifact` for a local Session: stream a file to the Shephrd server in chunks (server/src/handoff/routes.ts).
 * The sha256 is declared up front and checked by the server at the end. A chunk that fails (a dropped connection, a
 * restart) is retried with backoff; each retry asks the server how much it holds (`received`) and continues from there,
 * and calling again for the same file resumes the same upload. Plain .mjs, no dependencies; `fetchFn` is injectable.
 */

export const CHUNK_BYTES = 4 * 1024 * 1024;
export const MAX_BYTES = 200 * 1024 * 1024;

export const sha256Of = (file) =>
  new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });

export async function uploadFile({ file, purpose, base, pane, fetchFn = fetch, attempts = 5, backoffMs = 500, chunkBytes = CHUNK_BYTES }) {
  const st = statSync(file);
  if (!st.isFile()) throw new Error(`${file}: not a file (zip or tar a folder first)`);
  if (st.size > MAX_BYTES) throw new Error(`${file}: ${Math.round(st.size / 1048576)} MB, over the ${MAX_BYTES / 1048576} MB an upload may be`);
  const headers = { 'X-Shephrd': '1', 'X-Shephrd-Pane': pane };
  const call = async (method, route, body, type) => {
    const res = await fetchFn(`${base}${route}`, { method, headers: { ...headers, ...(type ? { 'Content-Type': type } : {}) }, body });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(json.error ?? `Shephrd answered HTTP ${res.status}`), { status: res.status, received: json.received });
    return json;
  };
  const sha256 = await sha256Of(file);
  const opened = await call('POST', '/uploads', JSON.stringify({ name: path.basename(file), size: st.size, sha256, purpose }), 'application/json');
  const id = opened.id;
  let received = opened.received;
  const fd = openSync(file, 'r');
  try {
    while (received < st.size) {
      const before = received;
      const buf = Buffer.alloc(Math.min(chunkBytes, st.size - received));
      readSync(fd, buf, 0, buf.length, received);
      for (let attempt = 1; ; attempt++) {
        try {
          received = (await call('POST', `/uploads/${id}/chunk?offset=${before}`, buf, 'application/octet-stream')).received;
          break;
        } catch (err) {
          if (err.status && err.status < 500 && err.status !== 409) throw err;
          if (attempt >= attempts) throw new Error(`upload stopped at ${before} of ${st.size} bytes: ${err.message}. Call upload_artifact again to resume.`);
          await new Promise((r) => setTimeout(r, backoffMs * 2 ** (attempt - 1)));
          // The chunk may have landed before the connection dropped: carry on from what the server holds.
          const held = await call('GET', `/uploads/${id}`).then((x) => x.received, () => before);
          if (held !== before) {
            received = held;
            break;
          }
        }
      }
    }
  } finally {
    closeSync(fd);
  }
  return await call('POST', `/uploads/${id}/complete`, '{}', 'application/json');
}
