import os from 'node:os';
import path from 'node:path';

const home = os.homedir();

export const config = {
  /** Loopback only: this server can type into agents running with bypassed permissions. */
  host: '127.0.0.1',
  port: Number(process.env.SHEPHRD_PORT ?? 4848),
  herdrSocket:
    process.env.HERDR_SOCKET_PATH ?? path.join(home, '.config', 'herdr', 'herdr.sock'),
  /** Start a headless herdr when none answers on `herdrSocket` (herdr/autostart.ts). `SHEPHRD_HERDR_AUTOSTART=0` turns it off. */
  herdrAutostart: process.env.SHEPHRD_HERDR_AUTOSTART !== '0',
  /** The herdr binary autostart runs; launchd's PATH (scripts/install-launchd.sh) includes Homebrew's bin. */
  herdrBin: process.env.HERDR_BIN ?? 'herdr',
  claudeProjectsDir: path.join(home, '.claude', 'projects'),
  dataDir: process.env.SHEPHRD_DATA_DIR ?? path.join(home, '.shephrd'),
  /** Built PWA served in production. */
  webDist: path.resolve(import.meta.dirname, '../../web/dist'),
  /** Snapshot refresh debounce after herdr events. */
  snapshotDebounceMs: 400,
  /** Turn budget of the prompt-enrichment pass (workspace-agent/enrich.ts); the salvage call runs when it is used up. */
  enrichMaxTurns: Math.max(4, Number(process.env.SHEPHRD_ENRICH_MAX_TURNS) || 12),
  transcriptPollMs: 1500,
  maxMessagesPerSession: 600,
  /** Every Orchestrator gets a Status check this often. */
  statusCheckMs: 5 * 60_000,
  /** The first Status check pass waits for herdr and the transcript poll to have been read. */
  statusCheckFirstMs: 20_000,
};
