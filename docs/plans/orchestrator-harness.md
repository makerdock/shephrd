# Plan: harness-switchable Workspace agent (SDK Claude / acpx Claude / acpx Codex)

Status: plan only (no code changed). Written 2026-11-26.

Update 2026-12-01: Claude runs on the Agent SDK only; acpx drives Codex and Devin. Claude through acpx lost skills, hooks,
Composio, approval cards, images and its own shell, and the chats got visibly worse. The parts on acpx-claude below are history.

**Goal.** Make the headless Workspace agent's harness a setting the user can switch: the embedded Claude Agent SDK
(today's behavior, full Claude Code fidelity) or acpx driving `claude` or `codex`. Motivation: the user's Claude
subscription exhausts mid-cycle, and pointing the SDK at third-party Anthropic-compatible endpoints (z.ai, Baseten)
degrades badly — the translation shim plus the Claude-shaped payload costs more quality than the model swap itself.
Codex CLI on a ChatGPT plan is a first-class model/harness pairing with flat-rate economics, and acpx is already a
proven driver in this repo (the PA, the workspace profiler, the prompt parser).

**Acceptance.** `PUT /api/settings` (or a workspace-agent settings route) flips the orchestrator harness; the running
agent finishes its session and the switch lands on its next wake, exactly like `orchestrator-model.json` today. A
Workspace agent running on acpx-codex can do the full supervision loop: receive a user message, spawn a Session,
track reports, answer questions, close a Session. `npm run lint` passes; the existing workspace-agent tests pass
unchanged against the SDK backend.

---

## 1. Research findings the design is built on

### Why third-party endpoints degrade today (three separate causes)

1. **The model itself** — GLM/DeepSeek are weaker than Claude at long-horizon supervision. No harness fixes this.
2. **The translation shim** — z.ai/Baseten `/api/anthropic` endpoints translate the Anthropic Messages format onto the
   provider's native API; tool calling and streaming edge cases leak. A harness that speaks to providers natively
   removes this entirely.
3. **The Claude-shaped payload** — the orchestrator runs `systemPrompt: { preset: 'claude_code' }` plus
   `settingSources: ['user', 'project']` (`agent.ts:459-460`), a long Claude-tuned system prompt non-Claude models
   carry poorly.

Causes 2 and 3 are harness problems. Cause 1 sets a quality floor no migration crosses — worth measuring with a quick
manual comparison before committing to the full build.

### acpx capabilities and limits (checked against acpx.sh/permissions and the in-repo driver)

- **Already in the repo**: `server/src/pa/acpx.ts` — named persistent sessions (`sessions ensure`), per-prompt
  `runPrompt` with NDJSON streaming (text chunks + tool events), `cancel`, `--ttl` idle shutdown, `--model`,
  `--append-system-prompt`, `--mcp-config`. The PA runs exactly the persistence model the orchestrator needs.
- **Harness is a runtime parameter**: `PA_AGENTS = ['claude', 'codex', 'devin']`. `claude` via acpx uses the local
  Claude login — the subscription works identically to the SDK path.
- **Permission system**: modes `--approve-all` / `--approve-reads` / `--deny-all`, plus `--permission-policy` with
  `autoApprove` / `autoDeny` / `escalate` / `defaultAction` matched on tool kind, title, or raw input tool/name.
- **The critical gap: no interactive mid-turn permission brokering.** With no TTY, an escalated request is *denied
  for that turn* (details in `_meta.acpx.permissionEscalation`) "so an orchestrator can resume with a broader policy."
  There is no equivalent of the SDK's `canUseTool`, which blocks the call in place, shows the Needs-you card, and
  resumes the same turn. This shapes the whole design — see §4.
- **Env inheritance**: the acpx child process env passes through to the agent it spawns, so `ANTHROPIC_BASE_URL` /
  `ANTHROPIC_AUTH_TOKEN` from `orchestrator-model.json` keep working for acpx-claude unchanged (the existing
  `acpxEnv()` already composes `headlessEnv()`).

### What the SDK integration actually provides today (the migration surface)

All in `server/src/workspace-agent/agent.ts` (1195 lines):

| SDK feature | What it does for the orchestrator |
|---|---|
| `query()` + `Inbox` async iterable | Continuous streaming session; messages carry `priority: 'next' \| 'later'` so a report never cuts into the user's turn |
| `createSdkMcpServer` + ~25 `tool()`s | The orchestrator's tools (`spawn_session`, `send_to_session`, `close_session`, `merge_pr`, routines, reminders, artifacts, ideas, secrets, composio…) run in-process |
| `canUseTool` | Interactive approval → Needs-you card, turn resumes in place |
| `PreToolUse` hook (`guard()`) | Hard denies edits whatever the user's permission settings say; read-only shell allowed, destructive refused |
| `UserPromptSubmit` hook (`turnContext()`) | Fresh `<shephrd-context>` every turn: live Sessions, open requests, routines, reminders, memory, playbook updates |
| `settingSources` + `init` message | User skills/plugins/CLAUDE.md load; live capabilities (MCPs, skills, plugin errors) reported to the app |
| `resume` + `agentSession` ledger | Session continuity across restarts and the 10-minute idle shutdown |

### The key insight that makes acpx viable here

Almost everything the SDK hooks provide is **already computed server-side as plain text or plain functions**:

- `turnContext()` builds a string. Prepending it to the outgoing message is equivalent to the hook — arguably cleaner.
- The guard rules (`guardDecision`, `isReadOnlyCommand`, `DESTRUCTIVE_COMMAND`) are pure functions on tool name +
  input. They translate into acpx permission policy plus, where policy can't express them, MCP-tool design.
- The orchestrator never edits files *by design*, and everything consequential it does (spawn/close/message Sessions,
  merge PRs) already goes through Shephrd's own MCP tools — trusted server code. Its raw shell need is almost entirely
  read-only inspection. That is exactly the PA's trust model (ADR-0003: instructions, not enforcement; logged in the
  open).

