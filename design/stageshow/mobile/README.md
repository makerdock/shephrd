# Shephrd for iPhone: redesign

The design target for the next pass on `mobile/` (SwiftUI). It is built as stageshow faux UI (React and plain CSS inside the
kit's iPhone 17 Pro frame, 402 × 874pt, drawn 1:1 and filmed at 2x), so every size below is an iOS point. The information
architecture is unchanged: Pair → project pages (one per Workspace) with Chat / Todo, the bottom project bar, the "+" sheet.
Everything here can be built with stock SwiftUI: no blur effects beyond `.bar` material, no custom shaders, no images other
than the existing app mark.

## Stills

| Screen | Dark (main set) | Light |
|---|---|---|
| Pairing | `stills/pairing.png` | |
| Chat | `stills/chat.png` | `stills/light/chat.png` |
| Chat with rich UI | `stills/chat-rich.png` | |
| Todo | `stills/todo.png` | `stills/light/todo.png` |
| Project bar (3x close-up, scrolled to the end) | `stills/bar.png` | |
| "+" sheet | `stills/add-sheet.png` | |

No walkthrough animation was made (see `REHEARSAL.md`).

## Running it

Nothing is installed in this repo. The dev server borrows the stageshow skill's kit and `node_modules` by path
(`vite.config.mjs`; set `STAGESHOW` if the skill lives elsewhere than `~/.claude/skills/stageshow`):

```sh
node ~/.claude/skills/stageshow/node_modules/vite/bin/vite.js design/stageshow/mobile \
  --config design/stageshow/mobile/vite.config.mjs --port 5199
# http://127.0.0.1:5199/?screen=pairing|chat|chat-rich|todo|bar|add-sheet[&theme=light]
node ~/.claude/skills/stageshow/scripts/film.mjs "http://127.0.0.1:5199/?screen=todo" --still --pad 0 --out stills/todo.png
node ~/.claude/skills/stageshow/scripts/film.mjs "http://127.0.0.1:5199/?screen=bar" --still --zoom 12,735,428,189 --scale 3 --out stills/bar.png
```

`src/index.tsx` imports the kit as `kit` (aliased in `vite.config.mjs` to `<skill>/kit/index.ts`); only `Stage` and `Phone`
come from it. `src/parts.tsx` holds the shared components, `src/screens.tsx` the six screens, `src/mobile.css` the tokens
and styles. Vite's dependency cache goes to the OS temp dir, not the repo.

## Design decisions, screen by screen

### 1. Pairing (`pairing.png`, was `docs/mobile/1-pairing.png`)

- **The mark leads.** The real app icon (evergreen tile, ivory crook, lime dots) at 84pt, then one title, "Pair with your
  Mac", and one line on what pairing means. The old screen opened on a bare "Shephrd" large title and a blue SF glyph.
- **The QR state is the happy path.** A lime "Pairing link read from the QR code" confirms the link was read; the three
  values sit in one grouped card with the right column in monospace, the code letter-spaced so it can be checked against
  the Mac, and the certificate marked with a lock in the ok colour (it is pinned).
- **One primary action,** a 52pt full-width lime "Pair" pinned to the bottom (thumb reach), with "Scan a different code"
  as a plain text button under it. The old Pair/Cancel pair of list rows read as settings, not as the action.
- **The security promise is said once,** in a footnote under "This phone": pinned connection; the phone reads and messages
  the Workspace agent; closing, merging and spawning stay on the Mac. The Mac's menu path moves to a quiet last line.

### 2. Chat (`chat.png`, was `4-chat.png` / `5-project-bar-chat.png`)

- **Header: one centred title block.** Project name (headline) over a caption line "● Live · Agent working". The agent
  status is secondary ink while it works and turns amber only when it waits on you (`chat-rich.png`). This replaces three separate toolbar items (Live pill, title, ⋯ + agent sparkle). The sparkle
  glyph is gone (it was the agent status icon and read as generic AI decoration). The ⋯ menu stays at top-right as a 36pt
  filled circle.
- **Segmented control carries a count badge,** "Todo" + an amber `2` when Sessions need you, otherwise a neutral open
  count. "Todo · 2" in the old one did not say whether the 2 was urgent.
- **Agent replies are not bubbles.** They run full width as text (callout 16/22) under a byline (the mark at 20pt,
  "Workspace agent", time). User messages are evergreen bubbles on the right with a 6pt tail corner. This is the biggest
  readability change: the old full-width blue blocks made a long agent answer a wall of saturated colour.
- **Session reports fold to one row.** `[report] Session "…" ended a turn (…)` messages become a 36pt row: a turn-arrow
  glyph, the Session's status dot, "**Realtime news source** ended a turn", time. Tapping opens the Session. (Detect by the
  `[report]` / `[from …]` prefix the server already writes; the full text stays one tap away.)
