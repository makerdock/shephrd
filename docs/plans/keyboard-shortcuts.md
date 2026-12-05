# Keyboard shortcuts on the iPhone app

Plan: artifact `art-63792c537333` (Shephrd). Status of its steps on this branch (written without a compiler; build and test with NoMac, `docs/nomac.md`):

| # | Step | Status |
|---|---|---|
| 1 | Shared `ShortcutCatalog` + hardware send/newline | Catalog, tests, phone composer keys written. **Not done:** `ShephrdCommands` (Mac menu) still uses literals; Escape on sheets needs checking in the simulator |
| 2 | Jump to… sheet (⌘K) | Not started |
| 3 | Switch Workspace/tab from the keyboard | ⌥⌘↑/↓, ⌘[ / ⌘] page switching written (`ProjectsView.pageShortcuts`); ⌘←/→ and the empty-composer rule not done |
| 4 | Search on the Workspaces list | Not started |
| 5 | Viewer, artifact, Needs-you and Settings keys | Not started |
| 6 | iPad target (`TARGETED_DEVICE_FAMILY "1,2"`) | Not started |
| 7 | App Intents / Spotlight | Not started |
