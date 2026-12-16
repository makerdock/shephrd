# Chat scroll trace (baseline)

Steady state of the real `ChatView` hosted in a `TestWindow`, sampled every ~8 ms (CSV per scenario next to this file).

## A. Following at the bottom, 600 rows, streaming 160 tokens at 40/s + a 40-token burst
- frames: 684; max |Δoffset| (raw): 299.00 pt
- max |Δoffset − ΔdocHeight| (a jump that is not growth being followed): 0.00 pt
- text-storage edits: 322, characters edited: 681318 (for 200 tokens)
- max gap-to-end: 0.00 pt; frames with gap > 1 pt: 0
- chatRows body evals: 162 for 200 tokens = 0.81 per token

## B. Reader scrolled up 2500 pt (paused), same stream
- paused offset max drift from its start: 0.00 pt; max |Δoffset| per frame: 0.00 pt
- chatRows body evals: 162 for 200 tokens = 0.81 per token

## C1. Send from the bottom (tokens streaming before and after)
- outside the send's first 0.7 s: max |Δoffset| 60.00 pt, max |Δoffset − ΔdocHeight| 0.00 pt
- during the send (0.7 s, intended scroll): max per-frame |Δoffset| 23.00 pt
- settled (>1.2 s after the send): max gap-to-end 0.00 pt, frames with gap > 1 pt: 0

## D. Approval card appears at 2.0 s and goes at 3.2 s mid-stream (Workspace agent)
- max |Δoffset − ΔdocHeight| overall: 0.00 pt (the 0.8 s after the card appears: 0.00 pt)
- max gap-to-end: 0.00 pt; frames with gap > 1 pt: 0
- chatRows body evals: 161 for 160 tokens + 2 card changes = 1.01 per token

## E. 24 rows appended one by one past the tail/lazy boundary (ChatWindow.tailRows = 16), 1500 pt viewport
- rows added: 24
- row-view comparisons (kept): 591
- rebuilt (new instance): 9
- dropped from the hierarchy (lazy): 93
- rebuilt per new row: 0.38
- max |Δoffset − ΔdocHeight|: 0.00 pt; max gap-to-end: 0.00 pt; frames with gap > 1 pt: 0

## Verdict (thresholds: jump ≤ 1 pt, gap ≤ 1 pt following, paused drift 0, ≤ 1 body eval/token, no row rebuilt)
- EXCEEDED: E: 9 rows rebuilt at the boundary

## What this harness can and cannot see
- Sees: the scroll view's clip offset, document height and gap to the end at each ~8 ms run-loop tick, so every offset write and height change SwiftUI/AppKit has applied between ticks; `chatRows` body evaluations (the `RenderProbe` in `ChatTranscriptRows`, the one view probed — row and text-view updates below it are not counted); which `ChatNSTextView` instances exist, to tell a rebuilt row from a kept one.
- Cannot see: the real display link. The window is transparent and off screen (`TestWindow`), so no frame is composited or shown; a flicker that only exists between layer commits (a one-frame blank, a half-drawn text layer, a cross-fade) is invisible. Two writes inside one run-loop turn (an offset set and set back before the tick) are also invisible. Wall-clock ticks are not vsync-aligned, and a slow layout pass drops samples (see frame counts and `t` in the CSVs). A number here that is clean does not prove the screen is calm; one that is not clean is real.