- **References are chips and rows,** not inline text: a PR as a pill in the merged colour, a Session as a 44pt row with
  its dot, name, status word and chevron.
- **Composer:** a 44pt capsule with the send button inside it (36pt circle); grey and disabled when empty, lime with an
  evergreen arrow when there is text (see `bar.png`).

### 3. Chat with rich UI (`chat-rich.png`)

- **RichCard** is one rounded surface (16pt radius, hairline stroke) with a header (headline title + footnote subtitle),
  body rows separated by hairlines, and an optional footer of buttons. It renders the existing `UiNode` kinds; nothing new
  goes on the wire.
- The "waiting on you" card is `Card > StatusList` of `SessionRef`s: dot, Session name (subheadline semibold), the ask
  (footnote secondary), and a status pill (Question / Review / Blocked). **"Open Todo" is the phone's own navigation**
  (switch this project to Todo), not a server action, so it needs no new node and no LAN route.
- The plan card is `Card > Table`: a 30pt caption header row, 44pt rows, worker ids in monospace, status as pills.
  Status pills use the same colours as the Todo dots everywhere.

### 4. Todo (`todo.png`, was `8-todo.png`)

- **"Needs you" is a card of its own,** tinted amber (9% over surface, 28% amber stroke), above the list: a count badge,
  then each Session with its question quoted in full, its branch and how long it has waited. A footer says how to answer
  ("Answer in Chat: the Workspace agent passes it on"), since the phone can't type into a Session.
- **The other groups are inset-grouped lists** with a section header and a count: Working, Ready for review, Idle. Done
  collapses to one disclosure row with a count. Order is unchanged from `WorkspaceView.groups`.
- **SessionRow**: 8pt status dot (working adds a soft 3pt halo, the only "live" cue, no animation needed), name (callout
  medium), branch in caption monospace, a 32pt progress bar with `3/5` for the plan's todos, a PR pill when there is one,
  and a chevron. The old row was name only.
- The empty black void under one row in the old screen is gone; when a project has few Sessions the list is simply
  shorter on the same `bg`.

### 5. Project bar (`bar.png`, was `14-bar-three.png`…`16-bar-end.png`)

- **Unchanged mechanics:** exactly three tiles to the width (134pt each), snapping, selected one scrolled to the centre,
  "+" as the last tile.
- **Selection is a 2pt lime ring, 2pt clear of the icon,** plus the name in semibold primary; the others keep secondary
  names. The old ring was the system blue hugging the tile.
- **Needs-you dot:** 12pt amber, 2pt bar-coloured stroke, centred on the tile's top-right corner.
- **Monograms draw from six muted hues** (evergreen, umber, slate blue, plum, olive, teal), still picked by the FNV-1a
  hash, so a row of projects reads as one family instead of a hue wheel. Ivory initials in SF Rounded semibold.
- "+" is a 44pt `surface2` tile with a secondary plus and an "Add" label, so it reads as a tile, not a button.

### 6. "+" sheet (`add-sheet.png`, was `10-add-sheet.png`)

- **Sheet at a content-height detent** (about 535pt, `.presentationDetents([.height(535), .large])`) with a grabber, over
  the dimmed project page, instead of a full-height sheet with half its height empty.
- **Bring back** rows: 36pt monogram, name (callout medium), path (caption mono, tertiary), and an explicit "Reopen" tinted
  capsule (the old row made the whole row blue and used a lone circular arrow).
- **New project:** a path field with a folder glyph and a monospaced value, the explanation under it, then a full-width
  lime "Open on my Mac". The old "Open on my Mac" sat inside the field's card as a second row and looked disabled.
- "Done" is lime semibold text at top-right (system placement).

## Token sheet (SwiftUI)

### Colours

Put these in a `Theme` enum. With a helper like

```swift
extension Color {
    init(light: UInt32, dark: UInt32) {
        self.init(UIColor { $0.userInterfaceStyle == .dark ? UIColor(hex: dark) : UIColor(hex: light) })
    }
}
```

