# Skills: harness discovery spikes

Answers to spike **S1** of the Skills feature (parent #292, ticket #293): how each harness finds skills, so T2 can pick symlink vs copy and T5/T8 know the roots.
Checked on 2026-12-05 against **Claude Code 2.1.288** and **OpenCode 1.19.5** on a cloud box, with the repo at `feat/skills-registry`.

## How it was checked

Throwaway `HOME` (`/tmp/s1/...`), so no real skill or config was touched. Each skill is a folder with a `SKILL.md` (name + description). "Symlink" rows are a folder symlink to a directory outside the root (`/tmp/s1/store*`, standing in for the content store).

- Claude: `claude -p hi --output-format stream-json --verbose`, reading the `skills` and `slash_commands` lists of the `system/init` event. The box has **no Claude login** (`apiKeySource: none`), so no model turn ran: discovery is **Observed**, a model invoking the `Skill` tool on a symlinked skill is **Inferred** (the same loader that lists it reads it).
- OpenCode: `opencode debug skill` (lists every skill with its resolved `location`), in a git project with the throwaway `HOME`/`XDG_*`.

## Summary

| Question | Answer | Label |
|---|---|---|
| Q1 Claude follows a symlinked folder in user `~/.claude/skills`? | **Yes.** Listed in `init.skills` and as a slash command, like a real folder | Observed (discovery); invoke Inferred |
| Q4 Claude follows a symlinked folder in project `.claude/skills`? | **Yes.** Listed the same way, the target being outside the project | Observed (discovery); invoke Inferred |
| Q2 OpenCode roots | Reads user `~/.config/opencode/skills`, `~/.claude/skills`, `~/.agents/skills`; project `.opencode/skills`, `.claude/skills`, `.agents/skills`. Symlinked folders work in every one | Observed |
| Q3 Workspace agent sources | SDK driver: `settingSources: ['user','project']`, so `~/.claude/skills` and the Workspace's `.claude/skills` both load today. eve driver: no skill loading | Code read |

## Q1 and Q4: Claude Code and symlinked skill folders

Setup: `HOME/.claude/skills/demo-sym -> /tmp/s1/store/demo` (user), `proj/.claude/skills/proj-sym -> /tmp/s1/projstore/pdemo` (project), plus a real folder `real-copy` as control. Run from `proj/`.

```
init.skills: ["demo-sym","real-copy","proj-sym","deep-research", ...]
```

All three appear, `demo-sym` and `proj-sym` exactly like the real folder. Symlinks to a store outside both roots are followed (**Observed**). Not observed: a model turn invoking one (no login on the box); T2 should do one manual check on a logged-in Mac.

## Q2: OpenCode roots

One skill per root, plus a symlinked skill in each user root and in project `.agents`/`.claude`. `opencode debug skill` returned every one, `location` being the path under the root (the symlink path, not the target):

| Root | Real folder | Symlinked folder |
|---|---|---|
| user `~/.config/opencode/skills` | yes | yes |
| user `~/.claude/skills` | yes | yes |
| user `~/.agents/skills` | yes | yes |
| project `.opencode/skills` | yes | not tried |
| project `.claude/skills` | yes | yes |
| project `.agents/skills` | yes | yes |

OpenCode's own built-in skill text also says external skills auto-load from `~/.claude/skills` and `~/.agents/skills`, and that `OPENCODE_DISABLE_EXTERNAL_SKILLS=1` / `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS=1` turn those scans off (a user could have them off; not our concern but worth a note in the UI). Consequence: linking into `~/.claude/skills` or `~/.agents/skills` already reaches OpenCode, so no OpenCode-specific write is needed. The design's "OpenCode project: `.agents/skills`" is a subset of what it reads.

## Q3: the Workspace agent

- **SDK driver** (`server/src/workspace-agent/sdk-backend.ts:104`): `settingSources: ['user', 'project']`, `cwd` = the Workspace root. A skill in `~/.claude/skills` and one in `<Workspace root>/.claude/skills` are therefore both discovered today, and the project one needs no registration. `agent.ts` (`workspaceAgentToolOptions`) passes the SDK `skills` allowlist only when a skill is denied (per-Workspace `policy.skills.deny`); otherwise every discovered skill is on. Consequence for T2: a skill enabled at user level reaches the Workspace agent immediately, so the review gate (D7) matters for it too, and a denied skill must be hidden through the existing policy path. The helper-model calls (`cheap-model.ts`, `attention.ts`) use `settingSources: []`, so no skills.
- **eve driver** (`eve-agent/`): no skill code or settings sources in `eve-agent/agent/`; Vercel eve has its own tools, and nothing here reads `~/.claude/skills`. Treat skills as **not loaded** (code read, not run).
- **acpx drivers** (Codex, Devin): their own roots from the next table.

## Decision for T2

| Harness root | Materialize as | Evidence |
|---|---|---|
| Claude user `~/.claude/skills/<n>` | **symlink** into the store | Q1 Observed |
| Claude project `.claude/skills/<n>` (T6 copy "Local only") | **symlink** is followable, but a PR copy must be a **real copy** (a symlink into a local store is meaningless in git); local-only may symlink | Q4 Observed |
| `~/.agents/skills/<n>` (Codex, Devin, OpenCode) | **symlink** (OpenCode follows it; Codex and Devin not tested, see caveats) | OpenCode Observed |
| `~/.config/opencode/skills` | **skip**: OpenCode already reads `~/.claude` and `~/.agents` | Q2 Observed |
| OpenCode project roots | nothing extra; `.claude/skills` and `.agents/skills` are read | Q2 Observed |

Caveats for T2: (1) Codex and Devin symlink-following was not tested (agent-tools-spikes.md shows `~/.agents/skills` is their root, and `skills-link.ts` already links into it, so there is precedent); keep a copy fallback behind one flag in case a harness update stops following links. (2) Keep the link target the immutable `store/<hash>` directory; an update then swaps the link, never edits in place. (3) Claude discovery was observed, invocation was not.
