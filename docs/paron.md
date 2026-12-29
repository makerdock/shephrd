# Building the iPhone app (Paron)

[Paron](https://paron.dev) is an open-source `xcodebuild` that also runs on Linux. It is how the iPhone app (`mobile/`)
is built here: one command, the same on a Mac and on a server with no Mac.

```bash
mobile/scripts/paron.sh check             # PARON_OK … (0) means go ahead
mobile/scripts/paron.sh build             # → mobile/build/paron/Debug-iphonesimulator/Shephrd.app, or the compile errors
mobile/scripts/paron.sh build --box       # in the Instabox box, also when this is a Mac
mobile/scripts/paron.sh build --device    # for an iPhone; --release for the Release configuration
mobile/scripts/paron.sh down              # after --box: pause the box
```

| Where | What compiles |
| --- | --- |
| A Mac with Xcode (default there) | This Mac's Xcode: Paron calls its `xcodebuild`. Needs `brew install xcodegen` |
| Anywhere else with `instabox` signed in (the VPS), or `--box` | The box `shephrd-paron`: Swift, Paron and the iOS SDK on Linux |

Then run it on the Linux simulator (`docs/linuxsim.md`), so building and looking both need no Mac:

```bash
mobile/scripts/linuxsim.sh up && mobile/scripts/linuxsim.sh install mobile/build/paron/Debug-iphonesimulator/Shephrd.app
```

## What it does not do

| Job | Use |
| --- | --- |
| The Mac app (`mac/`): `swift build`, `swift test` | A Mac, or NoMac (`docs/nomac.md`). Paron builds iOS apps only |
| UI tests | A Mac, or NoMac |
| TestFlight and the App Store | `.github/workflows/testflight.yml`, on Apple's Xcode. Paron on Linux leaves out the App Intents metadata, so Siri, Shortcuts and Spotlight would not find ours, and its uploads are untested |
| A Worker inside an Instabox box | NoMac: it has no Instabox sign-in |

A box's `--device` build is ad-hoc signed: an iPhone refuses it until it is signed again. On Linux, Paron calls its asset
catalogue support experimental.

## How it is installed

The server installs Paron into `~/.local` when it starts and it is missing (`Setup.ensure('paron')`, `server/src/setup/`),
and it is a row under the optional extras of server setup. `paron.sh` does the same in a checkout with no server. The version and each archive's
SHA-256 are pinned in `installParon` (`server/src/setup/install.ts`): Paron is an alpha, so a new release is taken on
purpose. A Paron that is already there is left alone.

## The box

`shephrd-paron`, 8 vCPU / 16 GB, is created from the snapshot `paron-ios26-ready` when there is none, resumed when paused, and
pauses itself after 15 idle minutes. It has **no credentials** (`--no-vault --secrets none`). Each Session (its branch,
or `$PARON_SESSION`) builds in its own folder there, one build at a time; a folder untouched for 3 days is deleted. A first
build takes about a minute and a half, a one-file change about 30 seconds with the transfer.

`mobile/scripts/paron-box-setup.sh` is the recipe. Two things in it are not in Paron's guide, because our SDK is Xcode
26.6's and Paron expects Xcode 27's:

- The compiler must match the SDK (Swift 6.3), but Paron's engine needs the Swift 6.4 runtime. The engine gets its own copy
  of those libraries.
- Swift 6.3 describes packages for Paron only with `--build-system swiftbuild`, so `swift` is a small wrapper that adds it.

With an Xcode 27 SDK and Swift 6.4 both can go.

### Making the snapshot again

For a new SDK, Swift or Paron, on a Mac with Xcode 26.6, after changing the pins and deleting the old box and snapshot:

```bash
mobile/scripts/paron.sh snapshot
```

It packs the SDK from your Xcode, sets up a new box, builds the app once and saves the snapshot.

## Licence

The iOS SDK is part of Xcode, and Apple's agreement does not permit using it on a computer that is not Apple's
([Paron's summary](https://paron.dev/docs/apple/)). The box and its snapshot hold a copy. Keep both private to our account,
never commit or publish the SDK, and decide for yourself whether to use `--box`; builds on a Mac are not affected.