| Name | Dark | Light | Use |
|---|---|---|---|
| `bg` | `#0B1412` | `#F6F4EC` | Screen background, composer row |
| `chrome` | `#0F1A17` | `#FBFAF5` | Nav header when scrolled, project bar (or `.bar` material tinted to this) |
| `surface1` | `#14211E` | `#FFFFFF` | Cards, grouped rows, report rows, composer field, segmented track (dark) |
| `surface2` | `#1C2D29` | `#EEEBDF` | ⋯ circle, inline code, "+" tile, segmented track (light) |
| `surface3` | `#263A35` | `#E2DED0` | Segmented thumb (dark; light thumb is `#FFFFFF`), disabled send, progress track, neutral count badge |
| `sheet` | `#121E1B` | `#F6F4EC` | Sheet background |
| `line` | `#F4F1DE` @ 9% | `#173F38` @ 11% | Hairlines (0.5pt), card strokes |
| `text` | `#F4F1DE` | `#14211E` | Primary text (ivory / deep evergreen) |
| `text2` | `#A8AFA4` | `#56635D` | Secondary text, section headers, unselected labels |
| `text3` | `#6F7B75` | `#8A938D` | Tertiary: timestamps, branches, placeholders, chevrons |
| `accent` | `#C7E88B` | `#173F38` | The single accent: primary buttons, send, selected ring, links/"Done" |
| `onAccent` | `#173F38` | `#C7E88B` | Text and glyphs on `accent` |
| `accentSoft` | `#C7E88B` @ 14% | `#173F38` @ 9% | Tinted buttons ("Reopen") |
| `bubble` | `#1F4A42` | `#173F38` | User message bubble |
| `onBubble` | `#F4F1DE` | `#F4F1DE` | Text in the user bubble |
| `needs` (warning) | `#F5B544` | `#A8650A` | Needs you: dots, badges, the Needs you card, "waiting on you" |
| `working` | `#6FB7F2` | `#1F6FB2` | Working / running: dots, progress fill, "Agent working" |
| `review` (merged) | `#B69CF5` | `#6E4BC4` | Ready for review, merged PRs |
| `done` (ok) | `#5CCB97` | `#1D8456` | Done, merged todos, Live dot, pinned certificate |
| `idle` | `#7D8A84` | `#8A938E` | Idle dot |
| `destructive` | `#FF7B72` | `#C23B32` | Errors, "Unpair this phone" |
| `onNeeds` | `#241703` | `#FFFFFF` | Text on a solid `needs` badge |

Status tints (pills, the Needs you card): `status.opacity(0.16)` fill with the status colour as text; the Needs you card is
`surface1` overlaid with `needs.opacity(0.09)` and stroked with `needs.opacity(0.28)` at 1pt. Lime is never a status colour
(ok is a bluer green, `#5CCB97`), so "selected" and "done" can't be confused.

### Type

SF Pro via text styles, so Dynamic Type works. Line heights are the system defaults at Large.

| Role | SwiftUI | Size / weight | Where |
|---|---|---|---|
| Pair title | `.title.weight(.bold)` | 28 bold | Pairing |
| Card title, Needs you title, nav title, sheet title | `.headline` | 17 semibold | |
| Body field values | `.body` | 17 | "This phone" field |
| Chat text, bubble, row title | `.callout` | 16 regular; `.callout.weight(.medium)` for row titles, `.weight(.semibold)` for Session names in Needs you | |
| Card row name, segmented label, section header | `.subheadline.weight(.semibold)` | 15; unselected segment `.subheadline.weight(.medium)` | |
| Rich-card row detail, byline, report row, footnotes | `.footnote` (byline name `.footnote.weight(.semibold)`) | 13 | |
| Nav subtitle, pills, tile names, counts, table header | `.caption` (pills `.caption.weight(.semibold)`, selected tile name `.caption.weight(.semibold)`) | 12 | |
| Branch, path, worker id | `.caption.monospaced()` | 12 mono | |
| Pairing values | `.subheadline.monospaced()` | 15 mono | |
| Inline code in chat | `.subheadline.monospaced()` on `surface2`, 5pt radius | 14–15 mono | |
| Monogram initials | `.system(size: size * 0.38, weight: .semibold, design: .rounded)` | | ProjectIcon |

