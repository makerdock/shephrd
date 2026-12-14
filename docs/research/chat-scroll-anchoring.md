# Chat scroll anchoring: research and policy (fleet `chat-scroll-calm`, T2)

Docs-only. No code changed. Every external claim has a URL. `[unverified]` marks a claim I could only
find second-hand, from a search summary, or in a user report that Apple has not confirmed. `[measured]`
marks a number already recorded in this repo's own comments (not re-measured here). Apple doc pages for
`ScrollAnchorRole` and the HIG Motion page returned no body text to my fetcher, so their wording is
cited from secondary summaries and marked.

## 0. What the code does today

Read: `mac/Sources/Shephrd/Views/Chat/ChatView.swift` (`ChatTranscriptRows`, `opensAtBottom`),
`Views/Components/ScrollBottom.swift`, `Views/Chat/ChatTextView.swift`.

- Rows: `ScrollView > VStack { LazyVStack(older rows) ; VStack(last 16 rows + cards + 1pt sentinel) }`.
  The tail is non-lazy on purpose, because the lazy stack's estimate of its own end was wrong
  (comment: 40,000pt estimated against 27,000 real) [measured].
- `opensAtBottom()`: `defaultScrollAnchor(.bottom, for: .initialOffset)` and `(.bottom, for: .alignment)`.
  It deliberately leaves out `.sizeChanges`, because that role kept the distance to the end while a
  reply streamed and slid the text you were reading (+187pt in one update) [measured].
- `followsScrollBottom` (ScrollBottom.swift): while `following`, adds `defaultScrollAnchor(.bottom, for: .sizeChanges)`,
  and `nil` while paused. `onScrollPhaseChange` and `onScrollGeometryChange` feed `ScrollBottomState`. A wheel monitor
  covers wheels that report no phase.
- Jumps: `ScrollViewProxy.scrollTo(endId)` through `PinToEnd` (deferred a turn, streak-capped at 4),
  animated 0.32s only when near the end. Prepends use `scrollTo(oldFirstId, anchor: .top)` on the next runloop.
- Text: `ChatTextView` is an `NSViewRepresentable` over a TextKit 1 `NSTextView` (`usingTextLayoutManager: false`).
  `updateNSView` calls `textStorage.setAttributedString(s)` whenever the string differs, and `sizeThatFits`
  measures on a scratch stack.

So today **three things can move the offset**: the `.sizeChanges` anchor, `proxy.scrollTo` pins, and the
prepend fix-up. The code comments record the SwiftUI-vs-lazy-stack fights this caused (offset flipping
between anchor and pin; a pin loop that hung `SideChatMountTests`).

## 1. SwiftUI / AppKit mechanics

### 1.1 `defaultScrollAnchor(_:for:)` semantics (macOS 15 / iOS 18)

