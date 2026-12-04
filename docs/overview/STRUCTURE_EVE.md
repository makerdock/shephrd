# STRUCTURE: eve-agent

The Workspace agent (orchestrator) on [Vercel eve](https://vercel.com/docs/frameworks/agents/eve), as a fourth driver
next to the Claude Agent SDK and acpx (Codex, Devin). Pick it in Settings → Orchestrator → "eve (OpenAI-compatible)"
(`PUT /api/orchestrator/harness {"driver":"eve","harness":"eve"}`). eve owns the agent loop, durable sessions, compaction,
retries and file memory; shephrd keeps the state machine, the ~31 tools, the per-turn context, cards and the ledger.

```
Mac / iPhone / any client ──shephrd routes (guard.ts)──▶ WorkspaceAgent ──EveBackend──▶ eve/client
                                                                                          │ Bearer <secret>, X-Shephrd-Workspace
                                                                                          ▼
                                            eve start --host 127.0.0.1 --port 4847 (server/src/eve/runtime.ts)
   instructions.ts / sandbox.ts ──GET /api/workspaces/:id/agent/eve/context (X-Shephrd-Eve)──▶ shephrd
   tools/shephrd.ts ──GET …/agent/tools, POST …/agent/tools/call──▶ shephrd (the same catalog every driver gets)
   agent.ts ──AI SDK OpenAI-compatible──▶ https://api.subq.ai/v1 (subq-savant-1.4), no AI Gateway
   memory.ts ──fileMemory(diskMemory)──▶ ~/.shephrd/eve/memory/<sha256>.json (0600)
eve's session events ──readEveSession──▶ transcripts/eve.ts (EveTracker) ──▶ the same ChatMessages as Claude
```

It is a separate npm workspace, run as its own Node process: eve builds the `agent/` directory into a Nitro server
(`.output/`), which `server/src/eve/runtime.ts` builds when the source is newer and starts on demand.

| File | Purpose |
|---|---|
| `agent/agent.ts` | The model: `createOpenAICompatible` from `SHEPHRD_EVE_BASE_URL` / `SHEPHRD_EVE_MODEL` / `SHEPHRD_EVE_API_KEY` (set by the server, `server/src/eve/settings.ts`), compaction window `SHEPHRD_EVE_CONTEXT_TOKENS` (default 400k). |
| `agent/channels/eve.ts` | Route auth: only `Authorization: Bearer $SHEPHRD_EVE_SECRET` (constant time), never a browser (`Origin` → 403), `X-Shephrd-Workspace` required and recorded as the session's principal (`workspace:<id>`, attribute `workspaceId`). No `localDev()`, no `none()`. |
| `agent/instructions.ts` | Dynamic instructions: the server's system prompt for the Workspace, read once per turn. |
| `agent/sandbox.ts` | `HostSandbox` in the Workspace folder (from the server), env not inherited (HOME, PATH only). |
| `agent/memory.ts` | One file-memory slot per Workspace (`byPrincipal`), on disk under `SHEPHRD_EVE_MEMORY_DIR`. |
| `agent/lib/disk-memory.ts` | `MemoryDocumentBackend` on disk: SHA-256 file names, compare-and-set on a version, serialized per key, atomic rename, 0600. Tests: `test/disk-memory.test.ts`. |
| `agent/lib/shephrd.ts` | The contract with the server: env names, `workspaceOf(session)`, `shephrd()` (loopback, `X-Shephrd: 1`, `X-Shephrd-Eve`). |
| `agent/tools/shephrd.ts` | Dynamic tools: shephrd's catalog per turn (memoized), each call forwarded to `/agent/tools/call`; an `isError` result is thrown so the model reads and corrects it. |
| `agent/tools/{bash,write_file,edit_file}.ts` | Disabled: no edits, and the shell is shephrd's `run_command` (server-side shell rules), as on every driver. `read_file` and `web_fetch` stay. |

**Security** (parity with `server/src/http/guard.ts`): eve binds 127.0.0.1 only; a fresh secret per start; its env is
built by the runtime (no server keys); clients never reach eve, only shephrd's guarded routes; the one eve-only shephrd
route checks the secret.

**State**: eve's local Workflow world, `eve-agent/.eve/.workflow-data` (gitignored): sessions survive restarts. One eve
process per directory — don't run `eve dev` here while the server runs eve. Logs: `~/.shephrd/eve.log`.

**Trying a model**: set the model in Settings → Orchestrator (eve), or `SHEPHRD_EVE_BASE_URL` / `SHEPHRD_EVE_MODEL` /
`SHEPHRD_EVE_API_KEY` in `~/.shephrd/.env`; the next turn restarts eve on it and resumes the same session.

`npm test -w @shephrd/eve-agent`, `npm run typecheck -w @shephrd/eve-agent`, `npm run build -w @shephrd/eve-agent`.