---

## 2. Design: one driver interface, two backends

```
                 ┌────────────────────────────┐
                 │      WorkspaceAgent         │  state machine, approvals, queued sends,
                 │  (agent.ts, slimmed)        │  idle timer, ledger, capabilities publish
                 └─────────────┬──────────────┘
                               │ OrchestratorDriver
              ┌────────────────┴─────────────────┐
              │                                  │
   ┌──────────▼──────────┐           ┌───────────▼──────────┐
   │   SdkDriver          │           │   AcpxDriver          │
   │   (today's code,     │           │   pa/acpx.ts, grown   │
   │   default for claude)│           │   claude │ codex      │
   └─────────────────────┘           └──────────────────────┘
```

```ts
interface OrchestratorDriver {
  start(): void;                 // idempotent; resumes the saved session if there is one
  push(text: string, opts: { priority: 'next' | 'later'; tag?: 'report' | 'reminder' }): void;
  interrupt(): Promise<void>;
  stop(): void;                  // cooperative: the session persists, the process may exit
  readonly events: AsyncIterable<DriverEvent>;
}

type DriverEvent =
  | { type: 'init'; sessionId: string; capabilities?: LiveInit }   // acpx: capabilities absent or degraded
  | { type: 'text' }                                               // activity heartbeat (streaming output)
  | { type: 'result'; ok: boolean; detail?: string }               // turn ended
  | { type: 'permission-request'; id: string; tool: string; input: unknown }  // SDK only in v1; see §4
  | { type: 'ended' };                                             // process exited (idle shutdown or stop)
```

The `WorkspaceAgent` class keeps everything harness-agnostic: `state`/`set()`, the approvals map, `send()`/`report()`,
the push chain, idle arming, `turnContext()` text building (now done by the agent, not a hook), capability publishing.

**Default stays the SDK driver for `claude`.** Nothing changes for a user who never touches the setting — including
`settingSources` fidelity (skills, plugins, CLAUDE.md) that acpx-claude cannot fully replicate.

## 3. The acpx backend

### 3.1 Extract the tools into a stdio MCP server

The ~25 in-process tools are closures over `WorkspaceAgent` internals (`this.ws()`, `this.fleet`, `this.emit`,
`findSession`, the approvals). Refactor:

- `server/src/workspace-agent/orchestrator-tools.ts` (new): every tool as `{ name, description, schema, run(ctx, args) }`
  where `ctx` is a narrow interface (`workspaceId`, fleet accessor, approval asker, activity). Pure extraction — the
  SDK driver's in-process `createSdkMcpServer` consumes the same definitions, so the two backends can never drift.
- `server/src/workspace-agent/mcp-stdio.ts` (new): a stdio MCP server entry point exposing the same tools, launched
  per-workspace with `SHEPHRD_WORKSPACE_ID` in its env, talking back to the server over the existing internal routes
  (the pattern `plugins/claude-code/mcp/shephrd-mcp.mjs` already uses for tab agents — but with the *orchestrator* tool
  set, which is a superset).
