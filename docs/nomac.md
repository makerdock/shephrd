# Building the Swift apps from Linux (NoMac)

`swift build`, `swift test` and `xcodebuild` need macOS. On a Linux box, use a NoMac cloud Mac (`nomac`, in
`~/.local/bin`). It comes with Xcode and iOS Simulators, is billed per minute while it runs (about $0.90/hour), and
everything on it is deleted when it stops except `~/drive`.

To run the iPhone app and look at or drive it (screenshots, taps, typing), use the Linux iOS simulator first
(`docs/linuxsim.md`): it is cheaper. NoMac is for everything that compiles, and for the Mac app.

## Auth

The CLI is logged in with an API key (Shephrd Settings, or `nomac login nmk_…`). The key is kept in
`~/.nomac/credentials.json`, and `NOMAC_API_KEY` in the environment overrides it. Check it with `nomac whoami`, which
also shows the credit left. Never print the key or commit it.

## The rule: call `mac/scripts/nomac-run.sh`, nothing else

Several Sessions share one NoMac account, so one Mac, and prompt discipline did not hold ("one Mac at a time" was ignored: a
Session stopped a Mac under another, builds saw another branch's files, Sessions started their own Macs, one extended
other Sessions' Macs). Now `mac/scripts/nomac-run.sh` does all of it. **Never run `nomac start`, `attach`, `stop`, `extend` or
`sync` yourself.**

```bash
mac/scripts/nomac-run.sh "cd mac && swift test --filter SideChatMountTests"          # a run
mac/scripts/nomac-run.sh --done "cd mac && SNAPSHOT_DIR=\$NOMAC_OUT swift test --filter SnapshotTests"   # your last run
ls nomac-out                                                                          # what the command wrote to $NOMAC_OUT (absolute: cd is safe)
```

What one call does:

1. **One shared Mac.** `nomac status --json` for this Session's folder: a Mac that is running is used (one started from
   another folder is `nomac attach`ed); one that is still starting is waited for; only when there is none is one started
   (`--max-duration 3600 --max-cost 1.5 --idle-timeout 600`, in line up to 10 minutes). Never `--parallel`. Up to 20 minutes of
   waiting, then exit 75.
2. **A lease.** The Session (key: its branch, or `$NOMAC_SESSION`) takes a lease in the lease book on the Mac
   (`mac/scripts/nomac-lease.sh`, `~/.shephrd-nomac`, under a `mkdir` lock, so two boxes never race; it dies with the Mac). A
   running command renews it every minute. A lease nobody renewed for 15 minutes (a crashed Session) is dead.
