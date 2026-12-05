# Keys & secrets: redesign

Settings → Keys & secrets on the Mac, and its read-only twin on the iPhone, redesigned with the Stageshow skill. Same
behaviour and wire types; only the views changed.

| | Before | After |
|---|---|---|
| Mac | `before-mac.png` | `after-mac.png`, `after-mac-replace.png` (Replace open) |
| iPhone | `before-phone.png` | `after-phone.png` |

`shipped-*.png` are the real SwiftUI renders of the page as #278 first built it (`--render-keys`, the simulator).

## What changed

- **Summary first.** "5 of 12 set" over a green / amber / grey meter, instead of a count tucked in a section title.
- **Grouped by state, not by catalog order.** Set, Can't tell, Not set. What works leads; what is missing is compact.
- **Quieter rows.** One status icon (check, ?, empty ring) replaces the badge; "Used by …" is plain text, not a row of
  capsules; the location and age are one mono line; the note shows only where it helps.
- **Missing keys say what breaks** ("Without it: …", from `breaks`) and carry an accent **Set…**; a key the app can't
  set says "Managed elsewhere". A key the server couldn't check says "Can't tell" and why.
- **Actions.** **Replace…** stays visible; **Remove…** and **Revoke…** (both still confirm) move into a ⋯ menu.
- **Empty devices** get a proper empty state.
- Never a value: the Mac shows at most `…abcd`, the phone no hint at all.

## Mockups

Sources are in `mockups/` (made-up rows, no real values). They read the Stageshow kit from the installed skill
(`~/.claude/skills/stageshow`, read only):

```sh
cd docs/screens/keys-secrets/mockups
node ~/.claude/skills/stageshow/node_modules/vite/bin/vite.js --config vite.config.mjs   # http://127.0.0.1:4871/?capture=mac-before|mac-after|mac-replace|phone-before|phone-after
node ~/.claude/skills/stageshow/scripts/film.mjs "http://127.0.0.1:4871/?capture=mac-after" --still --out ../after-mac.png
node ~/.claude/skills/stageshow/scripts/film.mjs "http://127.0.0.1:4871/?capture=phone-after" --still --pad 0 --out ../after-phone.png
```
