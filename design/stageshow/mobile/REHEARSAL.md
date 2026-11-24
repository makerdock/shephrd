# Rehearsal: Shephrd for iPhone (redesign stills)

Gold: `phone-touch` (the kit `Phone` drawn at true points, dark app surface, iOS sizes) and `imessage` for chat
conventions. Kept: the kit Phone (status bar, island, home indicator from the kit, never drawn by hand), true-point layout.
Changed on purpose: this is a design target to port to SwiftUI, not a landing-page demo, so every screen is the whole phone
at exactly 1:1 (428px phone = 402pt screen + 13pt band) on a dark ground, filmed at 2x; no crop, no cursor, no motion.

Beats: none. Six stills (pairing, chat, chat-rich, todo, bar as a 3x close-up, add-sheet) plus light chat and todo.
Captured: `?screen=<name>` (and `&theme=light`) at 452 × 924, `--still --pad 0`; bar with `--zoom 12,735,428,189 --scale 3`.

## Film (`film.mjs --gate`, 2 frames each)

- pairing: `rehearsal passed`.
- chat, chat-rich, bar, todo, add-sheet: fail on `uneven padding` only, all on full-bleed iOS chrome, which the rule
  (written for cards) measures as a card:
  - `header.sm-head` (top 8 / bottom 12 against the side): the nav bar is 52pt with a 36pt button and the 16pt
    margins iOS uses; evening it out would add 18pt of chrome.
  - `nav.sm-bar` (top 10 against 44 at the side): the side is the centring of three 134pt tiles, not padding.
  - `div.sm-sheet` (top 5): the system grabber sits 5pt from the sheet's top edge.
  - `div.sm-app` bottom 3px (todo): the list runs under the bar because it scrolls.
  Looked at each frame again; all stand. Nothing was hidden or marked to clear them.
- Fixed from the film: `tight inset` on the Needs you footer (the text is now its own span inside the 16pt padding);
  `tight control` on add-sheet (the page under the sheet no longer draws the composer and bar the sheet covers); a 404
  (favicon).
- `clipped: near aligned` (composer text vs. the first bar tile, 13px apart): two separate components, a bar and a
  field, not lines in one card. Stands.
- `layout: … leaves -192px` (todo): the list overflows its scroll view on purpose; the bar covers the rest.

## Review (fresh-eye subagent, frames only)

1. Orphaned table rows under the header in chat-rich → added a scroll-edge fade (28pt top, 20pt bottom) to every scroll view.
2. Counts disagreed (card "3 Sessions need you" vs. the Todo badge 2) → card is now "2 need you · 1 to review", text matches.
3. Lime not the single accent → "Agent working" is now secondary ink (only waiting-on-you is amber), the pairing
   confirmation is lime. Status colours (amber, blue, violet, mint) stay: the brief asks for them distinct from the accent.
4. Monogram colours (moneta and capacitr-web share teal) → kept: the same six-hue hash as the bar; a collision is possible
   with six hues and is acceptable for a seam that real logos replace.
5. Title repeats the selected tile → kept (iOS-correct; the tile scrolls out of view on longer lists).
6. Light theme has no lime → by design: lime on ivory fails contrast, so `accent` is evergreen in light and lime becomes
   `onAccent`. The send button is grey because the field is empty (its disabled state).
7. Todo's last row cut by the bar → the scroll-edge fade.
8. Reopen pills compete with the primary button → kept as tinted 30pt capsules (a tappable target per row);
   "Open on my Mac" stays the only filled control.
9. Space above Pair on pairing → kept: the primary button is pinned to the bottom for reach.

## Assumptions

- Session reports in chat are recognised by their `[report]` / `[from …]` prefix and folded to a row.
- "Open Todo" in the rich card is phone-side navigation, not a new `UiNode`.
- Content (Session names, questions, PR numbers) is illustrative, not live data.

## Not checked

- Motion: no walkthrough was made (bar snap, page switch, Chat/Todo thumb slide, sheet presentation are specified in
  README.md but not filmed).
- Dynamic Type at accessibility sizes, long project names in the bar beyond one truncation, VoiceOver.
- Numeric contrast ratios (judged by eye on the stills).
- The compact (358px) design stageshow asks for: not relevant to a 1:1 device spec, not built.
- The stills render with the browser's system font (SF Pro on macOS) and Lucide glyphs standing in for SF Symbols.
