# T7a: Mac: Settings → Skills (Installed, Browse, Review sheet, updates)

**Parent:** Skills feature (see `briefs/INDEX.md`). **Wave:** 2. **Depends on:** T1, T2, T4. **Touches Swift:** yes (draft PR, NoMac builds needed).
**Branch:** `feat/skills-t7a-mac-settings` **Base:** `feat/skills-registry`

## Goal

The Mac UI for managing user-level skills, next to Settings → Agent tools (which keeps MCPs and per-Workspace hiding).

## Files owned

- `mac/Sources/Shephrd/Store/SkillsStore.swift` (new: `APIClient` methods for the Skills routes, `AppStore` state, SSE `skills` handling), `Views/Sheets/SkillsSettingsView.swift`, `Views/Sheets/SkillReviewSheet.swift`, `Views/Sheets/SkillBrowseView.swift`, a `--render-skills` snapshot like the other `--render-…` ones + a demo fixture
- the one Settings navigation entry (read `AgentToolsSettingsView`'s registration; keep the edit to a few lines, T7b also touches Settings, merge after you)
- STRUCTURE_MAC rows

## Acceptance criteria

1. Tabs: Installed, Browse skills.sh, Harness folders (where each harness reads; from `SkillsOverview.harnessRoots`). Rows show name, source repo @ short SHA, state (Enabled / Needs review / Disabled), "☁︎ boxes" toggle, update badge, and a ⋯ menu: Copy to Workspace… (opens T7b's sheet; hidden until T7b lands), Disable, Remove, View on GitHub.
2. Browse: search box (debounced 300 ms), install counts, audits chips (Gen / Socket / Snyk) with a "third-party signals, not a guarantee" caption; an "Import from owner/repo" paste field; Import → Review sheet.
3. Review sheet: full commit SHA (copyable), stars/first seen/installs, audits, file tree with sizes, flagged files called out, SKILL.md shown as plain text (never rendered markdown/HTML), cloud toggle, **Enable for all harnesses** disabled until the review has loaded; sends `reviewedHash`; on 409 shows "the skill changed, review again". Update review shows the diff list and keeps "current version stays enabled until you approve".
4. All writes send `X-Shephrd: 1`; read-only client mode (`APIClient.readOnly`) hides every write control (follow the pattern in AgentToolsSettingsView). No skill file contents are logged.
5. Snapshot images for Installed, Browse, Review (flagged file), Update review attached to the PR.
6. `swift build` and `swift test` pass on NoMac.

## Tests to run

NoMac: `cd mac && swift build && swift test`; add Swift tests for the store (decoding fixtures, 409 handling, read-only mode). `npm run lint` unaffected.

## Delivery

1. Branch `feat/skills-t7a-mac-settings` from base **`feat/skills-registry`** (`git fetch origin && git switch -c feat/skills-t7a-mac-settings origin/feat/skills-registry`). Wait to start until every dependency's PR is merged into `feat/skills-registry` (dependencies: T1, T2, T4); if one is not, say so to your Project agent instead of guessing its API.
2. Open the PR into `feat/skills-registry` (not main). Title `feat: <what>` with the ticket id in the body. PR body ends with the repo's attribution line.
3. Run `npm run lint` (typechecks everything) and the tests listed above before you push.
4. **No Swift toolchain on cloud boxes: open the PR as a draft** and list the NoMac builds needed in the PR body and in your report (`nomac start`, `nomac sync .`, `cd mac && swift build && swift test`, then `nomac stop`; every box already has NoMac). If you can run them yourself, do, paste the result, and mark the PR ready. If NoMac is unavailable, leave it draft and say exactly which builds are outstanding.
5. Report to your Project agent with `report_to_workspace`: PR link, what you verified, anything you could not.

## Rules for every ticket (hard)

- **Never touch `server/src/http/guard.ts`** (nor loosen it; `lan.test.ts` pins its SHA-256). This server drives agents that run with bypassed permissions.
- Wire types live in `packages/shared` only; the Swift `Codable` mirrors in `mac/` change **in the same commit** (T1 owns the initial contract; later tickets that need a new field change both files in one commit and say so in the PR).
- LAN/phone routes stay read-only. The only phone routes are the two GETs T3 adds. Over remote, only disable and remove are allowed for `full`-scope devices (D3). Skills routes are never mounted under `/api/mcp`: an agent can never import or enable a skill.
- Server runs raw `.ts` on Node 24 type stripping: erasable syntax only, imports end in `.ts`. herdr access only through `server/src/herdr/client.ts`. API port 4848, never 3000.
- Treat all skill content and skills.sh responses as untrusted: validate shapes, cap sizes, never execute, never log file contents, never put a secret or token in a skill, script or log.
- Before you edit a package, read its `docs/overview/STRUCTURE_*.md`; update it when you add files. Terms follow `CONTEXT.md`.
- Don't expand scope: files outside "Files owned" need a reason in the PR. Parallel tickets share `docs/API.md`, `http/routes.ts` and `skills/routes.ts`: keep your edits to your own section/line and rebase on `feat/skills-registry` before you open the PR.

## Design essentials (shared by every ticket)

Full plan: Shephrd artifact `art-ee9ff003230b` ("Skills in Shephrd"), approved with every recommended decision. What you need:

**Goal.** Browse/search skills.sh, import a skill at **user level** or **copy it into another Workspace**, update/disable/remove, show each Workspace's **project skills** read-only, and sync installed skills into every harness and every cloud box. Third-party skills are code that runs with bypassed permissions.

**Decisions (approved).** D1 a copy into another Workspace lands as a branch + PR on the target repo (explicit click), with "Local only" (untracked, `.git/info/exclude`) as the opt-in. D2 local materialization = symlinks into the content-addressed store (copy fallback if spike S1 says Claude does not follow symlinks). D3 import/enable/update/copy only from the Mac on localhost; remote `full`-scope devices may only **disable and remove**; the phone gets read-only GETs. D4 skills.sh search via its undocumented `/api/search` behind an adapter, with a paste-an-owner/repo fallback. D5 daily update *check* that never applies anything (setting to turn off). D6 imported skills default to `cloud:true` after review; `DENIED_SKILLS` always wins. D7 review is mandatory for every skill, no bypass for "Official"/audited ones. D8 project skills = the Workspace's primary checkout (worktrees only on demand).

**skills.sh facts.** A skill is `owner/repo/skillId` (a git repo + a folder with `SKILL.md`). No versioning beyond the git commit; `skills-lock.json` v2 records `source, commit, skillPath, computedHash` (SHA-256 over sorted files, excluding `.git`, `__pycache__`, `metadata.json`; CRLF→LF). Search: `GET https://skills.sh/api/search?q=&limit=` → `{skills:[{id,source,skillId,name,installs}],count}`. Skill pages show stars, first seen and three audits (Gen Agent Trust Hub, Socket, Snyk). We do not shell out to `npx skills`.

**Harness folders.** Claude: user `~/.claude/skills`, project `.claude/skills`. Codex: user `~/.codex/skills` + `~/.agents/skills`, project `.agents/skills`. Devin: user `~/.config/devin/skills`, `~/.config/cognition/skills`, `~/.agents/skills`; project `.devin/skills`, `.cognition/skills`, `.agents/skills`. OpenCode: user `~/.config/opencode/skills`, project `.agents/skills` (spike S1 verifies more).

**Existing code to reuse.** `server/src/capabilities/` (inventory, `skills-link.ts` ownership manifest pattern, `policy.ts` per-Workspace skill hiding, `routes.ts` router pattern + router-walk test), `server/src/cloud/prework.ts` (`CLOUD_SKILLS`, `DENIED_SKILLS`, `skillsInstallScript`, `REPO_RE`/`SHA_RE`/`SKILL_PATH_RE`), `server/src/worktrees/`, `server/src/lan/app.ts` (allowlist).

**Storage.** Content store `<dataDir>/skills/store/<computedHash>/` (immutable); registry `<dataDir>/skills/skills.json` (0600, atomic write); audit log `<dataDir>/skills-audit.jsonl` (0600). `InstalledSkill{id, name, description, scope:'user', state, source:{kind, repo?, skillId?, path, ref (40-hex SHA), treeSha?, requestedRef?}, hash, reviewedHash?, reviewedAt?, reviewedBy?, cloud, flags, audits?, update?:{ref,hash,foundAt}, collision?}`.

**Routes.** GET `/api/skills`; GET `/api/skills/catalog?q&limit`; GET `/api/skills/catalog/:owner/:repo/:skillId`; POST `/api/skills/import`; GET `/api/skills/:id/review`; POST `/api/skills/:id/enable`, `/disable`, `/update`, `/update/check`; DELETE `/api/skills/:id`; GET `/api/workspaces/:id/skills`; POST `/api/workspaces/:id/skills/rescan`; POST `/api/skills/copy`; SSE `skills`. Per-Workspace hiding stays `PUT /api/workspaces/:id/capabilities` (`policy.skills.deny`).
