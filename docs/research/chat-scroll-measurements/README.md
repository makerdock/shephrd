# Chat scroll trace: main vs main + #496 (2026-12-16)

`b0c/` = main (4cad67e0). `b1/` = main + #496 rebased (branch `fix/finish-496-text`). Both: `ChatScrollTraceTests` on NoMac, scenario C2 skipped
(`CHAT_TRACE_SKIP=C2`): on main it never finished (xctest main thread at 100% CPU for 11+ min after scenarios A, B, C1).
Off-screen trace; it cannot see compositor frames. See `summary.md` in each folder.
