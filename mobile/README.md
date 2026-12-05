# Shephrd for iPhone (POC)

Your Workspaces, their Sessions and the Workspace agent's chat on your phone, over the same Wi-Fi as your Mac. See
`docs/overview/STRUCTURE_MOBILE.md` for how it works and `docs/API.md` "Phone access (LAN)" for the security design.

| Pairing (Mac) | Pairing (phone) | Workspaces | Sessions | Workspace agent chat |
|---|---|---|---|---|
| ![](../docs/mobile/0-mac-phone-settings.png) | ![](../docs/mobile/1-pairing.png) | ![](../docs/mobile/2-workspaces.png) | ![](../docs/mobile/3-sessions.png) | ![](../docs/mobile/4-chat.png) |

| Project slider (Chat) | Switch by tap | Switch by swipe | Todo |
|---|---|---|---|
| ![](../docs/mobile/5-project-bar-chat.png) | ![](../docs/mobile/6-switch-by-tap.png) | ![](../docs/mobile/7-switch-by-swipe.png) | ![](../docs/mobile/8-todo.png) |

| Bar: three at a time | After a scroll | The end, with "+" |
|---|---|---|
| ![](../docs/mobile/14-bar-three.png) | ![](../docs/mobile/15-bar-scrolled.png) | ![](../docs/mobile/16-bar-end.png) |

Every Workspace ("project") is a page: swipe sideways, or tap its icon in the bottom bar, to move between them. The bar
shows three projects at a time and scrolls sideways (snapping to whole tiles) to the rest; "+" is last. Each page
has **Chat** (the Workspace agent) and **Todo** (its Sessions and their plans) at the top; the app remembers the project
and, per project, which of the two you last looked at. A dot on an icon means something is waiting on you. To reorder the bar, long-press a project and pick **Reorder Projects**: the tiles wiggle, drag them where you want
them, then tap **Done** (or anywhere above the bar). The order is kept on this phone; new projects go at the end.

| "+" at the end of the bar | Bring back / New project | A refused path | Brought back | New project in the slider |
|---|---|---|---|---|
| ![](../docs/mobile/9-add-tile.png) | ![](../docs/mobile/10-add-sheet.png) | ![](../docs/mobile/11-add-refused.png) | ![](../docs/mobile/12-reopened.png) | ![](../docs/mobile/13-new-project.png) |

**+** at the end of the bar brings back a project that had a Workspace on the Mac, or starts one on another repo on the
Mac (type its path, e.g. `~/code/my-repo`; a git URL — `https://github.com/owner/repo` or `git@host:owner/repo` —
clones it into a folder you choose and opens it). A path must already be a git repo inside your home folder; a clone
runs the same checks the Mac does. The same thing is on the Mac in the sidebar ("Reopen or add a Workspace"), which
also offers a GitHub repo picker the phone can't reach — `/api/github/*` isn't on the phone's allowlist.

## Build

Needs Xcode and XcodeGen (`brew install xcodegen`).

```bash
cd mobile
xcodegen generate                       # writes ShephrdMobile.xcodeproj (not checked in)
xcodebuild -project ShephrdMobile.xcodeproj -scheme ShephrdMobile -sdk iphonesimulator \
  -destination 'generic/platform=iOS Simulator' -derivedDataPath build/dd build
xcrun simctl install <udid> build/dd/Build/Products/Debug-iphonesimulator/Shephrd.app
xcrun simctl launch <udid> app.shephrd.mobile
xcrun simctl openurl <udid> '<the pairing link from the Mac>'   # the simulator has no camera: this stands in for the QR scan
```

### On a connected iPhone, from the command line

```bash
cd mobile && xcodegen generate
xcrun devicectl list devices                                   # the phone's identifier; Developer Mode must be on
xcodebuild -project ShephrdMobile.xcodeproj -scheme ShephrdMobile -destination id=<hardware udid> \
  -derivedDataPath build/dd -allowProvisioningUpdates DEVELOPMENT_TEAM=<your team id> build
xcrun devicectl device install app --device <identifier> build/dd/Build/Products/Debug-iphoneos/Shephrd.app
# Pair without scanning: hand the Mac's pairing link to the app (then tap Pair on the phone)
xcrun devicectl device process launch --device <identifier> --terminate-existing \
  --payload-url "$(curl -s -X POST -H 'X-Shephrd: 1' http://127.0.0.1:4848/api/lan/pairing | jq -r .pairing.link)" app.shephrd.mobile
```

