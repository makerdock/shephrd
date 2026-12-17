# C2 traces

`sample` of the Mac chat's xctest main thread in scenario C2 (`ChatScrollHangTests`: 600 rows, 3000 pt up, a reply streaming
at 40 tokens/s, then a send). Trimmed to the main thread's frames with 150 (before) / 40 (after) samples or more.

- `c2-before-main.sample.txt`: main at 6a8805bc. 5 s of 1 ms samples, all in one `GraphHost.flushTransactions` →
  `LazySubviewPlacements` / `LazyLayoutViewCache.updateItemPhases` / `AnimatableFrameAttribute`: the lazy stack's layout
  never settles. The run never returned (killed by the test's watchdog at 25–60 s).
- `c2-after-fix.sample.txt`: with the fix, 1.7 s into a healthy run; the run finishes in 4.5 s with a 20–500 ms slowest turn.
