set -o pipefail
mkdir -p shots
echo "== mac build"; (cd mac && swift build 2>&1 | grep -E "error:|Build complete" | head -40); [ -x mac/.build/debug/Shephrd ] || exit 11
echo "== mac test"; (cd mac && swift test 2>&1 | grep -E "error:|failed \(|Executed [0-9]+ tests, with .* in [0-9.]+ \(" | tail -8)
echo "== mac render"; (cd mac && rm -rf shots && mkdir shots && .build/debug/Shephrd --render-overview-tabs "$PWD/shots" 2>&1 | tail -4; mkdir -p sshots && .build/debug/Shephrd --render-supervisor-settings "$PWD/sshots" 2>&1 | tail -3; for f in sshots/*.png; do cp "$f" ../shots/settings-$(basename "$f"); done; cp shots/*.png ../shots/ )
echo "== mobile build"; cd mobile; (command -v xcodegen || brew install xcodegen) >/dev/null; xcodegen generate >/dev/null
xcodebuild -scheme ShephrdMobile -sdk iphonesimulator -destination "generic/platform=iOS Simulator" -derivedDataPath build/dd build 2>&1 | grep -E "error:|BUILD" | sort -u | head -40
APP=build/dd/Build/Products/Debug-iphonesimulator/Shephrd.app; [ -d $APP ] || exit 12
D=$(xcrun simctl list devices available | grep -m1 "iPhone" | sed -E "s/.*\(([0-9A-F-]{36})\).*/\1/"); xcrun simctl boot $D; xcrun simctl bootstatus $D -b >/dev/null; xcrun simctl status_bar $D override --time 9:41 2>/dev/null
xcrun simctl install $D $APP
xcrun simctl launch $D app.shephrd.mobile -supervisorFixture >/dev/null; sleep 8; xcrun simctl io $D screenshot ../shots/iphone-supervisor.png >/dev/null; xcrun simctl terminate $D app.shephrd.mobile
xcrun simctl launch $D app.shephrd.mobile -supervisorFixture -overviewSegment standup >/dev/null; sleep 8; xcrun simctl io $D screenshot ../shots/iphone-standup.png >/dev/null
xcrun simctl shutdown $D; ls -la ../shots
