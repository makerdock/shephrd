# Building the Swift apps from Linux (NoMac)

`swift build`, `swift test` and `xcodebuild` need macOS. On a Linux box, use a NoMac cloud Mac (`nomac`, in
`~/.local/bin`). It comes with Xcode and iOS Simulators, is billed per minute while it runs (about $0.90/hour), and
everything on it is deleted when it stops except `~/drive`.

## Auth

The CLI is logged in with an API key (Shephrd Settings, or `nomac login nmk_…`). The key is kept in
`~/.nomac/credentials.json`, and `NOMAC_API_KEY` in the environment overrides it. Check it with `nomac whoami`, which
also shows the credit left. Never print the key or commit it.

## The rules (a Mac costs $0.90/hour)

1. **Linux-checkable work never touches NoMac.** Server, shared TypeScript, docs and workflows are checked with
   `npm run lint` and `npm test` on Linux. Only Swift, Xcode and the simulator need a Mac.
2. **Batch.** Write all the Swift first. Use **one NoMac run per Session, near the end**, not one per commit or per PR.
   A Worker that is one slice of a bigger change leaves the run to the Session unless its own PR must be proven alone.
3. **One shared Mac.** Run `nomac status` first. If a Mac is running, `nomac attach <id>` to it, or wait for it to stop.
   **Never start a second one.** (`nomac start` refuses and names the running Mac anyway.)
4. **Run only what proves the change.** `swift test` builds first, so skip the separate `swift build`. Pass
   `--filter <Suite>` (or `Suite/testName`) for the tests the change touches, and run the full suite only when the change
   is broad. Build the iPhone app only when `mobile/` or the Mac files it compiles in changed.
5. **Short limits.** `--max-duration 900 --max-cost 0.5` is the default. Raise them only for a first build with no
   cache, and say why in the PR.
6. **Always `nomac stop` when done.** Billing runs until then; the limits are a backstop, not the plan. **But pull first:**
   put snapshots in `nomac-out/`, the helper pulls it before stopping (`--stop`). Never stop then restart a Mac to fetch files.

Shephrd also guards the account: a daily cap (default $2, the Machines page), one "Needs you" card when the credit is
under $3 or the day's spend reaches 80% of the cap, and no NoMac key for new boxes once the credit is under $1 or the cap
is reached. On a PR, GitHub's macOS runner (`.github/workflows/swift.yml`, below; proposed in `docs/ci/swift.yml.proposed`) is the cheaper check.

## Build and test a branch

From your worktree root, once, near the end:

```bash
nomac status                                   # a Mac already running? `nomac attach <id>` instead of starting one
nomac start --max-duration 900 --max-cost 0.5  # ~1 min; the project folder is ~/drive/src/<this folder's name>
nomac sync .                                   # upload the worktree (not .git, not secrets); run it again after edits
nomac exec --wait 600 -- bash -c 'cd mac && swift test --filter SideChatMountTests'   # only the relevant suites
# iPhone app, only when mobile/ changed:
nomac exec --wait 600 -- bash -c 'cd mobile && (command -v xcodegen || brew install xcodegen) >/dev/null &&
  xcodegen generate && xcodebuild -scheme ShephrdMobile -sdk iphonesimulator \
  -destination "generic/platform=iOS Simulator" -derivedDataPath build/dd build | tail -5'
nomac stop                                     # (or `nomac-run.sh --stop …` on the last run) always: billing runs until it stops (it stops itself at --max-duration)
```

**Always start from a clean tree.** The Mac's project folder is shared and kept between Sessions, and `nomac sync` never
deletes a file another Session's branch left there (a test and a source file from other branches were compiled into one
run, and it came out invalid). `mac/scripts/nomac-run.sh` does `nomac sync . --overwrite --delete` (`--overwrite`
replaces a file changed on the Mac since, which a plain sync skips), then `mac/scripts/nomac-prune.sh` on the Mac removes
every file under `mac/` and `mobile/` that this worktree doesn't have (it uploads the list as `.nomac-manifest`; build
caches stay), then runs your command. Use it for every run; don't call a bare `nomac sync` + `nomac exec`. It needs no
Mac to test: `server/src/cloud/nomac-clean.test.ts`, `nomac-run.test.ts`.

**Get your files back before the Mac stops.** Everything on the Mac is deleted when it stops, so a snapshot PNG you
forgot to fetch costs a whole new Mac. Write what you want back (snapshots, logs, `.xcresult`) into the out dir
`nomac-out/` in the project folder (`$NOMAC_OUT` on the Mac; `--out DIR` picks another). The helper empties it before the
command, and after the command (**even when the command failed**) runs `nomac pull ./nomac-out`, prints where the files
landed (`./nomac-out`, git-ignored), and only then stops the Mac when you gave `--stop`:

```bash
mac/scripts/nomac-run.sh --stop "cd mac && SNAPSHOT_DIR=\$NOMAC_OUT swift test --filter SnapshotTests"
ls nomac-out
```

Never `nomac stop` and then start another Mac just to fetch files. Its exit code is the command's; a failed pull only
warns (the files are still on the Mac, so don't stop it by hand until you have them).

`nomac exec` keeps the command's exit code. It prints `still running` past `--wait`, and `nomac job <id> --wait 600`
picks the job up again. A first build takes a few minutes. Later Macs reuse `.build` from the drive, so they only
build what changed.

If another Session's Mac is running, `nomac start` refuses and names that Mac: `nomac attach <id>` to share it. Use
`nomac run -- bash -lc '…'` (one command on a Mac of its own, stopped afterwards; `--pull PATH` copies results back)
only for a single short command when no Mac is running.

## GitHub's macOS runner

`.github/workflows/swift.yml` (until it is moved in from `docs/ci/swift.yml.proposed`: the Session token had no `workflow` scope) runs `swift test` in `mac/` on `macos-15` (with `.build` and SwiftPM's cache restored), and
an iOS Simulator build when a PR touches `mobile/` or the Mac files it compiles in. It uses `pull_request`, never
`pull_request_target`. While the repo is private macOS minutes are paid, so it runs only from the Actions tab ("Run
workflow") or when a PR gets the `swift-ci` label. Once the repo is public it is free: the file says what to change to
run it on every PR, and then it replaces most NoMac runs.

## Screenshots for PRs

```bash
# after the simulator build above (the product is Shephrd.app, bundle id app.shephrd.mobile)
nomac exec --wait 300 -- bash -c 'D=$(xcrun simctl list devices available | grep -m1 iPhone | sed -E "s/.*\(([0-9A-F-]{36})\).*/\1/");
  xcrun simctl boot $D; open -a Simulator; xcrun simctl bootstatus $D -b >/dev/null;
  xcrun simctl install $D mobile/build/dd/Build/Products/Debug-iphonesimulator/Shephrd.app;
  xcrun simctl launch $D app.shephrd.mobile; sleep 6'
nomac screenshot --simulator -o shot.jpg       # or plain `nomac screenshot` for the Mac's screen (the Mac app)
```

`nomac record --simulator` / `nomac record stop` captures a video. `nomac desktop` opens the Mac's screen in a browser.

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

## Before you finish

Run `nomac stop`, then `nomac status`. It should say `No Mac in this folder` or `stopped`. Check `nomac credits` before
long runs, and ask the user before spending more than a few dollars.
