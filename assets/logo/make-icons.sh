#!/usr/bin/env bash
# Regenerates every raster icon from the SVG masters in assets/logo/:
#   assets/logo/png/*.png                                        1024 masters
#   mac/Resources/AppIcon.icns                                    copied into Shephrd.app by mac/scripts/bundle.sh
#   mobile/Sources/Assets.xcassets/AppIcon.appiconset/AppIcon.png single-size iOS app icon
# Needs resvg (`brew install resvg`; ImageMagick's own SVG renderer ignores clip paths) and ImageMagick (`magick`);
# sips and iconutil ship with macOS.
set -euo pipefail
cd "$(dirname "$0")"
ROOT=../..
mkdir -p png
resvg -w 1024 -h 1024 shephrd-macos.svg png/shephrd-macos-1024.png
resvg -w 1024 -h 1024 shephrd-mark.svg png/shephrd-mark-1024.png
# iOS rejects icons with an alpha channel, so flatten the full-bleed master onto its own background.
resvg -w 1024 -h 1024 shephrd-icon.svg png/shephrd-icon-1024.png
magick png/shephrd-icon-1024.png -background '#173F38' -flatten -alpha off png/shephrd-icon-1024.png

SET="$(mktemp -d)/AppIcon.iconset"
mkdir -p "$SET"
for s in 16 32 128 256 512; do
  sips -z $s $s png/shephrd-macos-1024.png --out "$SET/icon_${s}x${s}.png" >/dev/null
  sips -z $((s*2)) $((s*2)) png/shephrd-macos-1024.png --out "$SET/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$SET" -o "$ROOT/mac/Resources/AppIcon.icns"
rm -rf "$(dirname "$SET")"

IOS="$ROOT/mobile/Sources/Assets.xcassets/AppIcon.appiconset"
mkdir -p "$IOS"
cp png/shephrd-icon-1024.png "$IOS/AppIcon.png"
echo "Icons regenerated"
