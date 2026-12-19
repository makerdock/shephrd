Captured from the instabox 0.8.805+4d76ba8b25 native binary (linux-amd64) on 2026-12-19: `--version`, the `--help` of
every subcommand whose flags `instabox.ts` passes (`REQUIRED_FLAGS`), and the signed-out `--json` error (exit 3).
The sandbox had no instabox sign-in; the signed-in JSON (below) came from the Workspace agent. `create`, `resume`, `rm` and `whoami` bodies are NOT captured (`create`/`resume` print a machine like `ls` items). Re-capture with a signed-in CLI when bumping
`VERIFIED_CLI`.

`ls.json`, `secrets-ls.json`, `usage.json` and `exec.json` are signed-in 0.8.805 `--json` shapes captured by the Workspace
agent from the server, rewritten with REDACTED ids and made-up numbers (the repo is public). Keep them redacted. They
carry the field set of the real output, not its values. `exec` stdout is capped at 1,048,576 bytes with `truncated: true`.
Note: the 0.8.805 `usage` cost has no `costUSD` (see `linuxCost`).
