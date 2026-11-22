# 0005 — The Workspace agent runs headless on the Claude Agent SDK; Sessions are worktree workspaces

## Context

The first Workspace agent was Claude Code in a herdr tab. Shephrd drove it by typing into the terminal and reading the
screen back. On first use it blocked on Claude Code's folder-trust prompt, lost its brief, needed cursor-key hacks for
menus, and any report typed into its pane collided with whatever the user was typing. eve (Vercel's durable-agent
framework) was considered: it fixes those, but adds a second runtime on a preview framework, reaches the Claude
subscription only through an unofficial token path, and has no coding tools without rebuilding them.

## Decision

- The Workspace agent is a **Claude Agent SDK session per Workspace, run inside the Shephrd server**: the same Claude
  Code (tools, skills, plugins, CLAUDE.md), driven through typed messages, an in-process MCP server and hooks.
- **Auth** is whatever the local Claude Code uses — the user's subscription login by default; `ANTHROPIC_API_KEY` when
  set. Anthropic's terms ask products used by other people to use API keys, so a shared Shephrd must switch to that.
- **Hard limits live in a PreToolUse hook**, not `canUseTool`, because the user's own settings (bypass/auto mode) skip
  permission prompts: no file edits ever; shell commands pass only when every part is read-only, else they wait for the
  user's approval in the app.
  Later (2026-11-22, user's call) shell commands switched to YOLO: they run without an approval card, and only
  destructive ones (force push, push to main, local merge/reset, branch or worktree deletion, `gh pr merge`, `rm -rf`)
  are refused outright.
- **Sessions are herdr worktree workspaces** stamped `shephrd_parent`, folded into the parent Workspace as Projects.
  Shephrd answers the folder-trust prompt only for the exact worktree path it just created.
- **Reports** reach the agent as `priority: later` user messages, so they never interrupt the user's turn.
- **The ledger and memory** are SQLite tables in `shephrd.db` (FTS5 BM25 for recall). No embeddings yet.

## Consequences

- The app's Workspace agent chat is a transcript read like any Claude session's, with tool calls and approvals as data.
- The agent can't change main or the primary checkout; closing a Session with unsaved work always asks.
- Recall is keyword-based (stemmed). If it misses paraphrases in practice, add a local embedding model next to FTS5.

## Update 2026-11-22: ship it or drop it

The user wants the Workspace agent to drive work to done, not to park it. Every Session ends merged and live, or removed. The agent makes the small calls itself and merges green PRs on the remote through `merge_pr` (the shell still refuses `gh pr merge` and local merges). `close_session` refuses unsaved work unless `discard`. A periodic `[sweep]` lists stuck Sessions so the agent acts on them. Production deploys stay the user's call.
