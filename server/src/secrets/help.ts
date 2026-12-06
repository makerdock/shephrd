/**
 * The words agents get about `request_secret`: the tool description (the headless Workspace agent's tool and the
 * plugin's MCP tool say the same thing) and the one prompt line for the Workspace agent and every Session's footer.
 */

/** The prompt line: Workspace agent role and Session footers (workspace-agent/agent.ts, sessions.ts, outcomes.ts). */
export const SECRET_LINE =
  'When you need an API key or secret, call `request_secret` instead of asking the user to paste it in chat: the user pastes it on a card and Shephrd writes it into the env file for you, so you never see it. You get back only `{saved: true, name, path}` (or `{cancelled: true}`); load it from that file, and never print, echo or log the value.';

export const SECRET_TOOL_HELP =
  'Ask the user for an API key or other secret without it passing through you or the chat: a "Needs you" card on their Mac and iPhone (with a push) shows the key name, why you need it and the file, with a secure paste field. When they save, Shephrd writes `NAME=value` into the env file (created if missing, other lines kept, mode 600) and you get only `{saved: true, name, path}`; `{cancelled: true}` if they cancel or it times out (15 minutes). The call waits until then. The target must be an env file (.env, .env.local, name.env) inside Shephrd\'s data dir or a repo/worktree of this Workspace, and gitignored. For a secret that is a file (an Apple push `.p8`, a `.pem`, a service-account `.json`) pass `kind: "file"` and/or `accept: [".p8"]`: the card takes a dropped or picked file (at most 1 MB, only those extensions) and saves it, mode 600, to `<data dir>/secrets/NAME<ext>`; you get the saved path. Pass `target` (an env file) too and the file text also goes into the env var NAME there (newlines as `\\n`). Not available in a cloud Session. Never ask for a secret in chat, and never print, echo or log the value once saved.';