Scroll-edge fade: the chat and Todo scroll views fade their content over 28pt under the header and 20pt above the
composer/bar (`.mask(LinearGradient(...))`, or the iOS 26 scroll edge effect), so a row leaving the viewport is never cut by
a hard line.

### Spacing

4 · 8 · 12 · 16 · 20 · 24 (plus 2 and 6 for tight pairs). Screen side margin 16. Card inner padding 14 (16 in the Needs
you card). Gap between chat messages 18; between Todo sections 22; section header to its group 8; title to subtitle 2–3.

### Radii (all `.continuous`)

| Thing | Radius |
|---|---|
| Rich card, Needs you card | 16 |
| Grouped list, Done row, pairing groups | 14 |
| Large button (52pt) | 14 |
| Project tile icon (44pt) | 12 (0.27 × size) |
| Report row, Session ref row | 12 |
| Segmented track / thumb | 10 / 8 |
| User bubble | 20, bottom-trailing 6 |
| Composer field | 22 (capsule) |
| Pills, count badges, small buttons | capsule |
| Sheet | 24 top corners (system) |

### Strokes

Hairlines 0.5pt `line`. Card stroke 0.5pt `line` (inside). Needs you card 1pt `needs` @ 28%. Selected tile ring 2pt `accent`
with a 2pt `chrome` gap. Needs-you dot stroke 2pt `chrome`.

## Component specs (points)

- **ProjectTile** — tile width = bar width / 3 (134 on a 402pt screen), `VStack(spacing: 6)`: icon 44×44 radius 12, name
  `.caption` max width 110, one line, tail truncation. Bar: top padding 10, tiles 4pt top inset, bottom = home-indicator
  safe area (34); top hairline. Selected: `.overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(accent, lineWidth: 2).padding(-4))`
  (ring outer radius 16 = 12 + 4). Needs dot: 12pt circle, `.offset(x: 4, y: -4)` from top-trailing, 2pt chrome stroke.
  "+" tile: 44×44 `surface2`, `plus` 20pt semibold `text2`, label "Add".
