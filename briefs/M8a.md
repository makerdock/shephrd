# M8a — Linux load signals and the two-servers-on-one-host warning (first half of plan step 8). Remote ticket: unavailable.
Wave 3 of 5, alongside M5 (iPhone Machines page). Branch: feat/machines-m8a-linux-load. Base/PR target: feat/build-machines-page-3d05 (repo makerdock/shephrd). Already on the base: M2 `GET /api/machines` (server/src/machines/, reads `loadGuard.snapshot()`; its server row carries `memory: 'normal'|'warn'|'critical'|null`).

## Problem
The load guard (server/src/system/sample.ts, policy.ts, load-guard.ts) reads Mac-only signals: memory pressure via `sysctl kern.memorystatus_vm_pressure_level`, thermal state from the app. On a Linux server (a VPS, deploy/vps/install.sh) only load average and disk count, so a box can run out of RAM unseen and never reads as overloaded. Separately, two Shephrd servers can run on one host (e.g. a root install and a user install) and nothing notices; a Mac can pair to the wrong one.

## What to build
- Linux memory signal in sample.ts: read /proc/meminfo (MemAvailable/MemTotal) and, when present, /proc/pressure/memory (PSI `some avg10`/`full avg10`). Map to the existing `MemoryPressure` levels (normal/warn/critical) with documented thresholds (suggest: warn when MemAvailable < 15% or PSI some avg10 > 10; critical when MemAvailable < 7% or PSI full avg10 > 5). Pure parse functions with fixtures; the reader injected so tests don't touch /proc. macOS path unchanged.
- policy.ts: Linux memory feeds the busy/overloaded decision the same way macOS pressure does. Also consider /proc/pressure/cpu if trivially available (optional).
- Two servers on one host: at pairing (server/src/lan/pairing.ts or link.ts, where the pairing link / server identity is built), include a host fingerprint (e.g. a hash of /etc/machine-id or hostname) in the server identity if it isn't there, and when a second server process on the same host is detected (e.g. another listener's state file / pid under a different data dir, or two ServerInfo ids sharing a host fingerprint — pick the simplest reliable signal and document it), the pairing output and GET /api/server carry a one-line warning ("Another Shephrd server runs on this host (data dir …): check you are pairing the one you mean."). Keep it a warning, never a refusal.
- Wire changes (if any field is added to ServerInfo / SystemLoad) go in packages/shared with the Swift mirrors (mac, and mobile if it decodes it) in the same commit; docs/API.md updated.

## Acceptance
- Load-guard tests with Linux fixtures (meminfo + PSI samples → normal/warn/critical → busy/overloaded); existing load-guard.test.ts stays green.
- A test for the two-servers detection (fake fs/state) and that the warning reaches the pairing output.
- `npm run lint`, server tests for system/ and lan/. If you touch Swift mirrors: `swift build` on NoMac.
- Visual proof: a terminal capture of GET /api/system/load on a Linux test server (port ≠ 4848) showing the memory field, and the pairing output with the warning. Commit under docs/screens/machines/, embed in the PR body.

## Touches
- server/src/system/sample.ts, policy.ts, load-guard.test.ts — owns
- server/src/lan/pairing.ts / link.ts, server/src/server-info.ts — additive (the warning)
- packages/shared/src/system.ts, server.ts — additive optional fields only
- docs/API.md, docs/overview/STRUCTURE_SERVER.md — additive

## Landmines
- The sampler runs every 15 s: no heavy commands, no shelling out where a file read works.
- Never touch server/src/http/guard.ts.

# Machines fleet — common brief

Repo: makerdock/shephrd. Root branch: `feat/build-machines-page-3d05` — open your PR against it (`--base feat/build-machines-page-3d05`), never main. Do not merge it.
The approved plan ("Machines: audit, journeys, proposal and plan") is summarised in your ticket below. User decisions: D1 Workspace agent picks runner + one-line reason, plus per-Workspace default; D2 Machines sidebar entry on Mac, a row under ⋯ on the iPhone; D3 the phone can look and re-pair only; D4 no saved SSH machines, reserve an `ssh` kind; D5 show spend for the whole Instabox account and for Shephrd's boxes, cap stays on the account total.

Rules (from CLAUDE.md, non-negotiable):
- Read CLAUDE.md, CONTEXT.md and the `docs/overview/STRUCTURE_*.md` for every package you edit; update those docs when you add files or change a pattern.
- Server runs raw .ts on Node 24 type stripping: erasable syntax only, imports with `.ts`.
- Wire types live in `packages/shared` only; the Swift Codable mirrors in `mac/` (and `mobile/` if it decodes them) change in the same commit. Document routes in `docs/API.md`.
- Never loosen `server/src/http/guard.ts`. The phone allowlist (`LAN_ALLOWLIST`, server/src/lan/app.ts) may only gain read and re-pair routes.
- Port 4848 is the live API; never point anything you run at it, and never use 3000.
- Another fleet ("Build the Supervisor") is editing packages/shared, docs/API.md and the Mac sidebar concurrently. Keep edits there small and additive; rebase on `origin/feat/build-machines-page-3d05` before opening the PR.
- A separate PR ("Workers on Instabox/NoMac", branch feat/workers-on-instabox-nomac-dc63, not yet pushed) will add ExecutionInfo/SessionRunner wire types and a per-Session execution indicator. Do NOT create those types or the indicator yourself.

Verification before the PR: `npm run lint` (typechecks everything) and the server tests for what you touched (`npm test -w server` or the targeted file). Swift: build and test on a NoMac cloud Mac per `docs/nomac.md` (this box is Linux). NoMac landmines:
- The account allows one Mac at a time and another Session's Mac may already be running. If `nomac start` refuses and names a Mac, `nomac attach <id>` and use it; only `nomac stop` a Mac YOU started. Credit is limited (~$8): use `--max-cost 1.5 --max-duration 2400`, batch your builds, and never leave a Mac you started running.
- Each worktree syncs to its own folder (~/drive/src/<folder name>), so sharing a Mac with another Session is safe.

Visual proof is REQUIRED (it overrides any "no visual QA" rule in fleet-task): capture it yourself, off-screen. Mac app: add/extend a `--render-*` snapshot flag (see existing ones like `--render-server-switcher`, `--render-instabox`, `--render-load`; grep `render-` in mac/Sources) and render it on the NoMac Mac to a PNG; never an on-screen window of the user's. iPhone: simulator on the NoMac Mac (docs/nomac.md "Screenshots for PRs"), fixtures only, never pointed at the live server. Server-only: a terminal capture of the route's response (e.g. curl output rendered to an image, or a text capture). Commit the images under `docs/screens/machines/` and embed them in the PR body with captions saying what to look at. Put their paths in your report file.

- Cloud box note: if `nomac` is not installed or not logged in where you run, do not try to install or log in. Push your branch, open the PR as a draft, and say in your report that the Swift build and screenshots are still needed. The orchestrator will run them from the Linux box.
- Builds and test runs one at a time; run one test target, then one final `npm run lint` + server test pass.

When done or blocked, call `report_to_workspace` (pr-opened with the PR URL and media, or blocked with the reason).
