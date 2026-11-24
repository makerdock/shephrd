# The redesign ported to `mobile/`

The token sheet is now `mobile/Sources/Theme.swift`, and the existing views are restyled in place. Behaviour, routes and
the LAN client (`LanClient`, `MobileStore`, `Connection`) are unchanged.

## Before and after

"Before" is the current app (`docs/mobile/`). "After" is the design target. No simulator screenshots were taken of the
ported app: the Mac was under heavy load, so the only check was one `xcodebuild build` (generic iOS Simulator), and it
passed.

| Screen | Before | Design target (ported) |
|---|---|---|
| Pairing | ![](../../../docs/mobile/1-pairing.png) | ![](stills/pairing.png) |
| Chat | ![](../../../docs/mobile/5-project-bar-chat.png) | ![](stills/chat.png) |
| Chat, rich UI | ![](../../../docs/mobile/4-chat.png) | ![](stills/chat-rich.png) |
| Todo | ![](../../../docs/mobile/8-todo.png) | ![](stills/todo.png) |
| Bar, scrolled to "+" | ![](../../../docs/mobile/16-bar-end.png) | ![](stills/bar.png) |
| "+" sheet | ![](../../../docs/mobile/10-add-sheet.png) | ![](stills/add-sheet.png) |

To take the "after" set later without touching the live server, run `fixture-server/` (127.0.0.1:4877) and pair a
simulator you have claimed with `shephrd-mobile://pair?url=http://127.0.0.1:4877&code=DEMO`.

## What was ported, and where the port departs from the stills

- **Tokens:** colours (light and dark), spacing, radii and hairlines are in `Theme`. `Palette` keeps its old names,
  mapped onto the new tokens, so code written against it (for example the plan-artifacts branch) picks up the palette.
- **Header and mode switch** (`ProjectsView.swift`): a centred title block with Live and the agent's status, a 36pt ⋯
  circle, and `ModeSwitch` with the needs-you badge. The sparkle status icon is gone.
- **Project bar:** 44pt icons, a lime ring with a 2pt gap, a 12pt amber dot, and six muted monogram hues.
- **Chat** (`ChatView.swift`): a byline with the mark, evergreen user bubbles with a tail corner, `ReportRow` for
  `[report]` and `[from …]` messages, the capsule composer, and restyled rich cards (StatusList rows with dot and pill,
  tables, callouts, PR pills, Session refs).
  - The stills show a report row as "**Name** ended a turn" with the Session's status dot. Report text varies (it can
    batch several facts), so the port shows the first line instead and expands to the full report on tap.
  - The rich card's "Open Todo" button is not ported: there is no button node in the rich UI catalog.
- **Todo** (`WorkspaceView.swift`): `NeedsYouCard`, inset groups with counts, `SessionRow` with a PR pill or branch, a
  progress meter and a chevron, and Closed folded to one row.
  - The state carries no question text, so the card quotes the Session's first blocked (or in-review) todo, and shows
    no quote when there is none.
- **"+" sheet:** a content-height detent (560pt, then large), Reopen capsules, a folder path field, and a full-width
  "Open on my Mac" primary button.
- **Pairing:** the app icon, a QR confirmation line, monospace values with the pinned lock, and Pair pinned to the
  bottom. Cancel is now labelled "Use a different link" and does the same thing as before.
- **Not done:**
  - The app stays dark-only (`preferredColorScheme(.dark)`), as before. The light tokens exist, but light mode is
    untested on a device.
  - No scroll-edge fade.
  - `SessionView`'s plan list keeps system rows on the themed background.

## Overlaps with other branches

- `feat/shephrd-logo-via-codex-d9b2`: `mac/Sources/Shephrd/Views/Components/ShephrdMark.swift` and its `project.yml`
  source entry are copied byte for byte, so both should merge cleanly. When that branch lands, its `PairView` hunk
  (`ShephrdMark` replacing the SF Symbol) conflicts with this branch's new pairing hero. Keep this side.
- `feat/plan-artifacts-in-mac-iphone-9ed1` (adding a Plans view to `mobile/`): the likely conflicts are `ProjectPage`
  in `ProjectsView.swift` (the header and `ModeSwitch` replaced the `Picker`; a third mode would be one more `segment`)
  and `STRUCTURE_MOBILE.md`. New views should use `Theme` and `.card()` rather than system colours.
