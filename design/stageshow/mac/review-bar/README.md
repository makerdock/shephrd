# PR viewer review bar: redesign still

A stageshow faux-UI still of the redesigned review bar in the in-app PR viewer (`PRReviewBar` in
`mac/Sources/Shephrd/Views/PullRequests/PullRequestViewer.swift`). It is the design target for change C4 of plan
art-4f7b2cca90f4. The section below is that plan's "Review bar" section, word for word.

| File | What |
|---|---|
| `review-bar.png` | The after still (1000 × 420, filmed at 2x) |
| `review-bar-before.png` | The before: the user's screenshot of the current strip |
| `src/review-bar.tsx`, `src/review-bar.css`, `src/main.tsx`, `index.html` | The stageshow source |
| `vite.config.mjs` | Dev server that borrows the stageshow skill's kit and `node_modules` by path, like `design/stageshow/mobile` |

## Running it

```sh
node ~/.claude/skills/stageshow/node_modules/vite/bin/vite.js design/stageshow/mac/review-bar \
  --config design/stageshow/mac/review-bar/vite.config.mjs --port 5231
node ~/.claude/skills/stageshow/scripts/film.mjs "http://127.0.0.1:5231/" --select '#example' --still --out review-bar.png
```

Set `STAGESHOW` if the skill lives elsewhere than `~/.claude/skills/stageshow`. On Linux, `film.mjs` needs a Chrome or
Chromium (`CHROME_PATH`) whose system libraries are installed. The still was filmed with Inter and JetBrains Mono
standing in for SF Pro and SF Mono.

---

## 4 · Review bar, designed with stageshow

**Before:** one flat 44 pt strip. The segmented control and the field compete, Submit is a grey pill of equal weight,
and "Send to Mirror reconnect: bac…" is cut at the end.

**After** (stageshow still, dark, the app's Theme tokens): one composer card at the foot of the viewer. The summary gets
two lines. The verdict is a small quiet segmented control in the card's footer. The line-comment count is an accent
chip. "Send to" is a mini switch and the Session name is truncated in the middle. **Submit review** is the only ink
capsule. The header shows the leading back button (item 2).

### Stageshow plan

- **Medium:** a still at 1000 × 420, dark, standard fidelity, cropped to the viewer's toolbar and foot. The diff is
  filler, and the window runs off the right and bottom, over empty margin only. It passes `film.mjs` with no issues.
  Fonts are Inter and JetBrains Mono, standing in for SF on Linux.
- **Focal object:** the composer card. The eye goes first to the typed summary, then to Submit.
- **Hierarchy:** one primary (Submit, `InkCapsuleButtonStyle`, 32 pt). Then the verdict (24 pt segmented control,
  11.5 pt text, `ink2` track, `Theme.line` thumb; Approve's tick goes `Theme.ok` when picked). Then the pending chip,
  then Send to (12 pt `Theme.text`, name in `textStrong` at 85%). Merge in the header turns quiet while a review is
  being written.
- **Spacing:** the card is `Theme.sheet` with a `Theme.line` border, radius 12 and 20 pt outer inset. The text inset
  matches the diff's file label (one left edge). The footer is 8/10 pt with 10 pt gaps and a hairline divider before
  Submit. The card gets an accent ring while the field is focused.

### SwiftUI (`PRReviewBar` in `PullRequestViewer.swift`)

- The body becomes `VStack(spacing: 0)` inside a `RoundedRectangle(cornerRadius: Theme.radiusLg + 2)` card. The
  `TextField(axis: .vertical)` gets `.lineLimit(2...6)` and padding 12/14. The footer is an `HStack`: the verdict
  `Picker(.segmented).controlSize(.small)` with SF Symbols (`text.bubble`, `checkmark`), the pending chip, `Spacer`,
  the Send to toggle, a `Divider`, then Submit.
- Send to: `Toggle(.switch).controlSize(.mini)`, then `Text("Send to")`, then the name with
  `.lineLimit(1).truncationMode(.middle).frame(maxWidth: 190)`. This replaces the hand-made 22-character prefix cut in
  `sendLabel`. The help text shows the full name.
- Submit keeps ⇧⌘↩, its disabled state and "Submitting…". The focus ring comes from `@FocusState`.
- The source goes in `design/stageshow/mac/` (index.html, `src/review-bar.tsx`, css, a vite config borrowing the
  skill's kit like `design/stageshow/mobile`) with `stills/review-bar.png` and a README/REHEARSAL.
