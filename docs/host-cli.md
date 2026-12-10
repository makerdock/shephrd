# host_cli: borrowing the Shephrd server's CLI logins from a box

Cloud Sessions kept asking the user for Railway / Vercel keys because their box isn't logged in to those CLIs. The
Shephrd server ("the parent") is. `host_cli` lets a box ask the server to run an allowlisted command and send back the
result. **The box never receives a credential**, only `{exitCode, stdout, stderr}`.

```
box: host_cli {tool:'railway', args:['logs','--service','api','--lines','200']}
  → outbox call → bridge → POST /api/mcp/host-cli (loopback, as the mirror pane)
  → rate limit → policy.decide ─ deny ─────────────────────────────▶ 400 + why
                      │ allow (read-only)        │ approve (a change)
                      │                          └▶ Needs-you permission card ─ no/timeout ▶ 403
                      ▼
  spawn('railway', argv) in the Workspace's checkout, server's login, no shell, 60 s
  → strip escapes → redact (+ server env secret values) → cap 200 KB → audit line → inbox → box
```

## For an agent in a box

- Use it **instead of** `request_secret` for Railway, Vercel and GitHub Actions. The CLOUD_FOOTER brief says so.
- `args` is an argv array, command first, flags after: `["env", "ls"]`, `["logs", "--service", "api", "--lines", "200"]`.
- Read-only commands answer at once. A change (redeploy, env set, deploy, rollback, domains) waits for the user's
  approval card; the call comes back when they answer (up to 10 minutes). Production changes are the user's call.
- If it says the repo isn't linked on the server, report that (someone must run `vercel link` / `railway link` in the
  Workspace's checkout on the server once). Don't work around it.
- 30 calls per 10 minutes per Session. Logs are read for 20 seconds and not followed; bound them with `--lines` / `--since`.
- Not available, ever: `env pull`, `railway run`, tokens, login/logout, shell passthrough, `gh api`.

The full command list and every status code are in `docs/API.md` ("Host CLI"); the code is `server/src/hostcli/`.

## Setting up Railway/Vercel on the server

The server must have the CLIs and a login for each. Nothing here ever reaches a box.

1. Install: `npm i -g @railway/cli vercel` (gh is usually there already). Or, with no install, set `SHEPHRD_HOST_CLI_NPX=1` in the server's environment: a missing CLI then runs through `npx --yes` (pinned: `@railway/cli@5`, `vercel@68`; override with `SHEPHRD_HOST_CLI_RAILWAY_PKG` / `SHEPHRD_HOST_CLI_VERCEL_PKG`). It is off by default, and slower on first use. Without either, host_cli answers "the railway CLI isn't installed on the Shephrd server; ask the Workspace agent to set it up", and the Session reports that instead of retrying.
2. Log in with a token, once, to the server: put these in `~/.shephrd/.env` (or the server's environment): `RAILWAY_TOKEN` (a project token, or `RAILWAY_API_TOKEN` for an account token), `VERCEL_TOKEN`, and, instead of running `vercel link`, `VERCEL_ORG_ID` + `VERCEL_PROJECT_ID`. A Workspace agent can collect them with `request_secret` (target `~/.shephrd/.env`). They are passed only to the CLI's child process, never echoed, and redacted from its output. Interactive `railway login` / `vercel login` on the server also work.
3. Link the repo checkout once (`railway link`, `vercel link`), unless the ids above are set.

## Operating it (the server's owner)

- See "Setting up Railway/Vercel on the server" above for installs and tokens.
- Link each Workspace's checkout once: `vercel link` and `railway link` in the repo root. A missing Vercel link is detected up front; a missing Railway link is detected from the CLI's own message.
- The audit log is `~/.shephrd/host-cli-audit.jsonl` (`GET /api/host-cli/audit` shows the newest).
- `vercel deploy` uploads the server's checkout of the repo, not the Session's branch; ship the branch first.

## Threat model

| Threat | Mitigation |
|---|---|
| A compromised or prompt-injected box asks for secrets | No allowlisted command prints a value: `env pull`, `railway run`, `variables` with values, `gh auth token`, `gh api` are not in the table; `railway variables` is run with `--json` by the server and only key names are returned. Output is also redacted (token shapes, `KEY=value`, and every secret-looking value of the server's own environment, literally). |
| Shell injection through args | `args` is an argv array, spawned with `shell: false`; the argv is rebuilt from parsed pieces; values and positionals are limited to a plain charset (`;`, `&`, `|`, `$`, backticks, quotes, newlines refused); a value starting with `-` can't smuggle a flag; `--` refused. |
| Arbitrary or unlisted commands, flag tricks (`--cwd`, `--token`, `--scope`, `--repo`, `-e`, combined short flags) | A command runs only if its full path is in the table and every flag is in that command's own list. |
| Destructive or production changes by a box | Every mutation needs a Needs-you approval naming the Session, the exact command and the project. Production ones can't be approved by the Workspace agent (`isProdHostCli`). No answer in 10 minutes is a no. |
| Reaching other projects or teams the server can see | Runs only in the Workspace's checkout with `cwd: 'repo'`; no `--scope`, `--repo`, `--cwd`, `--token`. (A deployment URL positional of another project the server's login can read is not blocked: known limit.) |
| Runaway cost, DoS, log flooding | 30 calls / 10 min per Session (refused calls count), 4 concurrent, 60 s (logs 20 s) with the process group killed, 2 MB read cap, 200 KB reply cap, no `--follow`. |
| Tampering with the primary checkout | Read-only use: the allowlist has no `link`, `pull`, `init`, `env pull`; nothing writes into the repo. (A CLI may touch its own cache under the server's HOME.) |
| Repudiation | Every call (allowed, refused, limited) is one redacted JSONL line: Session, tool, args, verdict, who approved, exit code. |
| The guard | `guard.ts` is unchanged: the route is an ordinary `/mcp/*` route (localhost, `X-Shephrd: 1`, mirror pane scope), not on the LAN allowlist. |
| Output as an injection vector | The reply is data from third-party services; the tool description tells agents to treat it as such. |
