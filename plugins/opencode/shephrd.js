/**
 * Shephrd's OpenCode plugin. herdr's own OpenCode integration reports state but not which session a pane runs, so
 * Shephrd would have to guess it from the pane's cwd. This plugin tells herdr the session id whenever OpenCode
 * creates or switches a session, which makes the pane's transcript in Shephrd exact.
 *
 * Installed by `plugins/opencode/install.sh` into ~/.config/opencode/plugins/. It does nothing outside herdr.
 */

const PANE = process.env.HERDR_PANE_ID;

/** @type {import('@opencode-ai/plugin').Plugin} */
export const ShephrdPlugin = async ({ $ }) => {
  let reported = null;
  const sessionOf = (event) =>
    event?.properties?.info?.id ?? event?.properties?.sessionID ?? event?.properties?.session?.id ?? null;

  return {
    event: async ({ event }) => {
      if (!PANE) return;
      if (!/^session\.(created|updated|idle|status)$/.test(event?.type ?? '')) return;
      const id = sessionOf(event);
      if (!id || id === reported || !String(id).startsWith('ses_')) return;
      // Only the top-level session: a subagent's child session must not replace the pane's own.
      if (event?.properties?.info?.parentID) return;
      reported = id;
      try {
        await $`herdr pane report-agent-session --source shephrd:opencode --agent opencode --agent-session-id ${id} ${PANE} -- opencode -s ${id}`.quiet();
      } catch {
        reported = null; // herdr not reachable right now; try again on the next event.
      }
    },
  };
};