3. **Its own folder.** The worktree's files (tracked and untracked, not ignored) are staged under
   `~/.shephrd/nomac-ws/<repo>-<key>` (on macOS `$TMPDIR/nomac-ws`; `$NOMAC_WS_ROOT` overrides both; see "The staging folders" below)
   and synced from there (`nomac sync . --overwrite --delete`), so on the Mac the folder is `~/drive/src/<repo>-<key>` and no
   Session's build sees another's files (`nomac-prune.sh` still removes anything under `mac/` and `mobile/` the worktree
   does not have). `<repo>` is the origin repo's name (`mac/scripts/nomac-repo-name.sh`), the same from every worktree, not the
   worktree's own folder name. A Session's first build there is cold; later runs reuse its `.build`.
   **The drive is kept healthy before every sync** by `mac/scripts/nomac-disk.sh`: of EVERY staged folder in `~/drive/src`
   (one holding `.nomac-manifest`, or `mac/Package.swift` for folders staged before the manifest existed; whatever its prefix, so
   the folders older Sessions staged under their worktree's name count too; a folder made by hand is never touched), those of
   branches that are gone from origin or merged (after an hour idle), or untouched for 24 h (the later of the folder's and its
   manifest's mtime), are deleted, oldest first, unless they may hold a live lease (a folder is leased when its name is a live
   key or ends in `-<key>`; doubt means leased). A delete renames the folder to `.nomac-trash-*` under the lease book's lock
   after checking the lease again, then removes it, and logs `nomac-disk: removed <folder> (<GB>, idle N h)`. Then, if the
   drive has under 4 GB or 10% free, the `.build` / DerivedData of the other workspaces go, least recently used first, until it
   has more. This Session's folder and any live lease are never touched. It logs one `nomac-disk: freed …` line, and if the
   drive is still too full it exits 75 (`nomac-disk: only N GB free …`) instead of letting the build die. Tunable with
   `NOMAC_MIN_FREE_GB`, `NOMAC_MIN_FREE_PCT`, `NOMAC_STALE_HOURS`: set them in the shell that runs `nomac-run.sh` and it
   forwards them to the check on the Mac (whole numbers; anything else exits 64). Unset keeps the defaults (4 GB, 10 %, 24 h).
   For example, to run on a Mac with 3 GB free: `NOMAC_MIN_FREE_GB=2 NOMAC_MIN_FREE_PCT=2 mac/scripts/nomac-run.sh "cd mac && swift test"`.
   Lower them only for a run you know fits; a build that runs out of disk fails midway.
   NoMac calls the folder on the Mac `<repo>-<key>-<12 hex>` when another local folder claimed the plain name first (the same
   branch staged from another path before). The lease and the drive check treat it as the same Session's.
4. **Runs the command, then pulls** `nomac-out/` (even when the command failed), then, with `--done`, **releases the lease**.
   The release that finds no other live lease runs `nomac stop`; any other release leaves the Mac up. While it is being stopped,
   other Sessions wait for it to be gone and start a fresh one, rather than lose a run.
5. **Idle.** A Session that never says `--done` holds its lease at most 15 minutes, and NoMac stops the Mac itself 10 minutes
   after its last command (`--idle-timeout 600`; `--max-duration 3600` is the hard backstop).

The Machines page names the Sessions holding a lease on each Mac ("leased by …"; the helper reports each take and release to Shephrd).

### The staging folders

On Linux they are on the worktree's own disk, so every staged file is a hard link and costs nothing. In `/tmp` (RAM on the
server) each branch was a full copy of about 200 MB. A cloud box whose home is on another disk than its worktree keeps using
`$TMPDIR/nomac-ws` (`/data/tmp`) when that is on the worktree's disk. If nothing can be linked, the files are copied as before.

Each run first deletes the staging folders nobody can come back to: the worktree it was made from is gone, or its branch was
deleted there. Only folders the script recorded itself (`.<repo>-<key>.from`, beside the folder: worktree and branch) are
considered, never one a live run holds (`flock`), and only 2 hours after its last run: by then its lease is dead and a Mac started
from it has reached its hour. Without `flock` (macOS) nothing is recorded or deleted.

NoMac ties a Mac to the folder it was started from. A Mac still running from an older `/tmp/nomac-ws` folder is attached like one
started by another Session, and that folder is left alone. The first build of such a branch may be cold once, since its folder on
the Mac can get the suffixed name.

Rules for spending ($0.90/hour):

1. **Linux-checkable work never touches NoMac.** Server, shared TypeScript, docs and workflows are checked with
   `npm run lint` and `npm test` on Linux. Only Swift, Xcode and the simulator need a Mac.
2. **Batch.** Write all the Swift first. Use **one run per Session, near the end** (with `--done`), not one per commit or per
   PR. A Worker that is one slice of a bigger change leaves the run to the Session unless its own PR must be proven alone.
3. **Run only what proves the change.** `swift test` builds first, so skip the separate `swift build`. Pass
   `--filter <Suite>` (or `Suite/testName`) for the tests the change touches, and run the full suite only when the change
   is broad. Build the iPhone app only when `mobile/` or the Mac files it compiles in changed.
