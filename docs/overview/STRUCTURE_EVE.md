# STRUCTURE: eve-agent

The Workspace agent (orchestrator) on [Vercel eve](https://vercel.com/docs/frameworks/agents/eve), as a fourth driver
next to the Claude Agent SDK and acpx (Codex, Devin). Pick it in Settings → General → "Workspace chats run on" → eve, or
Settings → Orchestrator → "eve (OpenAI-compatible)" (`PUT /api/orchestrator/harness {"driver":"eve","harness":"eve"}`).
It stays when the primary agent changes: only picking another harness for Workspace chats replaces it. eve owns the agent loop, durable sessions, compaction
and retries; shephrd keeps the state machine, the ~31 tools, the per-turn context, memory, cards and the ledger.

```
Mac / iPhone / any client ──shephrd routes (guard.ts)──▶ WorkspaceAgent ──EveBackend──▶ eve/client
                                                                                          │ Bearer <secret>, X-Shephrd-Workspace
                                                                                          ▼
                                            eve start --host 127.0.0.1 --port 4847 (server/src/eve/runtime.ts)
   instructions.ts / sandbox.ts ──GET /api/workspaces/:id/agent/eve/context (X-Shephrd-Eve)──▶ shephrd
   tools/shephrd.ts ──GET …/agent/tools, POST …/agent/tools/call──▶ shephrd (the same catalog every driver gets)
   agent.ts ──AI SDK OpenAI-compatible──▶ https://api.subq.ai/v1 (subq-savant-1.4), no AI Gateway
eve's session events ──readEveSession──▶ transcripts/eve.ts (EveTracker) ──▶ the same ChatMessages as Claude
```

It is a separate npm workspace, run as its own Node process: eve builds the `agent/` directory into a Nitro server
(`.output/`), which `server/src/eve/runtime.ts` builds when the source is newer (an edited, added or
deleted file) and starts on demand.

| File | Purpose |
|---|---|
| `agent/agent.ts` | The model: `createOpenAICompatible` from `SHEPHRD_EVE_BASE_URL` / `SHEPHRD_EVE_MODEL` / `SHEPHRD_EVE_API_KEY` (set by the server, `server/src/eve/settings.ts`), compaction window `SHEPHRD_EVE_CONTEXT_TOKENS` (default 400k). |
| (server) default driver | eve is the default Workspace agent driver for new installs and new agents only (`server/src/workspace-agent/orchestrator-harness.ts`): without a SubQ key or with an unusable `SHEPHRD_EVE_BASE_URL` it falls back to Claude with a notice. Existing installs are pinned to their old driver at boot and running agents keep their recorded one. |
| `agent/lib/model-guard.ts` | Middleware around the model call (`wrapLanguageModel` in `agent.ts`): a stream that ends without a finish reason, a 5xx/408/429 or a network drop is retried once after 1.5 s; a second failure throws "The model stopped mid-reply, retry?" (the chat's failed-turn line). 4xx pass through. Text and reasoning chunks stream live; tool calls and finish are held until the call finishes. If text had already streamed when it failed, a `\uE000` restart delta precedes the retry's text; the chat fold keeps only the text after the last one (replace, never double), and `transformParams` strips it from the history sent back to the model. Logs `[eve-agent] usage input=… output=…` per call. Tests: `test/model-guard.test.ts`. |
| `agent/channels/eve.ts` | Route auth: only `Authorization: Bearer $SHEPHRD_EVE_SECRET` (constant time), never a browser (`Origin` → 403), `X-Shephrd-Workspace` recorded as the session's principal (`workspace:<id>`, attribute `workspaceId`; an invalid id → 403). With the bearer but no header the caller is `shephrd:control` with no Workspace (what `eve eval` probes `/info` as): it can run no tool, read no Workspace's instructions and open no sandbox. No `localDev()`, no `none()`. Tests: `test/channel-auth.test.ts`. |
| `agent/instructions.ts` | Dynamic instructions: the server's system prompt for the Workspace, read once per turn. |
| `agent/sandbox.ts` | `HostSandbox` in the Workspace folder (from the server), env not inherited (HOME, PATH only). |
| `agent/lib/shephrd.ts` | The contract with the server: env names, `workspaceOf(session)`, `shephrd()` (loopback, `X-Shephrd: 1`, `X-Shephrd-Eve`). |
| `agent/tools/shephrd.ts` | Dynamic tools: shephrd's catalog per turn (memoized), each call forwarded to `/agent/tools/call`; an `isError` result is thrown so the model reads and corrects it. |
| `agent/tools/{bash,write_file,edit_file}.ts` | Disabled: no edits, and the shell is shephrd's `run_command` (server-side shell rules), as on every driver. `read_file` and `web_fetch` stay. |

**Timestamps and usage** (`server/src/transcripts/eve.ts`): a message's `ts` is eve's event time (`meta.at`) when it is a real
one, else receipt time — eve stamps progress records (streamed text) with the epoch before its first commit, which used to
land as `ts: 0`; `push` also guarantees no message is below 2020. eve's `usage.recorded` events are summed per turn
(`EveFold.usage`, `EveTracker.usage`: input, output, cache tokens, cost when the provider gives one) and one
`[eve] usage session=… turn=… input=… output=…` line goes to the server log when a turn settles. No UI shows it yet.

**Security** (parity with `server/src/http/guard.ts`): eve binds 127.0.0.1 only; a fresh secret per start; its env is
built by the runtime (no server keys); clients never reach eve, only shephrd's guarded routes; the one eve-only shephrd
route checks the secret.

**State**: eve's local Workflow world, `eve-agent/.eve/.workflow-data` (gitignored): sessions survive restarts. One eve
process per directory — don't run `eve dev` here while the server runs eve. Logs: `~/.shephrd/eve.log`.

**Trying a model**: set the model in Settings → Orchestrator (eve), or `SHEPHRD_EVE_BASE_URL` / `SHEPHRD_EVE_MODEL` /
`SHEPHRD_EVE_API_KEY` in `~/.shephrd/.env`; the next turn restarts eve on it and resumes the same session.

`npm test -w @shephrd/eve-agent`, `npm run typecheck -w @shephrd/eve-agent`, `npm run build -w @shephrd/eve-agent`.

**Memory**: the app has no memory slot, and eve adds none by itself. What the agent remembers is Shephrd's: long-term memory (`server/src/memory/`, recalled into each turn's `<shephrd-context>`) and the playbook, the same on every driver. An install that ran the earlier file memory may still have the `eve_scope_memory` table or files in `~/.shephrd/eve/memory`; nothing creates, reads or deletes them now.

## Skills

eve has no skill loader of its own; it gets the Workspace agent's skills from the server, through the same catalog the composer's `/` list reads
(`server/src/capabilities/skill-catalog.ts`; no second list). Only on the eve driver (`OrchestratorToolContext.fileSkills`, `buildAgentContext({fileSkills})`):

- **In context**: the per-turn `<shephrd-context>` has a "Skills (N)" block, name, `(source)` and one line each (80 at most, then "N more: skill_list"): the project, user and plugin skills the Claude orchestrator has (the inventory's, minus the Workspace's denied ones) and the taught ones.
- **On demand**: `skill_list` lists them all and `skill_get <name>` returns the body (a folder skill's SKILL.md without its frontmatter, with its `folder`; a taught skill's live version). Claude-driver orchestrators keep their own Skill tool and see only taught skills here.
- **`/skill-name [args]`**: a message that starts with it, for a skill the catalog has, gets that skill's body and the arguments in the turn's context (`skillInvocationBlock`), so the model follows it with no `skill_get` round trip; the chat still shows the message as typed (the block is in the stripped context). An unknown `/name` is an ordinary message. A taught skill loads this way on every driver; a folder skill only on eve.
- Tests: `server/src/capabilities/skill-catalog.test.ts` (the context block, the `/skill` turn, `skill_list` / `skill_get`).

## Reply evals (opt-in, call the real model)

`npm run eval -w @shephrd/eve-agent` (Node 24; `eve eval` flags pass through: `npm run eval -w @shephrd/eve-agent -- ask-decision --repeat 3`) runs `eve-agent/evals/` against the model in `SHEPHRD_EVE_BASE_URL` / `SHEPHRD_EVE_MODEL` / `SHEPHRD_EVE_API_KEY` (SubQ by default). It is never part of `npm test` (lint typechecks it, nothing more): it costs tokens and a model can fail a case one run in ten, so read a red case before blaming the change, and `--repeat 3` to see how often. About 8 short model calls per run.

The evals test the agent's *reply behavior*, not the tools: the real system prompt (`buildSystemPrompt` over the default playbook plus the shell rule) and the real tool catalog come from `server/src/eve/eval-host.ts`, a loopback stand-in for the three routes eve reads (`/eve/context`, `/tools`, `/tools/call`) whose tool results are fixed. Each case's Workspace id (`X-Shephrd-Workspace`) selects its fixtures, so no real Session, PR or card is touched and port 4848 is not used. A tool a case has no fixture for answers with an error. Fixed results on the server, not eve's `stubs`, because eve's stubs need a channel that grants `allowToolStubs`, which this one never does.

**The live data dir is never opened.** The server's modules read `SHEPHRD_DATA_DIR` and open `<dataDir>/shephrd.db` (running their CREATE/ALTER TABLE) when they are imported, so an eval file may import a server module as a type only. `evals/host.ts` sets the env to a scratch folder, refuses to continue if the data dir is unset or inside `~/.shephrd`, and then loads `eval-host.ts` with `import()`; the `eval` script also starts node with `SHEPHRD_DATA_DIR=$(mktemp -d)`. `test/eval-isolation.test.ts` pins all three: the guard, no static server import in `evals/`, and a child process with a temp `HOME` whose `~/.shephrd` stays absent while the database appears in the scratch dir.

| File | Purpose |
|---|---|
| `evals/evals.config.ts` | `setup` / `teardown` (before eve starts its server, and after) call `host.ts`; `targetAuth` sends the secret as bearer. Imports no server module. |
| `evals/host.ts` | `startIsolatedEvalHost`: scratch dir, throwaway secret, sets `SHEPHRD_DATA_DIR` / `SHEPHRD_EVE_SECRET`, checks the data dir is not `~/.shephrd` (`assertScratchDataDir`), and only then loads the eval host with `import()` and sets `SHEPHRD_PORT`. `stopIsolatedEvalHost` closes it and removes the scratch dir. Tests: `test/eval-isolation.test.ts`. |
| `evals/fixtures.ts` | The fixed world: Sessions (Login fix with PR #412 in conflict, Docs typo working) and each case's tool results. |
| `evals/lib.ts` | `openCase` (a session for a fixture case; the header goes on every request) and `turn` (the per-turn `<shephrd-context>` plus the message). |
| `evals/checks.ts` | Pure reply checks: ui block, markdown table, heading, line count, fenced shell blocks, "asks the user to decide", PR mention, "claims done or merged" (negated and still-to-come clauses excused), "says it has no <Session>" and "gives <Session> a status". Tests: `test/eval-checks.test.ts`. |
| `evals/status-from-data.eval.ts` | A status answer comes from the data (PR #412, the conflict), a Session that isn't there gets no invented status, and `answer_question` is called. |
| `evals/ask-decision.eval.ts` | A `[report]` that a PR is ready: `ask_decision` with 2–4 choices, the recommended first; `merge_pr` never called. |
| `evals/report-short.eval.ts` | A routine `[report]`: at most 3 lines, no header, table or ui block, no card. |
| `evals/ui-for-rows.eval.ts` | A simple question has no ui block; a request for rows gets a ui block or table, and the ui block is not the whole answer. |
| `evals/pr-state.eval.ts` | A PR in conflict is reported with its number and its state, never as done or merged. |
| `evals/copyable-command.eval.ts` | A command for the user to run is in a fenced `bash` block. |

Add a case: a fixture entry in `CASES` (its tools), an `*.eval.ts` that opens it with `openCase`, and a pure check in `checks.ts` (with a test) when the property is about the shape of the text. Keep prompts short and results fixed. Server tests for the host: `server/src/eve/eval-host.test.ts`.