## TestFlight

GitHub builds and uploads the app: `.github/workflows/testflight.yml`, with the [asc](https://asccli.sh) CLI.

- **On its own:** every push to `main` that touches `mobile/` or the Mac files the app compiles in. The build goes to the
  **Internal** group.
- **By hand:** GitHub → Actions → **TestFlight** → **Run workflow**, or `gh workflow run testflight.yml`. Tick *public
  beta* to also send the build to the **Public beta** group (that submits it for beta review), and fill *What to Test* if
  you want notes: `gh workflow run testflight.yml -f public_beta=true -f test_notes="…"`.

The version is `MARKETING_VERSION` in `project.yml`; the build number is the UTC time (`yyyymmddHHMM`).

It signs with its own distribution certificate ("Shephrd CI", made for this; not the one in your keychain) and the
profile **Shephrd App Store CI**, which it downloads by name on each run. Repo secrets:

| Secret | What |
|---|---|
| `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_PRIVATE_KEY_B64` | The App Store Connect API key (the `.p8`, base64) |
| `IOS_DIST_P12_B64`, `IOS_DIST_P12_PASSWORD` | The CI distribution certificate and its key as a `.p12` (base64), and its password |

The certificate and the profile expire on 2027-12-05. To renew: `asc certificates create --certificate-type DISTRIBUTION
--generate-csr --key-out dist.key --csr-out dist.csr`, pack the certificate and key into a `.p12` (`openssl pkcs12 -export
-legacy`), set the two `IOS_DIST_*` secrets with `gh secret set`, then delete the old profile and create **Shephrd App
Store CI** again on the new certificate (`asc profiles create --profile-type IOS_APP_STORE`).

Apple refuses an upload whose App Intent text contains "Mac" (error 90626): keep it out of `CallIntents.swift`'s titles
and descriptions.

## Try it on your phone

1. Run the server from this branch (`npm start`, or restart the launchd service once this is merged).
2. On the Mac: **Shephrd → Settings (⌘,) → Phone**, turn on **Allow my phone on this Wi-Fi**. The address appears
   (`https://<your Mac's IP>:4849`).
   - The first time, macOS may ask whether `node` may accept incoming network connections. Click **Allow**. If you
     clicked Deny, allow it in System Settings → Network → Firewall → Options.
3. Install the app on your iPhone: `open mobile/ShephrdMobile.xcodeproj`, select the **ShephrdMobile** target → Signing &
   Capabilities, pick your team (a free Apple ID works for 7-day installs), plug in the phone (or use Wi-Fi debugging),
   and Run. On the phone, trust the developer profile under Settings → General → VPN & Device Management if asked.
   The app has the Push Notifications capability, so it needs a paid team (the project uses `Y3W79DFARC`); a free Apple
   ID can't sign it.
4. On the Mac, click **Pair a phone…**. Scan the QR code with the iPhone **Camera** app and tap the banner: Shephrd opens
   with the address, code and certificate filled in. Tap **Pair**. iOS asks once for Local Network access: allow it.
   (No camera? **Copy link** on the Mac, AirDrop or paste it into the app.)
5. Pull to refresh the Todo list; the "Live" badge shows the event stream is connected.

## Notifications

When a new Needs-you card appears (a decision, an answer, a PR or plan ready, a blocked Session), the Mac's server pushes
it to the phone over APNs, so it arrives with the app in the background or closed; tap it to open the card. The app asks
for permission after pairing. Turn it off for this phone in ⋯ → Notifications. The Mac needs an APNs auth key in
`~/.shephrd/apns.json` (docs/API.md "Needs-you notifications"); a development build gets sandbox pushes, an App Store or
TestFlight build production ones.

The phone and the Mac must be on the same network, and some guest or office Wi-Fi networks block devices from reaching
each other ("client isolation"). If the Mac's IP changes, turn phone access off and on and pair again. To cut a phone off,
click **Revoke** next to it on the Mac. Tokens also expire after 30 days.
