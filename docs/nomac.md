# Building the Swift apps from Linux (NoMac)

`swift build`, `swift test` and `xcodebuild` need macOS. On a Linux box, use a NoMac cloud Mac (`nomac`, in
`~/.local/bin`). It comes with Xcode and iOS Simulators, is billed per minute while it runs (about $0.90/hour), and
everything on it is deleted when it stops except `~/drive`.

## Auth

The CLI is logged in with an API key (Shephrd Settings, or `nomac login nmk_…`). The key is kept in
`~/.nomac/credentials.json`, and `NOMAC_API_KEY` in the environment overrides it. Check it with `nomac whoami`, which
also shows the credit left. Never print the key or commit it.

## Build and test a branch (one Mac at a time per account)

From your worktree root:

```bash
nomac start --max-cost 2 --max-duration 3600   # ~1 min; the project folder is ~/drive/src/<this folder's name>
nomac sync .                                   # upload the worktree (not .git, not secrets); run it again after edits
nomac exec --wait 600 -- bash -c 'cd mac && swift build'
nomac exec --wait 600 -- bash -c 'cd mac && swift test'
nomac exec --wait 600 -- bash -c 'cd mobile && (command -v xcodegen || brew install xcodegen) >/dev/null &&
  xcodegen generate && xcodebuild -scheme ShephrdMobile -sdk iphonesimulator \
  -destination "generic/platform=iOS Simulator" -derivedDataPath build/dd build | tail -5'
nomac stop                                     # always: billing runs until it stops (it stops itself at --max-duration)
```

`nomac exec` keeps the command's exit code. It prints `still running` past `--wait`, and `nomac job <id> --wait 600`
picks the job up again. A first `swift build` takes a few minutes. Later Macs reuse `.build` from the drive, so they only
build what changed.

If another Session's Mac is running, `nomac start` refuses and names that Mac. Either `nomac attach <id>` to share it, or use
`nomac run -- bash -lc '…'`, which runs one command on a Mac of its own and stops it afterwards (`--pull PATH` copies results
back).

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

Run `nomac status`. It should say `No Mac in this folder` or `stopped`. Check `nomac credits` before long runs, and ask the
user before spending more than a few dollars.
