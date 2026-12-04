# Move workspaces between machines

Grounded on `origin/main` 330411b. Terms follow CONTEXT.md. This is unrelated to `session-migration.md`, which moves a
live Session between harnesses on one machine.

## What exists, and what that forces

- Every store keys on herdr ids (`w1F0`, `w1F0:tK`, pane ids). They mean nothing on another machine, so an import needs
  an id map for workspace, orchestrator (tab), request, closed session, artifact, plan and reminder ids.
- Records live in `requests`, `plans`, `list_items`, `closed_sessions`, `memory` + `memory_meta`, `artifacts`,
  `artifact_actions`, `attention_*`, `reminders`, `routines`, `feedback_reports`, files under `uploads/` and `artifacts/`,
  and a per-Workspace playbook override. `listClosed` caps at 25 archived / 100 open and `listRequests` at 50, so the
  inventory queries the tables directly.
- There is no Workspace archive flag. A Workspace is "archived" when no herdr workspace has its id but rows for it remain.
- "Needs you" cards are rebuilt from requests, live state and PRs. They are not stored, so what moves is the request
  (`delivery`, `chat`, `decision`) and the dismissed / snoozed / cleared marks, remapped.
- `workspace_agents.session_id` and `ClosedSession.agentSessionId` resume one machine's harness. They are never exported.
- `remember()` defaults `ts` to now, dedupes by fingerprint and supersedes near-identical durable memories. An import
  passes the original `ts` and importance, and keeps stale/merged rows' status.
- `apiRouter` parses JSON at 256 KB, so manifests and blobs need their own raw chunk routes mounted before it, as `/tabs` does.
  A `phone` device reaches only `LAN_ALLOWLIST`; nothing here is added to it, so the routes are full-scope and loopback only.
- Both servers are already paired with the Mac over pinned TLS and bearer tokens. Neither knows the other.

## Design

**Relay.** The Mac app reads from the source and writes to the destination with two `APIClient`s. No server fetches a URL
it was handed, and no token leaves the Mac.

**Identity.** `github.com/<owner>/<repo>`, lower case, from `origin` (https, ssh, scp, `ssh.github.com:443`, `.git`, trailing
slash and user-info spellings are one identity). A repo with no GitHub remote is listed and blocked with its reason.

**Manifest.** `format: "shephrd-migration"`, `version: 1`, one per project, canonical JSON with a sha256. An unknown version
or format is refused. Records carry export-local ids. Every string is redacted on export and again on import.

**Work that isn't pushed.** A git bundle carries commits no remote has, stashes, and one snapshot commit per dirty worktree
(built with a temporary index, so the source tree, index and refs are untouched). Ignored files are not copied; the review
lists them. An untracked file that looks like a credential, an in-progress merge or rebase, a dirty submodule, a missing
LFS object or a working agent blocks that project until the user resolves it. Nothing is silently left out: inventory counts
equal exported + excluded-with-reason, and verification checks it.

**Destination job**, one per project, persisted after every step; its id is derived from the export and the repo, so a repeat
request returns the same job:
`preflight → transfer → clone → restore → import → verify → receipt`
- *preflight / before each step*: `statfs` free vs staging + clone + worktrees + blobs + headroom. Estimates are flagged as such.
  Short of space → `paused`, resumable.
- *transfer*: 4 MB chunks by offset into a staging dir, sha256 per blob; a resumed upload starts at the stored length.
- *clone*: `cloneRepo`, with this machine's own git/`gh` login. No login → `blocked: auth`, with the command to run. An existing
  checkout of the same identity is reused; its branches, worktrees and files are never overwritten (a clashing branch lands as
  `migrated/<branch>`).
- *import*: one SQLite transaction with a `migration_ids` map, so it lands whole or not at all and a replay finds its ids.
- *verify*: counts, branch heads, snapshot trees and blob hashes match the manifest.
- *receipt*: manifest hash + verified counts. The source archives its records only for a receipt that matches its own export;
  files, worktrees and branches stay where they are.

**Resume and Needs you.** Open orchestrators become portable handoffs (plan, request, dialogue tail, decisions), started only
when the user opens them. Answered approvals stay answered and are not replayed; unanswered ones return as cards whose ids
point at the new records. The global playbook on the destination is untouched; the Workspace override is added if none exists.

