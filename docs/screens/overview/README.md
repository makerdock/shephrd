# Overview redesign

The Overview page (sidebar "Overview" on the Mac, the first tile on the iPhone) before and after the redesign that
replaced the horizontal standup strip.

- `direction-a.png`, `direction-b.png`, `direction-c.png`: the three directions explored as Stageshow faux-UI mockups.
  A (built): one vertical page, Needs you on top as the right panel's own cards grouped by project, then a compact
  Standups list. B: Standups as the main column, Needs you as a right rail. C: one section per project.
- `direction-a-iphone.png`: direction A at iPhone width.
- `before/overview.png`, `after/overview*.png`: the real SwiftUI page, rendered off screen with
  `mac/.build/debug/Shephrd --render-overview <dir>` on fixtures.

The mockups' sources are in `mockups/`. They read the Stageshow kit from the installed skill (read only):

```sh
cd docs/screens/overview/mockups
node ~/.claude/skills/stageshow/node_modules/vite/bin/vite.js --config vite.config.mjs   # http://127.0.0.1:4870/?capture=a|b|c|phone
node ~/.claude/skills/stageshow/scripts/film.mjs "http://127.0.0.1:4870/?capture=a" --still --out ../direction-a.png
```
