# /tmp cleanup: stop the test suite filling the server's memory

Status: done (fixes 1 and 2), except one check on a real NoMac run (see "Done when"). Written 2026-12-14 from the live server
(`ubuntu-8gb-hel1-1`), done the same day. "Problem" and "Cause" describe the server before the fix. Existing files were not touched.

## What landed

- **`server/src/test-setup.ts`**: each test file's process gets one temp folder (`sht-*`) for `TMPDIR` and `HOME`, deleted on exit.
- **`server/scripts/with-data-dir.ts`** (new): `npm test` and `npm run parity:report` run through it. It makes `SHEPHRD_DATA_DIR`,
  passes signals and the exit code on, and deletes the folder once the run has ended.
- **`server/scripts/migration-fixture.ts`**: its folders are deleted when the last `pair()` has stopped (`two-servers.test.ts` has two at
  once), or on exit.
- **`cloud/worker-boxes.test.ts`** wrote to a literal `/tmp` and left `wb-*` there; it uses `os.tmpdir()` now.
- **`mac/scripts/nomac-run.sh`**: on Linux it stages in `~/.shephrd/nomac-ws`, and deletes staging folders whose worktree or branch is gone
  (only ones it recorded, not in use, 2 hours after their last run). A box whose home is on another disk than its worktree keeps
  `$TMPDIR/nomac-ws` if that is on the worktree's disk. The copy fallback replaces files instead of writing into them, since a
  staged file can now be a hard link to a worktree file.
- **`nomac-disk.sh`, `nomac-lease.sh`**: the Mac names a project folder after the local folder that first claimed the name and adds
  `-<12 hex>` for any other path. A branch staged from `/tmp` before gets such a name after the move, so both scripts now treat it as the same
  Session's. Its first build may be cold once.

## Measured (2026-12-14, `TMPDIR` in a private folder on disk)

- **Full server suite**, once: nothing left in `TMPDIR` but npm's own `node-compile-cache`, and the same `/tmp` listing before and after.
  6 tests failed, and the same 6 fail without this change: one in `move.test.ts` and three in `reopen-cloud.test.ts` on their own, two in
  `nomac-card.test.ts` when run with the rest of `workspace-agent/`.
- **`migration-e2e.ts`**: 41 checks passed, 0 folders left.
- **Staging this repo** with the script's `cp` (2,629 files, 205 MB): every file a hard link, 1.5 MB of disk used.
- **Killed runs**: a test process that is killed still leaves its folder.

## Problem

`/tmp` on the server is a tmpfs (3.8 GB, held in RAM and swap). On Dec 14 it was 90 % full, with 426 MB free. Swap use was 3.1 GB, and processes accounted for only about 175 MB of that, so `/tmp` is the likely source of the rest.

If it fills up, anything writing to `/tmp` fails with "No space left on device". `herdr-client.log` already has one such error (Dec 5, 12:28 EST, in the same hour as many of the test leftovers; not traced to `/tmp` for certain).

| What | Size | Made by |
|---|---|---|
| `/tmp/claude-0/s/*` | 1.6 GB, 113 sessions | Claude Code session scratchpads; one session holds 621 MB |
| `/tmp/shephrd-*` | about 0.9 GB, 3,585 entries | `npm test` in `server/`, all last written Dec 5 |
| `/tmp/nomac-ws/*` | 591 MB, 3 folders | `mac/scripts/nomac-run.sh`, about 200 MB per branch |
| `/tmp/wk-url-test`, `/tmp/waykit-probe-*` | 178 MB | One-off probes from Dec 8 |

The tests also leave folders under other names (`tmp.*`, `ack-*`, `wsagent-*`, `harness-test-*`, `migration-queue-*`), so don't match on `shephrd-` alone.

## Cause

- **Tests:** many test files call `fs.mkdtempSync(os.tmpdir() + …)` and never remove the folder. `server/src/test-setup.ts` makes a fake `HOME` for every test file and never removes it, and the `test` script in `server/package.json` does the same with `SHEPHRD_DATA_DIR=$(mktemp -d)`. The largest leftovers are the `shephrd-mm-*` folders from `server/scripts/migration-fixture.ts`.
- **NoMac staging:** `nomac-run.sh` stages the worktree with hard links, which cost almost nothing, but falls back to full copies when the target is on another filesystem. `/tmp` is a tmpfs, so here it always copies. Nothing removes a branch's folder afterwards.

## Fix 1: tests clean up after themselves (the plan)

Do it once in `server/src/test-setup.ts`, which is preloaded into every test file, instead of editing each test. Before the fake `HOME` is created:

```ts
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-test-'));
process.env.TMPDIR = base;
process.on('exit', () => fs.rmSync(base, { recursive: true, force: true }));
```

`os.tmpdir()` reads `TMPDIR` on each call, so every later `mkdtempSync` lands inside `base`.

Tried on Dec 14 with the same code as a separate preload, on `ideas/naming`, `transcripts/notice` and `cloud/prework` (42 tests, all passing both ways): 14 leftovers without it, 0 with it.

Also:
- Remove the `mktemp -d` data folder in the `test` script when the run ends, keeping the test exit code.
- `migration-fixture.ts` is also used by `scripts/migration-e2e.ts`, which doesn't load `test-setup.ts`. Remove its folders in `pair()`'s `stop`, after the child processes are dead.

Watch for:
- Unix socket paths are limited to about 104 characters on macOS, and this adds a path level. Keep the prefix short.
- `cloud/pull.ts` and some tests treat `/tmp` and `$TMPDIR` differently. Check `pull.test.ts`, `media.test.ts` and `shephrd-journal.test.ts`.
- A run killed with SIGKILL still leaves its folder. That's fine: the 10-day cleanup below gets it.

## Fix 2: NoMac staging on disk (the plan)

In `mac/scripts/nomac-run.sh`, `NOMAC_WS_ROOT` already overrides the location. Change the default on Linux to a folder on the same disk as the worktrees, such as `~/.shephrd/nomac-ws`, so the hard links work. The disk has 81 GB free.

- Remove staging folders whose branch or worktree is gone.
- Update `docs/nomac.md`, which documents the `$TMPDIR/nomac-ws` path, and check `server/src/cloud/nomac-run.test.ts`.
- NoMac ties a running Mac to the folder it was started from, so don't move or delete a folder while a run is using it.

## Existing files

systemd already deletes `/tmp` files unused for 10 days (`/usr/lib/tmpfiles.d/tmp.conf`), daily at about 21:50 EST. The Dec 5 leftovers should therefore mostly go in the **Dec 15** run. Check `df -h /tmp` after that before deleting anything by hand.

If space is needed sooner, get the user's OK first, then:
1. Make sure no tests are running and nothing has the folders open: `lsof -n | grep /tmp/shephrd-`. On Dec 14 nothing did.
2. Delete only top-level `/tmp/shephrd-*` folders older than a day.
3. Leave `/tmp/claude-0` alone unless the user names a session: scratchpads can hold work that exists nowhere else.

## Done when

- [x] `ls /tmp | wc -l` is the same before and after `npm test` in `server/`. The suite itself has the 6 failures named above.
- [x] `scripts/migration-e2e.ts` leaves no `shephrd-mm-*` folders.
- [ ] A NoMac run on the server adds nothing to `/tmp/nomac-ws`, and its staged files are hard links (`stat -c %h` shows 2 or more). Shown
  only with the fake NoMac account in `nomac-run.test.ts`; not yet on a real run.
- [x] `npm run lint` passes.
- [x] `docs/nomac.md`, `docs/overview/STRUCTURE_SERVER.md` and `STRUCTURE_MAC.md` are updated.
