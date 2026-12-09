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
   memory.ts ──fileMemory(serverMemory)──GET/PUT /api/eve/memory/:key (X-Shephrd-Eve)──▶ shephrd.db `eve_scope_memory`
                         └─ read once to migrate: diskMemory ~/.shephrd/eve/memory/<sha256>.json (0600); the store itself under `eve dev`
eve's session events ──readEveSession──▶ transcripts/eve.ts (EveTracker) ──▶ the same ChatMessages as Claude
```

It is a separate npm workspace, run as its own Node process: eve builds the `agent/` directory into a Nitro server
(`.output/`), which `server/src/eve/runtime.ts` builds when the source is newer and starts on demand.

| File | Purpose |
|---|---|
| `agent/agent.ts` | The model: `createOpenAICompatible` from `SHEPHRD_EVE_BASE_URL` / `SHEPHRD_EVE_MODEL` / `SHEPHRD_EVE_API_KEY` (set by the server, `server/src/eve/settings.ts`), compaction window `SHEPHRD_EVE_CONTEXT_TOKENS` (default 400k). |
| `agent/lib/model-guard.ts` | Middleware around the model call (`wrapLanguageModel` in `agent.ts`): a stream that ends without a finish reason, a 5xx/408/429 or a network drop is retried once after 1.5 s; a second failure throws "The model stopped mid-reply, retry?" (the chat's failed-turn line). 4xx pass through. Text and reasoning chunks stream live; tool calls and finish are held until the call finishes. If text had already streamed when it failed, a `\uE000` restart delta precedes the retry's text; the chat fold keeps only the text after the last one (replace, never double), and `transformParams` strips it from the history sent back to the model. Logs `[eve-agent] usage input=… output=…` per call. Tests: `test/model-guard.test.ts`. |
| `agent/channels/eve.ts` | Route auth: only `Authorization: Bearer $SHEPHRD_EVE_SECRET` (constant time), never a browser (`Origin` → 403), `X-Shephrd-Workspace` required and recorded as the session's principal (`workspace:<id>`, attribute `workspaceId`). No `localDev()`, no `none()`. |
| `agent/instructions.ts` | Dynamic instructions: the server's system prompt for the Workspace, read once per turn. |
| `agent/sandbox.ts` | `HostSandbox` in the Workspace folder (from the server), env not inherited (HOME, PATH only). |
| `agent/memory.ts` | One file-memory slot per Workspace (`byPrincipal`), kept by the server (`serverMemory`) whenever there is a run secret; the disk backend is the store only when there is none (`eve dev`). `namespace` is eve's default, which hashes the app root's path into the key (see below). |
| `agent/lib/server-memory.ts` | `MemoryDocumentBackend` over `/api/eve/memory/:key`, keyed by the key eve hands a backend: `memory.scope.key`, an opaque `memscope1_` digest of namespace and principal (`SCOPE_KEY`; anything else is refused before a request is made). No Workspace is parsed from it, so a principal with no Workspace works the same. 404 → no document, 409 → `MemoryDocumentConflictError`, a transport error / 5xx / other status → thrown (never a disk write). Migration: on a 404, the disk backend is read and a document found there is created on the server (create-only; on a 409 the server's copy wins). Tests: `test/server-memory.test.ts`. |
| `agent/lib/disk-memory.ts` | The `MemoryDocumentBackend` on disk (the store under `eve dev`; under the server, only read to migrate): SHA-256 file names, compare-and-set on a version, serialized per key, atomic rename, 0600. Tests: `test/disk-memory.test.ts`. |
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

Server side: `server/src/eve/memory-store.ts` (table `eve_scope_memory (scope_key)`, compare-and-set on a version, 65,536 chars) and `memory-routes.ts` (`GET` / `PUT /api/eve/memory/:key`, eve process only, `X-Shephrd-Eve`; tests `memory.test.ts`).

**File memory, the rules**:

- The key is eve's, not ours. eve 1.9.0's `fileMemory` passes a backend `memory.scope.key`: `memscope1_` + base64url SHA-256 of the namespace and the principal scope. The principal JSON (`["service", …, "workspace:<id>"]`) is `scope.value`, which a backend never receives, so nothing may parse a Workspace out of the key.
- One store at a time. With a run secret the server is the only store: a failing or unreachable server fails that read or save (the model sees the tool error; nothing is reported saved that was not), and disk is never written. Without one (`eve dev`) disk is the only store and the server is never asked. There is no fallback write, so the two cannot drift apart.
- Disk documents from before the server kept memory migrate by themselves: the first read of a key the server does not have copies the disk document to the server. The disk file is left where it is and is not read again once the server has the key.
- The default namespace hashes the app root (the path of `eve-agent/`) into the key. That keeps the keys the disk files were saved under (so they migrate), and a machine with the checkout at the same path reaches the same rows; a checkout at another path gets other keys and starts empty. Pinning `namespace` in `agent/memory.ts` would lift that, at the cost of orphaning every document saved so far.
- Rows are not removed when a Workspace is deleted: the digest does not map back to a Workspace.
