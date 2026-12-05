import type { LanScope } from '@shephrd/shared';

/**
 * The pairing link a QR code holds (`LanPairing.link`), built in this one place for both scopes:
 * - `phone` → `shephrd-mobile://pair?url&code&fp&name` (the iPhone app).
 * - `full`  → `shephrd://pair?url&code&fp&name` (the Mac app, driving a remote server).
 * `fp` (the certificate's SHA-256, hex) is left out without TLS; `sid` is `ServerInfo.id`; `name` is the server's (`ServerInfo.name`).
 * `scripts/pair.ts` prints the server's link and only swaps `name` (`withName`) when `--name` is given.
 */

export const PAIR_SCHEME: Record<LanScope, string> = {
  phone: 'shephrd-mobile://pair',
  full: 'shephrd://pair',
};

export function pairLink(p: { scope: LanScope; url: string; code: string; fingerprint?: string | null; name: string; serverId?: string }): string {
  const q = new URLSearchParams({ url: p.url, code: p.code });
  if (p.fingerprint) q.set('fp', p.fingerprint);
  q.set('name', p.name);
  // The server's stable id: a phone that already has this server updates that entry (it matches on the id the pairing answers with).
  if (p.serverId) q.set('sid', p.serverId);
  return `${PAIR_SCHEME[p.scope]}?${query(q)}`;
}

/** The same link with `name` replaced (or added); every other parameter, and the scheme, untouched. */
export function withName(link: string, name: string): string {
  const at = link.indexOf('?');
  const base = at < 0 ? link : link.slice(0, at);
  const q = new URLSearchParams(at < 0 ? '' : link.slice(at + 1));
  q.set('name', name);
  return `${base}?${query(q)}`;
}

/**
 * The query with spaces as `%20`, not `+`: Swift's `URLComponents.queryItems` (how the apps read the link) keeps a `+`
 * literally. A literal `+` is already `%2B` here, so every `+` left is a space.
 */
function query(q: URLSearchParams): string {
  return q.toString().replace(/\+/g, '%20');
}