4. **Get your files back before the Mac stops.** Everything on the Mac except `~/drive` is deleted when it stops. Write what you want
   back (snapshots, logs, `.xcresult`) into `nomac-out/` (`$NOMAC_OUT` on the Mac; `--out DIR` picks another, relative to the
   project folder; one that holds tracked files is refused, exit 64). `$NOMAC_OUT` is an **absolute** path (`<project folder on the
   Mac>/nomac-out`), so `cd mac && … > "$NOMAC_OUT/x.txt"` lands in the right place: use `"$NOMAC_OUT"` as it is and never
   `$PWD/$NOMAC_OUT` (that doubles the path; the helper still copies what lands in `./` or `mac/` under it into the out dir and
   warns, but do not rely on it). **The helper wipes the out dir on the Mac at the start of every call, and replaces `./nomac-out`
   here after every successful pull** (a failed pull leaves the local one as it was), so copy out what you want to keep from an
   earlier run before the next one. It pulls after the command, even when the command failed, before any release. Never stop a Mac and start another just to fetch files. The exit code is the command's; a
   failed pull only warns.

Shephrd also guards the account: a daily cap (default $2, the Machines page), one "Needs you" card when the credit is
under $3 or the day's spend reaches 80% of the cap, and no NoMac key for new boxes once the credit is under $1 or the cap
is reached. On a PR, GitHub's macOS runner (`.github/workflows/swift.yml`, below; proposed in `docs/ci/swift.yml.proposed`) is the cheaper check.

The iPhone app, only when `mobile/` changed (the same helper):

```bash
mac/scripts/nomac-run.sh "cd mobile && (command -v xcodegen || brew install xcodegen) >/dev/null &&
  xcodegen generate && xcodebuild -scheme ShephrdMobile -sdk iphonesimulator \
  -destination 'generic/platform=iOS Simulator' -derivedDataPath build/dd build | tail -5"
```

`nomac exec` (inside the helper) prints `still running` past `--wait` (600 s), and `nomac job <id> --wait 600`
picks the job up again. A first build takes a few minutes. `nomac run -- bash -lc '…'` (one command on a Mac of its own, stopped
afterwards) is for a CI system, not for Sessions: it starts a second Mac.

The helper needs no Mac to test: `server/src/cloud/nomac-run.test.ts` runs two Sessions against a fake NoMac account
(overlap, last release stops, crashed holder, starting Mac, separate folders, hard-linked staging and its clean-up) and `nomac-clean.test.ts` the prune script. The drive rules (threshold, LRU, lease and current-folder protection) are tested against a fake drive tree and `df` in the same file.

## GitHub's macOS runner

