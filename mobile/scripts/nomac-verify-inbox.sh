#!/bin/bash
# One NoMac run for the Inbox tab (run from the repo root on the Mac, through mac/scripts/nomac-run.sh --done):
# builds ShephrdMobile for the simulator, runs the mobile UI tests, writes screenshots (shots/), a screen recording of
# open → swipe → pull-down dismiss (inbox-demo.mp4, and a GIF if ffmpeg is there) and the test log to $NOMAC_OUT.
set -u
ROOT=$(pwd)
case "${NOMAC_OUT:-nomac-out}" in /*) OUT=$NOMAC_OUT ;; *) OUT=$ROOT/${NOMAC_OUT:-nomac-out} ;; esac
mkdir -p "$OUT/shots"
cd mobile || exit 1
(command -v xcodegen || brew install xcodegen) >/dev/null && xcodegen generate || exit 1
D=$(xcrun simctl list devices available | grep -m1 "iPhone 1[0-9]" | sed -E 's/.*\(([0-9A-F-]{36})\).*/\1/')
[ -n "$D" ] || D=$(xcrun simctl list devices available | grep -m1 iPhone | sed -E 's/.*\(([0-9A-F-]{36})\).*/\1/')
echo "simulator $D" | tee "$OUT/run.log"
xcrun simctl boot "$D" 2>/dev/null; xcrun simctl bootstatus "$D" -b >/dev/null
COMMON=(-project ShephrdMobile.xcodeproj -scheme ShephrdMobileUITests -destination "platform=iOS Simulator,id=$D" -derivedDataPath build/dd)
xcodebuild "${COMMON[@]}" build-for-testing > "$OUT/build.log" 2>&1; BUILD=$?
echo "build exit $BUILD" | tee -a "$OUT/run.log"
tail -5 "$OUT/build.log"
[ $BUILD -eq 0 ] || exit $BUILD
# Before: the base (this change reversed, mobile/scripts/before.patch: the Mac has no git) built from a copy of the tree,
# only the screenshots test.
BWT=$ROOT-base
if [ -z "${SKIP_BEFORE:-}" ]; then
rm -rf "$BWT"; mkdir -p "$BWT"
rsync -a --exclude build --exclude nomac-out --exclude .build --exclude node_modules --exclude .git "$ROOT/" "$BWT/"
[ -f "$BWT/mobile/scripts/before.patch" ] && (cd "$BWT" && patch -R -p1 < mobile/scripts/before.patch > "$OUT/base.log" 2>&1) && {
  (cd "$BWT/mobile" && xcodegen generate >/dev/null && TEST_RUNNER_SHOTS_DIR="$OUT/shots" TEST_RUNNER_SHOTS_PREFIX=before xcodebuild -project ShephrdMobile.xcodeproj -scheme ShephrdMobileUITests \
     -destination "platform=iOS Simulator,id=$D" -derivedDataPath build/dd \
     -only-testing:ShephrdMobileUITests/BeforeAfterShotsUITests test >> "$OUT/base.log" 2>&1 \
   ; echo "before exit $?" | tee -a "$OUT/run.log")
}
rm -rf "$BWT"
fi
# The recording: the demo test alone, with the simulator's screen captured around it.
xcrun simctl io "$D" recordVideo --codec h264 --force "$OUT/inbox-demo.mp4" > /dev/null 2>&1 &
REC=$!
sleep 2
TEST_RUNNER_SHOTS_DIR="$OUT/shots" xcodebuild "${COMMON[@]}" test-without-building -only-testing:ShephrdMobileUITests/InboxModalUITests/testDemoOpenSwipeDismiss > "$OUT/demo-test.log" 2>&1
echo "demo exit $?" | tee -a "$OUT/run.log"
kill -INT $REC; wait $REC 2>/dev/null
# Everything else: the Inbox tests and the existing deck tests (and the "after" screenshots).
TEST_RUNNER_SHOTS_DIR="$OUT/shots" TEST_RUNNER_SHOTS_PREFIX=after xcodebuild "${COMMON[@]}" test-without-building \
  -skip-testing:ShephrdMobileUITests/InboxModalUITests/testDemoOpenSwipeDismiss -resultBundlePath "$OUT/tests.xcresult" > "$OUT/tests.log" 2>&1
TESTS=$?
echo "tests exit $TESTS" | tee -a "$OUT/run.log"
grep -E "Test Case .*(passed|failed)|error:|Executed" "$OUT/tests.log" | tail -40
if command -v ffmpeg >/dev/null; then
  ffmpeg -y -loglevel error -i "$OUT/inbox-demo.mp4" -vf "fps=12,scale=360:-1:flags=lanczos" "$OUT/inbox-demo.gif" || true
fi
ls -la "$OUT" "$OUT/shots"
exit $TESTS