- The acpx driver's `--mcp-config` points at a generated config file (same pattern as `pa/mcp.ts`) with
  `cwd`/`env` pinning the workspace.

### 3.2 Session and lifecycle semantics

- **One named acpx session per Workspace**: `orchestrator-<workspaceId>`, `cwd = ws.root`. Sessions persist in the
  harness's own storage; the ledger's `agentSession` row records `{ harness, sessionName, root }` instead of the SDK
  session id. `ensureSession` on start, exactly like the PA.
- **Turn-per-prompt**: acpx is one `runPrompt` per turn, not a continuous stream. The driver keeps a queue:
  - `priority: 'later'` (reports, reminders) always queue and concatenate into the next prompt.
  - `priority: 'next'` (user messages) queue behind a running turn; if the user sends while a turn is mid-flight,
    v1 simply waits — the turn boundary is typically seconds away. (A cancel-and-reprompt optimization is a possible
    later refinement using `cancelPrompt`; it burns partial-turn context, so it is not obviously better.)
  - Every prompt is prepended with the `turnContext()` text — replacing the UserPromptSubmit hook.
- **Idle**: acpx `--ttl` already shuts the live harness process down after idle seconds; the named session persists.
  This maps directly onto today's `IDLE_MS` behavior minus the explicit `resume` bookkeeping — acpx handles it.
- **Images**: no image blocks over the stdin prompt path. Always use the existing `describe.ts` fallback (describe
  images with the cheap model, paste descriptions). Simpler and already written.
- **Interrupt**: `cancelPrompt` exists and is exported already.

### 3.3 Endpoint and model config

- acpx-claude: `orchestratorModelEnv()` composes into `acpxEnv()` unchanged — z.ai/Baseten keep working for users who
  want them, now with the *option* of codex instead.
- acpx-codex: `--model` passes through; auth is whatever the local `codex` login is (ChatGPT plan or API key).
- New settings shape (extends, not replaces, `orchestrator-model.json` semantics):

```jsonc
// <dataDir>/orchestrator-harness.json
{
  "driver": "sdk" | "acpx",        // default "sdk"
  "harness": "claude" | "codex",   // acpx agent; default "claude"
  "model": null                     // optional --model override
}
```

Applied exactly like today: read in `start()`, a running agent finishes its session, the switch lands on the next
wake. Wire types in `packages/shared` + GET/PUT routes mirroring `/api/orchestrator/model`; Mac `Codable` mirrors in
the same commit per repo rules.

### 3.4 Harness switching

- Switching harness **starts a fresh session** — a claude conversation cannot resume on codex. This is cheap by
  design: real state lives in SQLite (ledger, plans, requests) and long-term memory, and every prompt carries the
  injected `<shephrd-context>`. What is lost is conversational nuance.
- Optional polish (not v1): on switch, summarize the old transcript with `askHaiku` (`cheap-model.ts`) into the new
  session's first prompt.

## 4. The permission design — the one real loss, and how v1 handles it