- Apple's API listing: `defaultScrollAnchor(_:)` is iOS 17; `defaultScrollAnchor(_:for:)` is iOS 18 and takes a
  `ScrollAnchorRole`: `.initialOffset` ("where a scroll view should initially position content"),
  `.sizeChanges` ("how a scroll view should adjust its content offset when its content or container size
  changes"), `.alignment` ("how to align content smaller than the container"). Source:
  https://useyourloaf.com/blog/swiftui-default-scroll-anchor/ and the Apple scroll-views index
  https://developer.apple.com/documentation/swiftui/scroll-views (the role page itself,
  https://developer.apple.com/documentation/swiftui/scrollanchorrole, did not render for my fetcher).
- Observed behaviour (a third-party reimplementation PR's probe notes, **not Apple**) `[unverified]`:
  `.initialOffset` starts at the end and follows appends until the user scrolls away, then never re-engages;
  `.sizeChanges` has no initial offset, follows only while at the end, and re-engages; a role's own anchor beats the
  all-roles one. https://github.com/mburger89/MetalUI/pull/221
- Consistent with this repo's measurements: `.sizeChanges` set to `.bottom` holds the distance to the
  bottom edge when the content grows, so a reader scrolled up gets slid (alexec/Agents #2169 reports the same
  and fixes it by making the anchor conditional: https://github.com/alexec/Agents/issues/2169 `[unverified]`, user report).
- `.sizeChanges` does **not** preserve position for content inserted above: reports say it re-applies the bottom anchor on a
  prepend and snaps to the newest message, and `scrollTo(previousTopId, anchor: .top)` is the workaround
  (Apple Forums search summary; https://developer.apple.com/forums/tags/swiftui/ `[unverified]`; dray PR #1424
  https://github.com/monorepo-labs/dray/pull/1424 says the same: "only holds a view already at the end").
- Conditional anchor pattern (bottom for `.sizeChanges` only while following, `nil` while paused, `.alignment`
  left at `.bottom`, phase-tracked intent): https://www.theswift.dev/posts/let-readers-pause-auto-scrolling-in-swiftui-chat/ `[unverified]`
  (summary only). This is what the repo already does.
- Toggling the modifier between `.bottom` and `nil` is a layout input. A flip from `nil` to `.bottom` while content is
  mid-growth is when I'd expect a visible snap; no source tests this. `[unverified: hypothesis]`

### 1.2 `ScrollPosition` (macOS 15) vs `scrollPosition(id:)` vs `ScrollViewReader`

- `ScrollPosition` holds an id, an edge or a point. Docs: "SwiftUI will attempt to keep that position stable.
  For an edge, that means keeping a top aligned scroll view scrolled to the top if the content size changes. For a point,
  SwiftUI won't attempt to keep that exact offset... nor will it update to a new offset when that changes."
  Quoted in https://developer.apple.com/forums/thread/761014 (page body fetched; the quote is the poster's
  citation of the doc). Implication: `ScrollPosition(edge: .bottom)` is **not** a documented "stay pinned
  to the bottom as content grows" tool; for a top-aligned view it holds the top.
- `position.edge`, `.point`, `.x`, `.y` reflect only values set programmatically and go `nil` once the user
  interacts; `viewID` needs `.scrollTargetLayout()` or explicit `.id` and the id type declared.
  https://nilcoalescing.com/blog/ModernSwiftUIAPIsForProgrammaticScrolling/
- It states `ScrollViewReader` "remains the only native option for programmatic scrolling in lists" (same
  article), i.e. `List` still needs the proxy; `ScrollPosition` works on `ScrollView` only.
- Apple, WWDC26 "Dive into lazy stacks and scrolling with SwiftUI" (session 321),
  https://developer.apple.com/videos/play/wwdc2026/321/ (transcript fetched):
  - "Since a LazyVStack doesn't load all of its views, the height of the subviews that are off-screen are
    estimated... based on the average size of views that have been placed before, and the estimated number of
    remaining subviews." "...it can change during scrolling as the lazy stack learns more about the layout."
  - "Programmatic scrolling works in lazy stacks, even if the target view isn't on screen... requires the lazy
    stack to estimate its position. In an animated scroll, the lazy stack updates this estimated position on every frame."
  - Scrolling to an id "is most performant if each view in your ForEach always resolves to one single subview",
    so the stack can find the id without constructing views; "Scrolling to a subview near the end is also more
    performant."
  - "...avoid using the absolute content size or content offset with lazy stacks, since these are estimated and
    unstable"; prefer relative visibility (`onScrollTargetVisibilityChange`).
  - "...don't change the layout of subviews of lazy stacks after they appear, as that can push the lazy stack
    out of the targeted scroll position."
  - Lazy stack and scroll view keep the topmost visible subview anchored when estimates update (orientation
    example), so "the relative position of the visible subviews... doesn't change". This is Apple stating that
    estimate corrections are meant to be compensated.
  - Not covered by the session: `defaultScrollAnchor`, chat-style bottom-pinned lists.
- `scrollPosition(id:)` hang cost: this repo measured SwiftUI re-resolving a held id against the whole `ForEach` on every
  layout pass (~1s hangs) [measured; ChatView.swift comment on `endId`]. Apple's "one subview per ForEach element" advice
  is the documented mitigation for id lookup cost (WWDC26 321 above); I found no Apple statement of the
  per-pass resolution cost itself. `[unverified]`
- Nested lazy stacks: one report has a LazyVStack inside a LazyVStack inflating content height 2,290 → 52,228pt, with
  the read-back offset disagreeing with the value set, fixed by one flat lazy stack. https://github.com/jizhi0v0/duo-updater/pull/1285 `[unverified]` (our
  LazyVStack is a sibling of the tail VStack, not nested, but the same estimate-vs-real mismatch is what we measured).
- Forum reports: `LazyVStack` + `defaultScrollAnchor` + many rows leaves a blank window until you scroll
  (https://developer.apple.com/forums/thread/741406 `[unverified]`, search summary); `ScrollViewReader` ignoring `safeAreaInset` on
  macOS (https://developer.apple.com/forums/thread/698724 `[unverified]`); variable-height rows jumping on iOS 26
  (https://developer.apple.com/forums/thread/805306 `[unverified]`). Our "blank under an estimate that shrank" symptom matches the first.

### 1.3 `onScrollGeometryChange`, `onScrollPhaseChange`

- Both are iOS 18 / macOS 15. Phase values used here: `.interacting`, `.decelerating`, `.tracking`
  (used in ScrollBottom.swift, compiles today). Apple's lazy-stack guidance above says content offset and
  content size are estimates under a lazy stack, so a geometry action that compares sizes is reading
  estimates; `ScrollBottomState.jumped` already guards for that [measured: −538pt offset while content grew 11k].
- Reading `@State` in a geometry action at high frequency re-runs bodies. A SwiftUI animation guide advises render effects
  (`offset`, `opacity`, `scaleEffect`) instead of writing scroll offsets into `@State`:
  https://swiftpieces.com/docs/guides/swiftui-animations `[unverified]` (search summary).

### 1.4 `ScrollView + LazyVStack` vs `List`

- A search-summarised guide says that if a streaming `ScrollView` + `LazyVStack` struggles, `List` is the
  fallback: https://shipswift.app/guides/swiftui-chat-ui `[unverified]`. I found no measurement. On macOS `List` is
  backed by `NSTableView`; I did not verify its offset-preserving behavior with variable height rows. `[unverified]`

### 1.5 One layout per frame, no implicit animation

- Streaming updates should reach SwiftUI at most once per frame. Third-party guides throttle the scroll to a few
  times a second plus one scroll at stream end (shipswift link above, `[unverified]`). A streamed message
  must keep a **stable id**, else each update is a new row and flickers (same link, `[unverified]`). This repo already keeps the id
  stable (comment at `.motion(value:)`).
- Implicit animations on AppKit-owned geometry: Core Animation implicitly animates layer property changes; wrapping
  the change in a `CATransaction` with `setDisableActions(true)` suppresses it
  (https://developer.apple.com/library/mac/documentation/cocoa/conceptual/CoreAnimation_guide/ReactingtoLayerChanges/ReactingtoLayerChanges.html).
  For layer-backed `NSView`s, AppKit syncs layer geometry to view geometry and that sync can animate; the cocoa-dev
  thread says wrap the geometry fix-up in a disabled-actions transaction, and reports that wrapping
  `resizeWithOldSuperviewSize:` alone still jumped: https://groups.google.com/g/cocoa-dev/c/s16vvtINGn8 `[unverified]` (list post, old).
  The note that disabled actions "only applies to the next run loop" is from WWDC11 notes
  (https://wwdcnotes.com/documentation/wwdc11-421-core-animation-essentials/ `[unverified]`).
- SwiftUI side: an ancestor `withAnimation`/`.animation(value:)` animates every layout-affecting value it
  covers, including a stack's height. This repo hit exactly that (a new row animated the stack height and the scroll
  to the end ran against the old height: ChatView.swift comment on `row`).

### 1.6 `NSTextView`: append vs `setAttributedString`, TextKit 2

- Replacing the whole text storage per token is the costly path: "rebuilding the whole attributed string and replacing
  NSTextStorage on each token turns quadratic"; TextKit re-lays out the document, the scroll position jumps, the caret
  flickers. The fix described is one `replaceCharacters` over the changed suffix with the rest cached:
  https://dev.to/stephencolor/streaming-markdown-in-uikit-what-one-token-should-actually-cost-4p0l (UITextView article,
  vendor-less blog, benchmark by the author) `[unverified]`.
- TextKit 1 `appendAttributedString:` was reported to invalidate layout for the whole view; use edits on the storage
  between `beginEditing`/`endEditing`: https://cocoadev.github.io/FastWritesToNSTextView/ `[unverified]` (old, pre-TextKit 2).
- Lazy layout: Apple DTS says TextKit 2 lays out lazily, only what is about to be presented, and `NSTextLayoutManager.ensureLayout(for:)`
  can pre-layout a range (https://developer.apple.com/forums/thread/775509 `[unverified]`, forum summary). NSTextView does not
  use TextKit 2 by default; accessing `layoutManager` falls back to TextKit 1 permanently
  (https://developer.apple.com/videos/play/wwdc2021/10061/, "Meet TextKit 2", summarised, `[unverified]` in detail).
  Rendering-attribute invalidation in an `NSViewRepresentable` is reported unreliable:
  https://developer.apple.com/forums/thread/817471 `[unverified]`.
- No source I found benchmarks NSTextView append vs `setAttributedString` under TextKit 2. A real measurement is open work (see §5).
- Our text view: TextKit 1, `setAttributedString` on every changed string, and a `sizeThatFits` that re-measures on a scratch stack.
  Per token that is a full re-layout of that message **and** a height change that SwiftUI propagates up the stack.

## 2. How other chat UIs anchor while streaming

I could not verify the internals of ChatGPT for Mac, Claude Desktop, Cursor, Slack or Linear. They are closed; no
engineering post turned up. Only behaviour descriptions from issue trackers and guides:

- Common pattern (web and desktop): auto-scroll only while near the bottom; scrolling up pauses it; a
  floating ↓ button shows only while paused and re-engages on click; scrolling back near the bottom also re-engages. Sources
  are GitHub issues and a UX write-up naming ChatGPT/Claude/Discord/Slack as implementing a three-state anchored /
  drifted / jumped-back model `[unverified]`: https://thepromptbench.com/ai-product-ux/streaming-ui-patterns-that-dont-break/ ,
  https://github.com/nesquena/hermes-webui/issues/677 , https://github.com/openclaw/openclaw/issues/37500 .
- Specific numbers from those issues (not canonical): "near bottom" 32px, ~100–150px (450px "too generous"); release on any
  upward scroll of 1px; hysteresis (paused beyond 50px, resume within ~5px and user-initiated); follow growth with instant
  positioning, not a smooth-scroll queue. All `[unverified]` (issue text). This repo: pause on any hand scroll up, resume within 60pt.
- A reported ChatGPT macOS app regression: the unified app lacks the floating scroll-to-bottom button
  (https://github.com/openai/codex/issues/33768 `[unverified]`, user report). Confirms ↓ is expected UI.
- Slack-style thread UI write-up: new message at bottom → smooth scroll if at bottom, else a "New messages" pill; keep the
  anchor when prepending history: https://www.techinterview.org/post/3233475318/frontend-system-design-slack-message-thread-ui/ `[unverified]` (interview-prep, not Slack).
- Common bug: every arriving message sets `stickToBottom = true`, re-arming auto-scroll and discarding the reader's intent
  (https://github.com/myggiz/skattr/issues/245 `[unverified]`). Our `onChange(of: messages.last?.id)` gates on role and `following`, which avoids it.
- **Web `overflow-anchor`** (spec, fetched): scroll anchoring picks an anchor node near the top of the visible region and adjusts the
  offset when it moves; `overflow-anchor: none` excludes a subtree; suppression triggers include position/margin/padding/size/`transform` changes on the anchor or
  ancestors, and a scroll offset of zero. https://drafts.csswg.org/css-scroll-anchoring-1/ . Pin-to-bottom recipe: `overflow-anchor: none` on content and `auto` on one 1px
  bottom element, which only anchors while in view (CSS-Tricks https://css-tricks.com/books/greatest-css-tricks/pin-scrolling-to-bottom/ and
  GitLab DuoChat commit https://gitlab.com/gitlab-org/gitlab-ui/commit/647442a497987618f603ff7dc81e734ce7508511 `[unverified]` details). Firefox nudges
  `scrollTop` up when the tail grows under a pinned reader: https://github.com/kirodotdev/KiroCrew/pull/19621 `[unverified]`. A declarative end-anchor is only a
  CSSWG proposal: https://github.com/w3c/csswg-drafts/issues/14598 . Lesson for us: browsers anchor to the *visible content*, not to the bottom, so a reader
  stays put when content changes above; the bottom is a special opt-in. Ours is inverted (bottom anchor on, reading anchor missing).
- Open source JS: `use-stick-to-bottom` (bolt.new) uses a `ResizeObserver` on content, springs `scrollTop` toward the bottom only while stuck, escapes on user scroll
  up, and tells its own scroll events from the user's with a resize-difference marker (https://github.com/stackblitz-labs/use-stick-to-bottom ; internals from
  PR threads, `[unverified]`: https://github.com/stackblitz-labs/use-stick-to-bottom/pull/43). Its README claims "velocity-based spring animations", not fixed easing.
- Native macOS terminal analogue: cmux PR keeps manual scrollback while output streams by observing the clip view's
  `boundsDidChangeNotification`, computing `docHeight − originY − visibleHeight`, and skipping the programmatic scroll when the user has scrolled away
  (https://github.com/manaflow-ai/cmux/pull/1849 `[unverified]`).

## 3. Apple guidance on motion and scrolling

- HIG Motion (page body did not load for my fetcher; wording from search summaries `[unverified]` in detail): make motion optional; do not add motion to
  frequent interactions because the system already supplies subtle animation; with Reduce Motion minimize or remove animation.
  https://developers.apple.com/design/human-interface-guidelines/foundations/motion . HIG accessibility: with Reduce Motion, reduce automatic and
  repetitive animation, replace spatial transitions with fades, avoid animating blurs
  (https://developer.apple.com/design/human-interface-guidelines/accessibility/overview/appearance-effects/ `[unverified]`).
  SwiftUI exposes `accessibilityReduceMotion`; the repo already reads `accessibilityDisplayShouldReduceMotion` in `toEnd`.
- A token update is the highest-frequency event in the app. Apple's own statement "avoid adding motion to interactions that happen often"
  therefore applies to anything that animates because a token arrived: **tokens never animate layout or scroll.** Discrete events (a new row, a card)
  may fade; the row fades via `FreshRow` (opacity), not a height change.
- WWDC23 "Explore SwiftUI animation" covers transactions and what SwiftUI animates: only a summary was reachable, scroll content is in "Beyond scroll views"
  (https://useyourloaf.com/blog/wwdc-2023-viewing-guide/ `[unverified]`). Takeaway used here: animation applies to every layout-affecting value in the transaction,
  so scope `withAnimation` to opacity/offset render effects, never to something that resizes the stack.
- `apple-design` / `animation-performance` skills are web-oriented; used as principles only (animate composited properties, not layout; interruptibility).

## 4. Gap analysis: this codebase vs what the sources imply

| Observation | Source | Consequence here |
|---|---|---|
| Offset is written by three actors | repo comments | fights (flip, loop); need one owner |
| `.sizeChanges` bottom anchor holds distance-to-bottom, not "stay at reading line" | repo [measured]; Agents #2169 | correct to disable when paused, but then **nothing** holds a reader's place when content above/below changes |
| Prepend fix-up is `scrollTo(id, .top)` on the next runloop | repo; dray #1424, forum summary | one frame of wrong offset is possible (flicker) |
| Lazy stack offsets/sizes are estimates | WWDC26 321 | do not drive logic from absolute offset; sentinel position is the only reliable read (already so) |
| Per-token `setAttributedString` + height change | dev.to, CocoaDev `[unverified]` | one full re-layout and one stack relayout per token |
| Animated `scrollTo` runs per-frame estimate updates | WWDC26 321 | animate only when the target is near; already so |

## 5. Recommended policy for this codebase

Principle: **one owner of the offset, which acts only on a measured fact (at bottom / not), and nothing per token that changes layout.**

1. **Pin only when at bottom.** `following` is the single flag (already: any hand scroll up pauses, within 60pt resumes, ↓ / own send resumes). Keep
   `.sizeChanges = .bottom` only while following. Never let a token, card, or "work" row change set `following`; never call a jump from an
   `onChange` that does not check it (current `onChange(of: messages.last?.id)` is correct; keep the `slack: 120` gate but make it equal `followSlack` to avoid two
   thresholds).
2. **Stable offset while reading.** While paused there is no anchor today, so an insert **above** the viewport (an older page, a row re-laid out above,
   a tool card that finishes and changes height) moves what you are reading. Decide per case: (a) prepends: record the first visible row id and its
   offset before the insert, and restore it in the same layout pass using `ScrollPosition`/`scrollTo(id, anchor:.top)` (macOS 15 `ScrollPosition.scrollTo(id:)` is supported with lazy stacks per WWDC26 321; use one view per
   `ForEach` element, which we have); (b) height changes of already-rendered rows: forbid layout changes after appear for lazy rows (Apple's own advice), i.e. reserve a card's final height or animate only opacity.
3. **No relayout per token.** Coalesce streamed text on a display-link/`CADisplayLink`-equivalent (`NSView.displayLink` on macOS 14+ `[unverified: not fetched]`) or a ~16ms timer into one store write per frame; target ≤60 body re-evaluations/s per streaming message, independent of token rate. The streaming row (id stable) is the only row whose body re-runs; `ChatTranscriptRows` already `.equatable()` so other panes do not rebuild.
4. **Single offset owner.** Remove `PinToEnd` + `scrollTo` as a second writer *while following*: keep the bottom anchor as the only writer during streaming; use `scrollTo(endId)` only for discrete jumps (open, own send, ↓, focus) and set `following` first. Collapse the post-jump 3×300ms retry into one condition-triggered settle (sentinel off end and layout stable), because the retries are a symptom of two writers. Under a streak cap (existing) keep the guard; add a counter in `RenderProbe` so a regression shows.
5. **Lazy / tail identity boundary.** The boundary moves by one row as rows are added: row 17 from the end changes parent (tail VStack → LazyVStack) and gets a new identity, so it is torn down and rebuilt exactly where the reader is looking when scrolled up near the tail, and the lazy stack's average-height estimate shifts. Options, in order of preference: (i) make the boundary **sticky**: promote rows into the lazy section only when `following` is true and the viewport is at the end, or in batches (e.g. every 8 rows) so it moves rarely and never while a row near it is on screen; (ii) a single flat `LazyVStack` (what the duo-updater PR concluded) with the sentinel as the last child, relying on `scrollTo` to the end near the end being "more performant" per WWDC26 321 and on the end-estimate fix we need to re-measure on macOS 15/26. I recommend (i) first because (ii) re-opens the blank-end bug we measured.
6. **Per-token `setAttributedString`.** Stop replacing the whole storage. Keep the previous string; when the new one has the old as a prefix and the attributes of the old range are unchanged, `beginEditing; replaceCharacters(in: oldRange.upperBound..., with: suffix); endEditing`. When not a pure append (markdown re-parse changed earlier runs), fall back to `setAttributedString`, and only at stream end. Pair with coalescing (3), so it is one edit per frame, and with `sizeThatFits` caching the width-keyed measure of the unchanged prefix. Measure first (see risks): a CATransaction-disabled-actions wrapper around the edit only matters if the text view is layer-backed with an animating frame.
7. **No implicit animation on layout.** Wrap programmatic NSView frame changes (if the fallback below is taken) in `CATransaction.setDisableActions(true)`. In SwiftUI keep `.motion(value:)` scoped to discrete values (already) and add `.transaction { $0.animation = nil }` on the streaming row's height path.
8. **Reduce Motion.** Keep skipping the 0.32s glide when reduced (already), and make the `FreshRow` fade a no-op under Reduce Motion too. `[needs verification in code; not read]`

### SwiftUI limits that could force an `NSScrollView` fallback

Evidence for each, strongest first:
1. **No SwiftUI API to say "hold the visible reading line when content changes above/below, bottom-pin only if at bottom".** `.sizeChanges` is a distance-from-anchor-edge rule (our [measured] +187pt slide; Agents #2169), and it does not hold a prepend (forum summary `[unverified]`). We would have to hand-restore with ids.
2. **Lazy stack content size and offset are estimates** and change while scrolling (Apple, WWDC26 321). `ScrollPosition(edge: .bottom)` is documented to hold the *top* of a top-aligned view when content size changes (forum 761014 quoting docs).
3. **Held ids cost a full `ForEach` resolve per layout pass** (our ~1s hangs [measured]); the id-free alternatives (`scrollTo` after layout) are what produced the two-writer fights.
4. `ScrollViewReader`/`scrollTo` lands short when row heights vary: user reports on iOS 26/27 `[unverified]` (forums 805306 and the SwiftUI tag page).
5. Per-token height change must propagate through SwiftUI layout of the whole stack; AppKit can resize one document-view subview and keep the clip view's `bounds.origin` untouched.

An `NSScrollView` + `NSTableView` (or a flipped custom document view with manual row frames) gives: exact `clipView.bounds`, a documented way to read "distance from bottom"
(`docHeight − originY − visibleHeight`, per cmux PR above and Apple's NSScrollView Guide: https://developer.apple.com/library/mac/documentation/cocoa/Conceptual/NSScrollViewGuide/Articles/Scrolling.html for flipped-doc math), known row heights (no estimate), and one place (`scroll(to:)` inside a `CATransaction` with actions disabled) that writes the offset.
**Threshold to switch:** if after items 1–6 a recorded repro still shows (a) reader displacement > 1pt during streaming while paused, or (b) end-of-chat offset not on the sentinel after 2 layout passes, or
(c) a main-thread hang > 250ms from lazy re-estimation (`RenderProbe`/hang report), take the fallback for the Mac only. Cost: row views become `NSHostingView`s (selection across rows, `ChatTextView` sizing and accessibility need redoing); the phone keeps SwiftUI (`ScrollBottom.swift` is shared with iOS).

### Risks

- Most of §1.2–1.6 is secondary or user-reported; only the WWDC26 321 transcript and the Apple Core Animation guide were read at the source. Reproduce each behavioural claim in a test before relying on it.
- No benchmark exists for TextKit 1 vs 2 incremental append on current macOS; our TextKit 1 + `setAttributedString` choice might not be the dominant cost (SwiftUI relayout may be). Profile (Instruments: SwiftUI + Time Profiler) before rewriting the text view.
- Promoting rows to the lazy section in batches (item 5) changes the tail size from 16 to 16–23 rows; non-lazy cost rises by that count.
- Prepend restore in the same pass depends on `scrollTo` landing correctly in lazy stacks, the thing item 4 of the fallback list doubts.
- Coalescing delays the first paint of a token by up to one frame: invisible, but makes tests that assert on immediate text need `await` on the frame.
- CATransaction notes are from 2011–2013 docs and a list post; behaviour on macOS 15+ layer-backed `NSHostingView` unverified.
- Web patterns (`overflow-anchor`, ResizeObserver) are principles only; AppKit has no equivalent automatic reading-line anchoring.

## Source index

Apple: https://developer.apple.com/videos/play/wwdc2026/321/ · https://developer.apple.com/documentation/swiftui/scroll-views · https://developer.apple.com/forums/thread/761014 · https://developer.apple.com/library/mac/documentation/cocoa/conceptual/CoreAnimation_guide/ReactingtoLayerChanges/ReactingtoLayerChanges.html · https://developer.apple.com/library/mac/documentation/cocoa/Conceptual/NSScrollViewGuide/Articles/Scrolling.html · https://developers.apple.com/design/human-interface-guidelines/foundations/motion
Web/spec: https://drafts.csswg.org/css-scroll-anchoring-1/ · https://github.com/w3c/csswg-drafts/issues/14598
Blogs/PRs/issues: linked inline above.