`.github/workflows/swift.yml` (until it is moved in from `docs/ci/swift.yml.proposed`: the Session token had no `workflow` scope) runs `swift test` in `mac/` on `macos-15` (with `.build` and SwiftPM's cache restored), and
an iOS Simulator build when a PR touches `mobile/` or the Mac files it compiles in. It uses `pull_request`, never
`pull_request_target`. While the repo is private macOS minutes are paid, so it runs only from the Actions tab ("Run
workflow") or when a PR gets the `swift-ci` label. Once the repo is public it is free: the file says what to change to
run it on every PR, and then it replaces most NoMac runs.

## Screenshots for PRs

```bash
# after the simulator build above (the product is Shephrd.app, bundle id app.shephrd.mobile); the shot lands in ./nomac-out
mac/scripts/nomac-run.sh --done 'D=$(xcrun simctl list devices available | grep -m1 iPhone | sed -E "s/.*\(([0-9A-F-]{36})\).*/\1/");
  xcrun simctl boot $D; open -a Simulator; xcrun simctl bootstatus $D -b >/dev/null;
  xcrun simctl install $D mobile/build/dd/Build/Products/Debug-iphonesimulator/Shephrd.app;
  xcrun simctl launch $D app.shephrd.mobile; sleep 6; xcrun simctl io $D screenshot $NOMAC_OUT/shot.png'
```

`xcrun simctl io $D recordVideo` captures a video the same way (write it under `$NOMAC_OUT`).

## Workers and boxes

Workers start on Instabox boxes by default (docs/API.md, "Where Sessions and Workers run"), and **every box, Session or
Worker, is given NoMac automatically** when this machine is signed in: Shephrd saves the key as an Instabox Secret
(`NOMAC_API_KEY`, only for `nomac.app`) and attaches it by name, so `nomac` works in the box with no login (the variable
holds a placeholder: never print or write it). Do not ask the user for the key. The Session tab shows "NoMac" while a
cloud Mac is running.

Instabox only lets a **signed-in** account save Secrets. If this machine's Instabox is connected with an API key, saving
fails (the server log says `NoMac's key couldn't be saved as the Instabox Secret …`), boxes get no NoMac, Swift Workers
stay local, and the tab's hover says so. Fix it once: run `instabox login` on the server machine, or add the Secret
`NOMAC_API_KEY` for host `nomac.app` in the Instabox dashboard. Shephrd finds it and attaches it from then on.

## A box made over the daily cap gets its key later

A box created while NoMac spend is at the daily cap (or credit is low) has no key; prework writes the reason to
`~/.shephrd/nomac-status`. That used to be permanent. Now `mac/scripts/nomac-check.sh` (so `nomac-run.sh` too) asks
Shephrd for the key through `mac/scripts/nomac-grant.sh` whenever the box has none. A box never connects to the Mac, so
the ask is the `nomac_key` cloud call (outbox, allowlisted in `cloud/calls.ts`; `guard.ts` is unchanged). Shephrd re-checks, now:

1. this server has a NoMac key, and credit and the daily cap allow it (the same `nomacWithinCap` a new box gets);
2. the Session's own words are Swift/Xcode work: `appleWork` runs again on the title and request text recorded at spawn
   (`<dataDir>/cloud/box-tasks.json`, newest 200). The stored `needsMac` flag is not used (a box with no key was started
   with it false). A pure-server Session, and a box from before this existed, is refused. The classifier's reason is logged
   with every answer.

On a grant the key is written to the box's `~/.config/shephrd/env` (0600, the file `request_secret` uses; the key never
goes in a reply or argv) and `nomac-status` becomes `ok`; the scripts read the key from that file. Over the cap the answer
is a refusal saying when the cap resets (the next 00:00 UTC, with the time left), and `nomac-status` gets that text instead
of the stale one. A box's repeated asks inside 60 s get the last answer. A refused ask prints `NOMAC_NO_KEY: <why>` (78);
ask again after the reset, no new Session needed. Bare `nomac` in a shell has no key until `set -a; . ~/.config/shephrd/env; set +a`.

## The user is never asked for the key (and the cap decision)

This server holds the NoMac key, so a Session never asks for it. `request_secret` for `NOMAC_API_KEY` is refused (400) while a
key is held (`secrets/nomac-guard.ts`, checked in `SecretRequests.open` and in the box call), with a message pointing at
`mac/scripts/nomac-grant.sh`. Asking used to save the paste in one box's env file only, so every new box asked again (Dec 18:
ten boxes, one over-the-cap afternoon, "i have already given this multiple times").

A box with no key because of the daily cap has one path:

1. `mac/scripts/nomac-grant.sh` (`nomac_key`). Over the cap the refusal says `capDecision` and not to ask for the key.
2. `mac/scripts/nomac-grant.sh --cap` (`nomac_cap_decision`, `cloud/nomac-cap-card.ts`): Shephrd re-checks the cap and raises
   **one** decision card (ten boxes make one): "NoMac is at $2.06 of $2 today; raise to $4 for today?" with "Raise to $4 for
   today" (current effective cap + $2) and "Not today". It never holds a key field.