**Amendment from implementation (M4)**: acpx policy matching is exact lowercase tokens (the tool kind, full title,
tool name, title's first word), never a pattern — so "destructive commands as autoDeny title patterns" as written
below is impossible. What shipped instead: the policy denies the `execute` kind wholesale along with `edit`/`delete`/
`move`, and a `run_command` MCP tool (shell-rules.ts) carries every command the orchestrator runs, enforcing the
destructive list in Shephrd's own code — strictly stronger than the SDK path, where enforcement depends on the
harness firing hooks. The policy is `autoDeny: [edit, delete, move, execute]`, `defaultAction: approve`, so MCP
tools flow whatever token shape a harness gives them. `run_command` is filtered out of the SDK backend's
registration (the SDK agent keeps its guarded Bash; one shell per agent). A second gap the plan missed entirely:
acpx writes no Claude Code JSONL, and the whole chat pipeline (tracker poll, acks, decision anchors) reads one —
the acpx backend synthesizes that JSONL itself at the path `locateTranscript` resolves (user turns as they are sent,
assistant prose at turn end, tool calls live), so every downstream reader is unchanged.


What acpx cannot do: block a tool call mid-turn, ask the user, resume the same turn. The SDK driver keeps the full
Needs-you card flow; the acpx driver in v1 replaces it with **policy + transparency**, the PA's ADR-0003 model:

```
--permission-policy (claude template):
  autoApprove: [read, search kinds; mcp shephrd tool names; composio]
  autoDeny:    [edit, write kinds]
  execute:     handled below
```

Shell (`execute` kind) is the hard part — acpx policy matching on title/input is regex-level, and Shephrd's existing
`isReadOnlyCommand`/`DESTRUCTIVE_COMMAND` classification is much richer than what policy regexes should try to
replicate. So for v1:

- **Shell is auto-approved for acpx-claude/codex with the destructive-command list compiled into the policy as
  autoDeny title patterns** (force push, push to main, `gh pr merge`, `rm -rf`, worktree/branch deletion — the
  `DESTRUCTIVE_COMMAND` regex adapted per harness), and every command the orchestrator runs is **announced in the
  chat as it runs** (the PA's mechanism: tool events stream over NDJSON already; surface `execute` events as chat
  entries). Edits stay hard-denied; consequential mutations never needed shell anyway — they are MCP tools.
- The reasoning, to be written into an ADR next to 0003: the Workspace agent's blast radius without Edit/Write is
  small; everything irreversible either is an MCP tool (server-side, policy-controlled) or matches the destructive
  deny-list; and the user can watch every command live. If this turns out to be wrong in practice, the fallback is
  deny-then-reprompt: autoDeny+escalate shell, surface `_meta.acpx.permissionEscalation` as a Needs-you card, and on
  approval re-prompt "approved: <command>" with a one-off broader policy. That flow is spec'd here but deliberately
  not built in v1 — it is lossy (the agent re-decides, context is spent) and may prove unnecessary.
- **Hard rule preserved**: under no circumstances does the acpx backend loosen what `guard()` enforces today —
  no edits, no destructive git. This is the same class of invariant as `http/guard.ts`.

## 5. What stays SDK-only (accepted losses on acpx, documented)

| Loss | Mitigation |
|---|---|
| `settingSources` user skills/plugins/CLAUDE.md | The orchestrator prompt is fully custom (`buildSystemPrompt`); the loss is incidental user skills. Codex reads `~/.agents/skills` (verified in `agent-tools-spikes.md`) — linking `~/.claude/skills` there helps codex specifically |
| Live capabilities from `init`/`mcpServerStatus()` | Publish *configured* capabilities instead (the `capabilities/launch.ts` `paneId` mechanism Sessions already use) |
| `priority` semantics mid-turn | Coarse turn-boundary batching; acceptable for a supervision loop |
| Interactive approvals | §4 policy + transparency |
| Playbook fingerprint injection | Works unchanged — it is part of the context text already |

## 6. Milestones

1. **Extract, no behavior change** — done (9700600).
2. **Driver interface + SdkDriver** — done (5f685d5).
3. **stdio MCP server** — done (bb40b30): verified by `mcp-stdio.test.ts` (the stdio child against a stand-in HTTP
   server) and `orchestrator-tools.test.ts` (every schema converts).
4. **AcpxDriver, claude** — done: queue semantics, context prepend, the policy (amended, see §4), settings file +
   routes + wire types + Mac mirror, the synthesized transcript (verified through the real `TranscriptTracker` in
   `acpx-backend.test.ts`). Remaining verification: one workspace flipped to acpx-claude; full supervision loop by
   hand (message → spawn → report → close); confirm destructive-command denial and edit denial fire.
5. **Codex template** — per-harness policy template + model settings. Verify: same loop on codex, on a real repo,
   with attention to how codex-acp reports shell commands (argv vs string — `toolEvent()` in `pa/acpx.ts` already
   normalizes this).
6. **UI** — settings sheet section: driver/harness picker + the model/endpoint rows, with a line explaining the
   switch semantics (fresh session on change).
7. **(Optional) summary handoff** on harness switch.

Each milestone is independently mergeable; 1–2 are pure refactors with zero behavior change and derisk everything after.

## 7. Open questions to resolve before/during build

- **Measure first** (half an hour, no code): run three real orchestrator-style prompts through codex-acp in a
  throwaway repo and compare quality against the degraded z.ai experience. If codex is not clearly better, the model
  floor is the problem and this whole plan is lower priority than just waiting out the subscription.
- Does acpx-codex's ACP adapter surface enough tool-event detail for the chat transparency in §4? (`toolEvent` parsing
  exists for the PA, but codex's titles/kinds need a look.)
- ChatGPT plan rate limits vs. an always-on orchestrator that wakes on every Session report — the volume is real
  (2-hourly health checks plus every report). Worth a day of measurement before committing a whole fleet to it.
- Should the driver setting be global (like `orchestrator-model.json`) or per-workspace? Plan assumes global,
  matching the existing precedent; per-workspace is a small delta if wanted.
