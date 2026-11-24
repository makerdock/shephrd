/**
 * Keeps Node's diagnostic report off the network, so building one can't stall the event loop.
 *
 * On Linux the Agent SDK (`@anthropic-ai/claude-agent-sdk`) calls `process.report.getReport()` on every `query()` to
 * tell glibc from musl (`header.glibcVersionRuntime`). By default a report walks every open socket and reverse-resolves
 * each endpoint with a synchronous `getnameinfo` on the main thread. On a box whose DNS doesn't answer PTR queries for
 * its own addresses (a VPS on a private network, Tailscale's 100.x, OrbStack), each socket costs the resolver's full
 * timeout (~6 s), so one `askHaiku` (standups, routines, session titles) froze every route, SSE stream and phone for
 * as long as the server had sockets open: 50 s measured with just a listener and one connection.
 *
 * `excludeNetwork` (Node >= 22.13) skips that walk; the report's header, glibc version included, is unchanged.
 * macOS is unaffected (the SDK checks the platform first), but the setting is harmless there.
 */
type Report = { excludeNetwork?: boolean };

/** `report` defaults to `process.report` (not typed with `excludeNetwork` in @types/node yet); null means none. */
export function excludeNetworkFromReports(report: Report | null = (process.report as Report | undefined) ?? null): boolean {
  if (!report) return false;
  report.excludeNetwork = true;
  return true;
}

excludeNetworkFromReports();