3. "Raise" writes today's override (`<dataDir>/nomac-today.json`, `{day, dailyUsd}`) and then runs `regrantWaitingBoxes`:
   every box that was made, or refused, without a key (`<dataDir>/cloud/nomac-waiting.json`, ids) goes through `grantNomacKey`
   again (same checks: key, credit, cap, Swift/Xcode). The override counts only for that UTC day: the cap is back to the
   Machines page / `SHEPHRD_NOMAC_DAILY_USD` / $2 value at 00:00 UTC, and `nomac.json` is never touched. Raising the cap on the
   Machines page (`PUT /api/machines/nomac/cap`) re-grants the waiting boxes too. "Not today" changes nothing and holds for the rest of the UTC day: the next keyless box gets `{ok: false, reason: "user said not today"}` and no new card, until 00:00 UTC.

Order of the cap: today's override, `nomac.json`, `SHEPHRD_NOMAC_DAILY_USD`, $2 (`readNomacCap`).

### A key a user does paste

A cloud box's `request_secret` for a name ending `_API_KEY` or `_TOKEN` (not `GH_TOKEN`, `GITHUB_TOKEN`,
`CLAUDE_CODE_OAUTH_TOKEN`) is also saved on this server (`secrets/server-store.ts`: the env file, 0600, and its name in
`<dataDir>/box-secrets.json`). New boxes get exactly the listed names written into their `~/.config/shephrd/env`, never the
rest of the server's env file. The tool result says `serverSaved: true` and "Saved for all cloud boxes; remove it in
Settings → Keys." The value is registered with `redact` and never logged.

## Does this box have NoMac?

Run `mac/scripts/nomac-check.sh` (`nomac-run.sh` runs it first). One line, one exit code: `NOMAC_OK <credit>` (0),
`NOMAC_NO_CLI` (69), `NOMAC_AUTH_FAILED` (77), or `NOMAC_NO_KEY: <why>` (78). The why is written at spawn to
`~/.shephrd/nomac-status` (low credit, the daily cap, the Secret could not be saved, or no key on the server). The CLI is
installed on every box, key or not. A Session whose task is Swift/Xcode work is **refused at spawn** (409, with the same
why, quoting the words that made it Swift work) when its box would get no key, rather than started and blocked. Swift
work means a build, test or simulator run, or a Swift edit (`worker-runner.ts` `appleWork`), judged from the title and
the user's own words: a `mac/` or `mobile/` path, reading Swift, research and server work don't count, and a `plan` or
`answer` Session never needs NoMac. `needsMac: true|false` on `spawn_session`, `start_project` or `spawn_worker` overrides it. Before spawn, git's HTTPS trust is checked
(`ensureGitTlsScript`): a box whose network presents a CA git does not trust gets its CA store refreshed or fails
with exit 5 and the reason, never with verification off.

## Before you finish

Your last `nomac-run.sh` had `--done`. That is all: if you forgot, the lease times out and the Mac idles out by itself. Check
`nomac credits` before long runs, and ask the user before spending more than a few dollars.

## Release builds: hand the zip to the server

A Session that builds a release zip on its box (Mac app via the helper above, then `nomac-out/`) must not try to attach
it to the GitHub Release itself: the box's `GH_TOKEN` can't upload release assets, and the box is deleted when the
Session is closed after `delivered`. Hand it to the server instead:

1. `upload_artifact {path: "nomac-out/Shephrd-0.2.1.zip", purpose: "Mac v0.2.1 release"}` (up to 200 MB; it resumes if
   interrupted, so just call it again with the same path). It returns `{id, path, sha256, size}`: compare `sha256` with the
   one the build printed.
2. `attach_release_asset {artifactId: <id>, repo: "<owner>/<repo>", tag: "v0.2.1"}`: the server runs `gh release
   upload` with its own login, for this Workspace's repos only. Then check the release lists the asset.
3. Only then report `delivered`. The Session is kept open while an upload runs; the file stays on the server for 14 days
   either way, so the Workspace agent can run step 2 itself (it has the same tool) if you were closed first.

Never ask the user for a GitHub token and never copy a file out of a box through `instabox exec` in base64 chunks.
