# M8b — A server move or address change carries the phones along (second half of plan step 8). Remote ticket: unavailable.
Wave 5 of 5. Branch: feat/machines-m8b-move-phones. Base/PR target: feat/build-machines-page-3d05 (repo makerdock/shephrd). Already on the base: M1 re-pair in place (Mac connection keeps its id; phone Re-pair / Edit address, mobile/Sources/ServerRepair.swift), M6 revoke-and-forget, M8a's two-servers-on-one-host warning, M3/M5 Machines pages, machine-move (server/src/machine-move/*, mac Views/MachineMove/*).

## Problem
After a Workspace move to another server, or when a server's address or certificate changes, every paired phone has to be unpaired and paired again by hand. Re-pair should keep the server's stable id (ServerInfo.id) and be one tap.

## What to build
- When a server's reachable address or certificate fingerprint changes (it knows its own listener URL/fingerprint; persist the last ones), mark every paired phone device "needs re-pair" in the server's device list and in `GET /api/machines` (device rows `status: 'needs-repair'`, detail "address changed: re-pair").
- On the Mac (Settings → Phone / PhoneAccessView.swift, and the Machines page device rows): "Re-pair phones": makes a fresh phone-scope pairing link for this server and shows it as a QR code (CoreImage CIQRCodeGenerator), with the server's name and the same server id so the phone's existing entry is updated in place (M1's phone re-pair path), not duplicated.
- After a machine-move job completes (machine-move receipt), the move screen offers "Re-pair phones on <target>" leading to the same QR.
- The phone: scanning or pasting a link whose server id matches an existing entry re-pairs that entry (M1 already handles it; verify and test).

## Acceptance
- Server tests: an address/fingerprint change marks phone devices needs-repair once; a new link for the same server id; machine-move test extended (server/src/machine-move/*.test.ts, e.g. two-servers.test.ts) for the post-move hint.
- Mac: QR render snapshot (`--render-*`), swift build/test on NoMac; phone: a test that a same-id link updates the entry.
- `npm run lint`; docs/API.md; STRUCTURE docs.

## Touches
- server/src/lan/{link,devices,pairing}.ts, server/src/machine-move/* — owns
- mac Views/Sheets/PhoneAccessView.swift, Views/MachineMove/*, Views/Machines/* (device row action) — additive
- mobile PairView/ServerRepair — additive (tests)

## Landmines
- The phone allowlist must not grow. Pairing links are made on the Mac/full scope only.
- Single-use pairing codes expire in 5 minutes: the QR view should say so and offer "New code".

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
- PR #276 ("Workers on Instabox/NoMac") added ExecutionInfo/SessionRunner/NomacInfo and the Session execution mark. Extend them additively; never redefine them.

Verification before the PR: `npm run lint` (typechecks everything) and the server tests for what you touched (`npm test -w server` or the targeted file). Swift: build and test on a NoMac cloud Mac per `docs/nomac.md` (this box is Linux). NoMac landmines:
- The account allows one Mac at a time and another Session's Mac may already be running. If `nomac start` refuses and names a Mac, `nomac attach <id>` and use it; only `nomac stop` a Mac YOU started. Credit is limited (~$8): use `--max-cost 1.5 --max-duration 2400`, batch your builds, and never leave a Mac you started running.
- Each worktree syncs to its own folder (~/drive/src/<folder name>), so sharing a Mac with another Session is safe.

Visual proof is REQUIRED (it overrides any "no visual QA" rule in fleet-task): capture it yourself, off-screen. Mac app: add/extend a `--render-*` snapshot flag (see existing ones like `--render-server-switcher`, `--render-instabox`, `--render-load`; grep `render-` in mac/Sources) and render it on the NoMac Mac to a PNG; never an on-screen window of the user's. iPhone: simulator on the NoMac Mac (docs/nomac.md "Screenshots for PRs"), fixtures only, never pointed at the live server. Server-only: a terminal capture of the route's response (e.g. curl output rendered to an image, or a text capture). Commit the images under `docs/screens/machines/` and embed them in the PR body with captions saying what to look at. Put their paths in your report file.

- Cloud box note: if `nomac` is not installed or not logged in where you run, do not try to install or log in. Push your branch, open the PR as a draft, and say in your report that the Swift build and screenshots are still needed. The orchestrator will run them from the Linux box.
- Builds and test runs one at a time; run one test target, then one final `npm run lint` + server test pass.

When done or blocked, call `report_to_workspace` (pr-opened with the PR URL and media, or blocked with the reason).
