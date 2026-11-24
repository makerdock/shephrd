#!/usr/bin/env bash
# Builds Shephrd in release and assembles build/Shephrd.app (Info.plist with the microphone and
# speech-recognition usage strings voice mode needs), then signs it ad hoc.
set -euo pipefail
cd "$(dirname "$0")/.."

swift build -c release
BIN="$(swift build -c release --show-bin-path)/Shephrd"

APP=build/Shephrd.app
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BIN" "$APP/Contents/MacOS/Shephrd"
# App icon, generated from assets/logo/ by assets/logo/make-icons.sh.
cp Resources/AppIcon.icns "$APP/Contents/Resources/AppIcon.icns"

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Shephrd</string>
  <key>CFBundleDisplayName</key><string>Shephrd</string>
  <key>CFBundleIdentifier</key><string>dev.shephrd.mac</string>
  <key>CFBundleExecutable</key><string>Shephrd</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
  <key>NSMicrophoneUsageDescription</key><string>Shephrd listens when you call a Workspace's agent, and to your answers when an agent interviews you in voice mode.</string>
  <key>NSSpeechRecognitionUsageDescription</key><string>Shephrd turns your spoken answers into text for the agent interviewing you.</string>
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLName</key><string>dev.shephrd.mac</string>
      <key>CFBundleURLSchemes</key><array><string>shephrd</string></array>
    </dict>
  </array>
  <key>NSAppTransportSecurity</key>
  <dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict>
</plist>
PLIST

codesign --force --sign - "$APP"
# Register the shephrd:// scheme with Launch Services (no-op when already registered).
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$APP" 2>/dev/null || true
echo "Built $APP"
