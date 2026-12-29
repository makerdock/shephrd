# Running the iPhone app from Linux (the Linux iOS simulator)

An Instabox box that runs Apple's real iOS 27.2 simulator on plain x86-64 Linux, through
[x86sim](https://github.com/x86sim/x86sim). It is the **first choice for running the iPhone app** (`mobile/`): install a
simulator build, launch it, tap, type, read the screen, take screenshots. It is cheaper than a NoMac cloud Mac and is up
in under a minute.

| Job | Use |
| --- | --- |
| Look at or drive the iPhone app (screenshots, taps, typing, reading the screen) | **Linux simulator** (this page) |
| Build the iPhone app | Paron (`docs/paron.md`) |
| `swift build`, `swift test`, UI and snapshot tests | NoMac (`docs/nomac.md`) |
| Anything about the Mac app (`mac/`) | NoMac |
| The Linux simulator's `check` does not say `LINUXSIM_OK` | NoMac |

It cannot compile Swift and cannot run a macOS app. The `.app` it runs comes from `mobile/scripts/paron.sh build`
(`mobile/build/paron/Debug-iphonesimulator/Shephrd.app`), or, when Paron can't be used, from NoMac, copied into `$NOMAC_OUT`
so the helper pulls it back:

```bash
mac/scripts/nomac-run.sh --done "cd mobile && xcodegen generate && xcodebuild -scheme ShephrdMobile -sdk iphonesimulator -derivedDataPath build/dd build && cp -R build/dd/Build/Products/Debug-iphonesimulator/Shephrd.app \$NOMAC_OUT/"
```

So the usual shape is: one build, then every look-and-drive step here.

## The rule: call `mobile/scripts/linuxsim.sh`, nothing else

```bash
mobile/scripts/linuxsim.sh check                     # LINUXSIM_OK … (0) means go ahead
mobile/scripts/linuxsim.sh up                        # find, resume or create the box; boot the phone to Home
mobile/scripts/linuxsim.sh install mobile/build/paron/Debug-iphonesimulator/Shephrd.app
mobile/scripts/linuxsim.sh x launch app.shephrd.mobile
mobile/scripts/linuxsim.sh x snapshot                # the screen as elements: @e1 text "Pair with your Mac" (201,253)
mobile/scripts/linuxsim.sh x tap "Paste from clipboard"
mobile/scripts/linuxsim.sh x type "ABCDE-FGHJK" --into "Code (ABCDE-FGHJK)"
mobile/scripts/linuxsim.sh shot pair                 # → linuxsim-out/pair.png
mobile/scripts/linuxsim.sh down                      # your last call: stop the phone, give it back, pause the box
```

`x` passes its arguments to `x86sim --phone <phone>`: `launch`, `snapshot`, `tap`, `type`, `openurl`, `app-state`,
`wait-for`, `listapps` and the rest (`x --help`). Tap by label or `@eN`; a raw `tap X Y` is in device pixels (804x1748),
not the points `snapshot` prints. Launch arguments such as `-homeFixture` go after the bundle id.

Never run `instabox create`, `rm` or `snapshot` for this box yourself.

What the helper does:

1. **One box.** `shephrd-linuxsim` (`$LINUXSIM_BOX`): resumed when paused, started when stopped, and created from the
   snapshot `x86sim-ios27-ready` (`$LINUXSIM_SNAPSHOT`) only when there is none. It is created with **no credentials**
   (`--no-vault --secrets none`), because it runs third-party code, and pauses itself after 15 idle minutes.
2. **One phone, one Session at a time.** Every step takes or renews this Session's hold on the phone (key: the branch,
   or `$LINUXSIM_SESSION`). While another Session holds it, a step prints `LINUXSIM_BUSY` and exits 75: wait and retry,
   never make a second box. A holder that ran no step for 10 minutes has lost it.
3. **`down`** stops the phone, drops the hold and pauses the box. A paused box still costs its storage (about 40 GB).

`check` prints one line: `LINUXSIM_OK box <state>` or `LINUXSIM_OK snapshot` (0), `LINUXSIM_NO_CLI` (69),
`LINUXSIM_NOT_SIGNED_IN` (77), `LINUXSIM_NO_SNAPSHOT: <name>` (78).

## Limits

- **Where it works:** a machine with the `instabox` CLI signed in (the Mac, the VPS). A Worker inside an Instabox box
  has no Instabox sign-in, so it uses NoMac; Shephrd only adds this to a local Worker's brief.
- **Speed:** no GPU, so each step takes 0.2 to 4 seconds. `up` takes about 40 seconds on an existing box and about
  2 minutes on a new one.
- **Size:** the snapshot is locked to 8 vCPU / 16 GB, which needs a paid Instabox plan.
- **Not checked yet:** XCUITest, push notifications, the camera (QR pairing), pairing with a live server.
- **Licence:** Apple's licence allows its simulators only on Apple hardware. This is for our own testing.

## Rebuilding the snapshot

The snapshot lives in one Instabox account. To make it again (about 45 minutes) on an 8 vCPU / 16 GB box with `/data`
at 90 GB, created with `--no-vault --secrets none`:

1. Install x86sim with its CI script (`ci/x86sim-ci.sh prepare`) into `/data/x86sim`, with the Darling step skipped and
   done by hand as root (`sudo sh <data>/app/<version>/install-helper.sh install <cache>/darling-stage <hash>`):
   Instabox blocks the unprivileged user namespaces the default mode needs.
2. `sudo apt-get install mesa-vulkan-drivers libvulkan1 ffmpeg`: without a Vulkan driver nothing is drawn.
3. Bind-mount `/data/x86sim` at `/home/x86` (in `/etc/fstab`) and point `X86SIM_DATA`, `X86SIM_CACHE` and
   `X86SIM_CI_DIR` at the `/home/x86` paths (`/etc/profile.d/x86sim.sh`). Under `/data/...` the boot hangs on the Apple
   logo ([x86sim issue #630](https://github.com/x86sim/x86sim/issues/630)).
4. `x86sim runtime fetch`, `x86sim aot update`, `x86sim device create` (`phone2`), boot it once.
5. Add `/usr/local/bin/sim-up` (mount if missing, `x86sim start <phone>`, `x86sim --phone <phone> wait home`), then
   `instabox snapshot save <box> --name x86sim-ios27-ready`.

`agent-device` with the `agent-device-x86sim` plugin does not work with x86sim 0.17: use the helper.
