# iPhone app QA (November 2026)

A QA pass on the real Shephrd iPhone app, then fixes. Layout first, polish second.

- `before/`: the app as it shipped (main `fa4afcf`). `01`–`09` are from "Utkarsh's iPhone" (iOS 26), captured through
  iPhone Mirroring (`screencapture -l <window id>`). Mirroring types with the Mac's keyboard, so the phone's keyboard
  never shows there. `10-phone-chat-keyboard.png` is the user's own screenshot of the keyboard bug on the phone.
  `sim-*` are the same build on an iPhone 17 simulator, with the software keyboard on.
- `after/`: this branch on the iPhone 17 simulator (402 × 874 pt), paired to the fixture LAN server
  (`design/stageshow/mobile/fixture-server/`, demo data; never the real server).
- `mockup-*.png`: the target screens, as Stageshow stills. Their sources are in `mockups/` and reuse the redesign's parts
  and tokens from `design/stageshow/mobile/src`. Run them with:

  ```sh
  node ~/.claude/skills/stageshow/node_modules/vite/bin/vite.js docs/screens/mobile-qa/mockups \
    --config docs/screens/mobile-qa/mockups/vite.config.mjs --port 5198
  node ~/.claude/skills/stageshow/scripts/film.mjs "http://127.0.0.1:5198/?screen=project|overview|inbox" --still --pad 0 --out mockup-<screen>.png
  ```

- `pr27/`: the hands-on check of PR #27 (inline images in chat) on the same simulator.

## Problems found

| | Problem | Cause | Fix |
|---|---|---|---|
| L1 | The bottom project bar takes ~45% of every screen; every page gets ~350 pt. | `ProjectsHome` stacks the pager and `ProjectBar` in a `VStack`. The bar's horizontal `ScrollView` and its divider take any height they're offered, so the two split the spare height. | `ProjectBar` is `fixedSize(vertical:)`: as tall as its tiles. |
| L2 | An orange "cancelled" line sits under Chat / Todo / Artifacts on every project. | A `.task(id:)` load is cancelled when its page is swiped off the lazy pager. `loadChat` / `loadArtifacts` stored the cancellation in `store.error`, and nothing cleared it until the stream reconnected. | `MobileStore.fail(_:)` ignores cancellations (`CancellationError`, `URLError.cancelled`). |
| L3 | The project pages' ⋯ button has two rings. | iOS 26 draws a glass circle behind every toolbar item, and `ConnectionMenu` drew its own as well. | `ConnectionMenu(inToolbar: true)` lets the glass be the circle on iOS 26. The Overview's own header still draws one. |
| L4 | Needs-you rows have an empty 26 pt icon column and cut the reason to one line. | `InboxRow` indented everything under a kind-icon column. | The kind icon joins the header line, as on the Mac's card, and the reason gets two lines. |
| L5 | With the keyboard up on a project's Chat, the composer is under the keyboard (simulator), or the whole chat area is empty (phone). You type blind. | #9 sized the pages from a `GeometryReader`. It does shrink to the keyboard, but it still hands the keyboard down as a bottom safe area, and each page's `NavigationStack` (UIKit underneath) grows into its parent's safe area. Measured with the keyboard up: pager 477 pt + 335 pt keyboard inset; page 634 pt, ending at the home indicator; composer at y 794 with the keyboard's top at 538. The keyboard safe area never reaches the pages inside the horizontal `ScrollView`, in either arrangement. | The pager ignores the keyboard. `ProjectsHome` reads the keyboard's top edge from `keyboardWillShow` / `WillChangeFrame` and gives each page's root view (and a pushed `SessionView`) the overlap as `safeAreaPadding(.bottom:)`, inside the stack. The composer's `safeAreaInset(edge: .bottom)` then sits right on the keyboard (y 493, keyboard at 538), and the latest messages stay above it. |

## Not covered

- There is no test target for the iPhone app, and the layout depends on the keyboard and the window, so these fixes
  have no automated regression test. They were checked on the simulator: keyboard up on the Chat composer, the
  Needs-you Reply, the add-project sheet and the Pair form; page swipes; the bar at rest and while typing.