**Agent fallback.** A failed step can be handed to an agent on the machine that failed, with the job, step, redacted error and
repo path. It may not sign in, answer approvals or push. The step is marked done only by the same verification re-running.

## As built

What shipped differs from the design above in these places (routes, states and limits: docs/API.md "Moving Workspaces").

- **Import**: no `migration_ids` map. Ids on the destination are derived from the export id and the source id
  (`ids.ts` `derivedId`), and the table `migration_imports` records each export id with the manifest hash and the Workspace it
  landed in, so a replay writes nothing and other contents under the same id are refused.
- **Git state** is in the manifest (`git`: branches with `pushed`, stashes, worktrees with their snapshot and tree, the
  bundle's hash) and the handoffs too (`handoffs`), both validated by the reader. Snapshots are built in a scratch repository
  that borrows the source's objects, so the source's index, refs and objects are never written.
- **Uncommitted work arrives unstaged** (staged and unstaged edits are one snapshot). Where the folder already exists on the
  destination it is not applied: it is the last commit of `migrated/wip/<branch>`.
- **The receipt** names every table's row count, the file count and every branch, stash and snapshot head. The source checks
  all of them against its own export, that the receipt comes from another server, and that nothing changed since the scan;
  only then does it archive, and only the list items of the Projects the manifest named. Nothing on the source is deleted.
- **The sources keep running.** Their Sessions, reminders and routines are not stopped. A source that changes after the final
  recheck refuses the receipt (stale), so it can't be archived automatically; scan it again or archive it by hand.
- **Routines don't move** (counted in the exclusions: they watch a live Session). Reminders arrive paused.
- **Free space** is checked against the estimate the relay sends, not recomputed from the manifest.
- **No SSE event**: the Mac polls the export and job lists.
- **The agent fallback** (`assist.ts`), enforced: only for a failed `restore` or `verify`; Claude Code `--restricted` in
  `dontAsk` mode with a named tool list, no MCP server (so no Shephrd tool and no approval to answer) and none of the user's
  settings; git limited to a list of local commands (no `push`, `fetch`, `remote`, `config`, ref deletion, `reset`,
  `clean`, or any command taking diff options), `gh`, `ssh` and `curl` refused, shell syntax refused, no edits under `.git`
  and no reading of `.git/config` or `.git-credentials`; a git environment with no protocol, hook, editor or credential
  helper; at most two attempts; only the step's own check marks it solved, whatever the agent says. Instructed only (in its
  brief): not to delete a file that holds work, and to change nothing outside the repository and its worktrees.
- **Proof**: a two-server fixture and fault matrix (`server/scripts/migration-fixture.ts`, `machine-move/two-servers.test.ts`,
  `faults.test.ts`, `scope.test.ts`) and one recorded move (`docs/screens/workspace-migration/`). Two defects found by it were
  fixed: an edit that kept a file's size, made in the same second as the last index write, was taken as unchanged by the
  snapshot (an index copy lost git's racily-clean check); and a receipt archived Projects started after the scan.


| # | Slice | Touches | Blocked by |
|---|---|---|---|
| T1 | Contract, identity, inventory, export, atomic import | `packages/shared/src/migration.ts`, `server/src/machine-move/{identity,inventory,manifest,records}` | none |
| T2 | Git capture/restore, disk preflight, job engine, routes, receipt, fallback | `server/src/machine-move/{git,disk,jobs,routes,assist}`, one mount in `http/routes.ts` | T1 |
| T3 | Mac relay and UI | `mac/.../MachineMove*`, Settings tab, `APIClient` extension | T1 |
| T4 | Two-server fixtures, fault matrix, docs, rendered proof | tests, `docs/` | T2, T3 |

`workspace-agent/attention.ts` and the Needs-you types belong to the agent-recovery Session. This work reads them and adds no
field to `AttentionItem` or `RequestRecord`.

## Verification

Isolated data dirs and local bare repos only; never port 4848, never the user's workspaces. Builds and tests run one at a time,
after the load guard reports it is no longer overloaded.