- **SegmentedControl** — custom (a stock `Picker(.segmented)` can't hold the coloured badge): height 34, track `surface1`
  (light `surface2`) radius 10 with 0.5pt `line`, 2pt inset, thumb radius 8 `surface3` (light white + shadow 0/1/3 @12%),
  sliding with `matchedGeometryEffect`, `.snappy`. Labels `.subheadline`, gap 6 to the badge: 20×18 min, capsule,
  `.caption.weight(.semibold)`, `needs` fill + `onNeeds` text when Sessions need you, else `surface3` + `text2`.
  Horizontal margin 16, 2pt below the nav row, 10 bottom padding to the header's edge.
- **Project header** — nav row 52 tall: leading spacer 52, centred `VStack(spacing: 1)` (title `.headline`, subtitle
  `.caption` `text2` with a 6pt `done` dot, " · ", agent status: `text2` while working, `needs` when it waits on you), trailing ⋯ as a 36pt `surface2` circle
  (`ellipsis` 18pt bold). Use `ToolbarItem(placement: .principal)` for the title block.
- **SessionRow** — `HStack(spacing: 12)`, padding 10 top/bottom, 16 leading, 14 trailing, min height 60. Dot 8. Title
  `.callout.weight(.medium)`; meta line `VStack(spacing: 3)` below: branch `.caption.monospaced()` `text3`, or a PR pill.
  Trailing progress: track 32×4 radius 2 `surface3`, fill `working`, then `3/5` `.caption.monospacedDigit()` `text2`, then
  chevron 15pt semibold `text3`. Separator inset 36 (aligns with the title).
- **NeedsYouCard** — radius 16, header padding 14/16/10: "Needs you" `.headline` + count badge 22pt capsule
  (`needs` / `onNeeds`, `.footnote.weight(.bold)`). Item padding 12/16/13, hairline above: top row dot 8 + name
  `.callout.weight(.semibold)` + trailing pill (spacing 10); question `.subheadline` `text2` indented 18 (under the name),
  6 below; meta row (branch mono `.caption`, wait time) 8 below, `text3`. Footer `.footnote` `text2`, padding 10/16/12.
- **StatusDot** — 8pt circle in the status colour; `working` adds `.background(Circle().fill(working.opacity(0.24)).padding(-3))`.
- **Chip / Pill** — height 22, horizontal padding 8, capsule, `.caption.weight(.semibold)`, fill status @16%, text in
  the status colour; optional 12pt leading glyph (`arrow.triangle.pull` for a PR, `arrow.triangle.merge` for merged),
  spacing 4. Neutral: `surface2` + `text2`.
- **ChatBubble (user)** — trailing aligned, leading inset 56 (`Spacer(minLength: 56)`), padding 10 vertical 14
  horizontal, `.callout`, `bubble` / `onBubble`, `UnevenRoundedRectangle(20, 20, 6 bottom-trailing, 20)`.
- **Agent message** — no bubble, full width. Byline `HStack(spacing: 8)`: app mark 20pt (radius 6), "Workspace agent"
  `.footnote.weight(.semibold)` `text2`, time `.footnote` `text3`; 6 below it the markdown at `.callout`, 22pt line
  height (`.lineSpacing(4)`), bullets with 20 leading indent and `text3` markers, 4 between items; chips 10 below.
- **ReportRow** — height 36, padding 12 horizontal, radius 12 `surface1`, `HStack(spacing: 8)`: `arrow.turn.down.right`
  14pt `text3`, StatusDot, text `.footnote` (Session name semibold `text`, verb `text2`, one line), time `text3`.
- **Session reference row** — height 44, padding 14 leading / 12 trailing, radius 12, `surface1` + 0.5pt `line`: dot,
  name `.subheadline.weight(.semibold)`, status word `.footnote` in its colour, chevron.
- **RichCard** — radius 16, `surface1`, 0.5pt `line`, 12 above it. Header padding 14/14/12 (title `.headline`, subtitle
  `.footnote` `text2`, spacing 2). Rows: min height 56, padding 8/14, `HStack(spacing: 12)`, hairline above each. Footer
  padding 12/14/14, `HStack(spacing: 8)` of 36pt capsule buttons (`.subheadline.weight(.semibold)`, 16 horizontal
  padding; filled = `accent`/`onAccent`, tinted = `accentSoft`/`accent`). Table: columns flexible / 52 / 84, header row
  30pt `.caption.weight(.semibold)` `text3`, body rows 44pt `.subheadline`.
- **Composer** — row padding 6 top, 16 sides, 10 bottom, on `bg`. Field: min height 44, capsule, `surface1` + 0.5pt
  `line`, leading padding 16, trailing 4, `TextField(axis: .vertical).lineLimit(1...6)` `.callout`; placeholder `text3`.
  Send: 36pt circle inside the field, `arrow.up` 18pt heavy; empty = `surface3`/`text3` and disabled, filled =
  `accent`/`onAccent`.
- **SheetRow (Bring back)** — min height 64, padding 10 vertical, 14 leading, 12 trailing, `HStack(spacing: 12)`: monogram
  36, name `.callout.weight(.medium)` over path `.caption.monospaced()` `text3` (spacing 2), trailing "Reopen" capsule 30pt
  (`arrow.counterclockwise` 13pt + `.subheadline.weight(.semibold)`, 12 horizontal padding, `accentSoft`/`accent`).
  Separator inset 62. Section headers `.footnote.weight(.semibold)` `text2`, padding 14 top, 8 bottom, 4 leading inside
  the 16pt sheet margin; footers `.footnote` `text3`, 8 top. Path field: height 50, `folder` 17pt `text3`, value
  `.callout.monospaced()`. Primary button 52pt, radius 14, 18 above. Grabber: system (`.presentationDragIndicator(.visible)`).
- **Pairing** — hero padding 36 top, 32 sides, 28 bottom; mark 84pt radius 19; title 20 below; lede `.callout` `text2`
  8 below, centred. Confirmation line `.footnote.weight(.semibold)` `done` with a 14pt check, 20 leading, 8 above the
  group. Grouped rows 48pt, 16 padding, label `.callout`, value `.subheadline.monospaced()` `text2` (code in `text` with
  0.04em tracking). Primary "Pair" 52pt pinned to the bottom with 16 margins; "Scan a different code" 44pt plain button;
  the Mac menu path `.footnote` `text3` centred.

## SF Symbols used (the stills draw Lucide stand-ins at the same size)

`ellipsis` (⋯), `arrow.up` (send), `chevron.right`, `chevron.down`, `arrow.triangle.pull` (PR), `arrow.triangle.merge`
(merged), `arrow.turn.down.right` (report), `plus`, `arrow.counterclockwise` (Reopen), `folder`, `lock.fill` (pinned),
`checkmark`, `qrcode.viewfinder` (scan).
