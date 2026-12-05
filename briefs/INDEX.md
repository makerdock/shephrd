# Skills feature: ticket index

Root branch: `feat/skills-registry` (cut from origin/main). Every ticket branch is cut from it and its PR targets it; when all waves have landed, one PR `feat/skills-registry` → `main` is raised for review. Approved plan: Shephrd artifact `art-ee9ff003230b`. Each brief is self-contained: `briefs/<id>.md`.

| Id | Wave | Title | Depends on | Swift | Branch |
|---|---|---|---|---|---|
| [S1](S1.md) | 0 | Spike: how each harness discovers skills | - | no | `feat/skills-s1-spike` |
| [T1](T1.md) | 0 | Contract: wire types, Swift mirrors, API.md stub | - | yes | `feat/skills-t1-contract` |
| [T2](T2.md) | 1 | Registry, content store, fetcher, materialization, lifecycle routes | T1, S1 | no | `feat/skills-t2-registry` |
| [T3](T3.md) | 1 | Project skill scanner and per-Workspace skills routes | T1 | no | `feat/skills-t3-project-scan` |
| [T4](T4.md) | 1 | skills.sh adapter: search, detail and audits, update checker | T1 | no | `feat/skills-t4-catalog` |
| [T5](T5.md) | 2 | Cloud sync: registry skills reach every box at Session start | T2 | no | `feat/skills-t5-cloud-sync` |
| [T6](T6.md) | 2 | Copy a skill into another Workspace (PR or local) and project → user import | T2, T3 | no | `feat/skills-t6-copy` |
| [T7a](T7a.md) | 2 | Mac: Settings → Skills (Installed, Browse, Review sheet, updates) | T1, T2, T4 | yes | `feat/skills-t7a-mac-settings` |
| [T7b](T7b.md) | 3 | Mac: per-Workspace Skills section and Copy sheet | T3, T6, T7a | yes | `feat/skills-t7b-mac-workspace` |
| [T8](T8.md) | 3 | iPhone: read-only Skills view | T1, T3 | yes | `feat/skills-t8-iphone` |

## Waves

- **Wave 0**: S1, T1 (T1 contract; S1 spike, docs only, parallel)
- **Wave 1**: T2, T3, T4 (T2, T3, T4 in parallel; they share `skills/routes.ts`, `http/routes.ts` and docs/API.md, so merge in order T2, T3, T4)
- **Wave 2**: T5, T6, T7a (T5 touches only cloud/prework.ts; T6 only skills/copy*; T7a is Swift Settings; all parallel)
- **Wave 3**: T7b, T8 (T7b and T8 in parallel; T7b merges after T7a)

## Collision map

- `server/src/skills/routes.ts` (aggregator, created by T2): one line each from T3, T4, T6.
- `server/src/http/routes.ts`: T2 only.
- `server/src/lan/app.ts`: T3 only (two GET entries).
- `server/src/cloud/prework.ts`: T5 only.
- `docs/API.md`: each ticket owns the rows for its own routes under "## Skills"; T1 creates the section.
- Settings navigation in the Mac app: T7a, then T7b (rebase).
- Hash function `skills/hash.ts`: owned by T2; T3 may stub it until T2 merges (same exported name).

## Rules for all briefs

No edits to `server/src/http/guard.ts`. Wire types in `packages/shared` with Swift mirrors in the same commit. LAN/phone routes read-only, except `full`-scope disable/remove (D3). Cloud boxes have no Swift toolchain: Swift tickets (T1, T7a, T7b, T8) open as draft and list the NoMac builds needed.

## Tracking

The GitHub token in the planning box could not create issues (HTTP 403, "Resource not accessible by personal access token"), so this index stands in for the parent issue. `create-issues.sh` creates the parent and one issue per brief once a token with issues:write is available.
