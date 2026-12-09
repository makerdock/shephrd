# Shephrd logo

The mark is a shepherd's crook sheltering three flock dots: one calm overseer, many agents working under it.
Codex generated it (through `acpx`). The masters are hand-written SVG; every raster icon is generated from them.

| Mac (Finder) | iPhone pairing screen |
|---|---|
| ![](screenshots/macos-finder.png) | ![](screenshots/ios-pairing.png) |

## Files

| File | What it is |
|---|---|
| `shephrd-icon.svg` | Full-bleed 1024 app icon: ink `#0A1112` background, white `#FFFFFF` crook, aqua `#85CED1` dots (the Aqua redesign; it was evergreen `#173F38`, ivory `#F4F1DE` and lime `#C7E88B`). Aqua is the app's one colour, "needs you", so only the flock carries it. The iOS icon master (iOS applies its own mask). |
| `shephrd-macos.svg` | The macOS icon: the same artwork clipped to an 824pt rounded body inset 100pt (Apple's icon grid), transparent around it. |
| `shephrd-mark.svg` | Monochrome template mark (`#000000` on transparent, 128×128) for small UI use. In Swift it is `ShephrdMark` (`mac/Sources/Shephrd/Views/Components/ShephrdMark.swift`), the same geometry as a `Shape`. |
| `png/` | 1024 renders of the three masters. |
| `make-icons.sh` | Regenerates `png/`, `mac/Resources/AppIcon.icns` (via `sips` + `iconutil`) and `mobile/Sources/Assets.xcassets/AppIcon.appiconset/AppIcon.png`. Needs `resvg` and ImageMagick. |
| `alternates/` | The two options not chosen (see below). |
| `CODEX_NOTES.md` | Codex's own notes on the three options, verbatim. |
| `codex-prompt.md` | The exact prompt Codex received. |
| `screenshots/` | Acceptance screenshots (above). |

Where it is used: the Mac app icon (`mac/scripts/bundle.sh` copies the `.icns` and sets `CFBundleIconFile`), the iOS app
icon (`mobile/project.yml` sets `ASSETCATALOG_COMPILER_APPICON_NAME`), a 16pt mark at the trailing edge of the Mac
sidebar's traffic-light strip, and the header of the iPhone pairing screen (it replaced an SF Symbol placeholder).

To change the logo, edit the SVGs and run `assets/logo/make-icons.sh`, then `mac/scripts/bundle.sh`. If you change
the mark's geometry, update `ShephrdMark.swift` too.

## How it was generated

```bash
acpx --approve-all --timeout 900 codex exec -f assets/logo/codex-prompt.md
```

The brief (in full in `codex-prompt.md`): an original mark for a shepherd of AI coding-agent fleets; simple, geometric,
recognisable at 16px; works as a macOS squircle icon and an iOS icon; a monochrome template variant; no text; no
existing brand's look; hand-written SVG; three options.

What Codex did (transcript summary): it wrote six SVGs (`optionN-icon.svg` and `optionN-mark.svg` for N = 1–3) and
`NOTES.md`. It rendered each one at 16px with ImageMagick to check legibility, then validated them with a Python script:
square 1024 viewBox, opaque icon backgrounds, pure `#000000` on transparent for the templates, and exactly the seven
requested files. It touched nothing outside its output folder. Its three options:

1. **Gather:** a crook sheltering three flock dots (evergreen, ivory, lime).
2. **Common course:** a leading wedge ahead of three parallel rounded tracks (apricot and ivory on deep ink).
3. **Open fold:** an angular, open sheepfold around three square agents (terracotta on parchment).

## Why option 1

- It is the only one that says the product's idea outright: one overseer (the crook) keeping many agents (the dots)
  together. Option 2 reads as a rocket or a "fast" arrow, and option 3's octagon with squares reads as a "C" or a
  pixel face.
- At 16px it keeps both parts, an arch and a row of dots, and the silhouette survives as a one-colour template.
- The calm evergreen suits the brief ("one calm overseer"), and the shape stays distinct from a letter.

The raw Codex SVGs for options 2 and 3 are in `alternates/`. Option 1's are `shephrd-icon.svg` and `shephrd-mark.svg`,
unchanged. `shephrd-macos.svg` is ours: it places option 1 on the macOS grid.
