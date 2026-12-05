# Keyboard shortcuts on the iPhone app

Plan: artifact `art-63792c537333` (Shephrd). Status of its steps on this branch, built and tested with NoMac (`docs/nomac.md`):
`swift build` + `swift test` in `mac/`, the iOS simulator build, and `KeyboardShortcutsUITests` on an iPhone 17 Pro and an
iPad Air 11-inch (iOS 27.2).

| # | Step | Status |
|---|---|---|
| 1 | Shared `ShortcutCatalog` + hardware send/newline + esc | Done. The Mac menu (`ShephrdCommands`) reads every key from the catalog (a test fails on a literal); `Composer.returnAction` reads its Return rule. Phone: Return / ⌘Return send, ⇧/⌥Return add a newline, esc closes every home sheet and both viewers (`KeyRouter`, `escapeDismisses`) |
| 2 | Jump to… sheet (⌘K) | Done: `JumpSheet` over Workspaces, open Sessions and ideas (shared `PaletteSearch`), recents, ↑/↓/Return, the key list. Also the Overview's search button and ⋯ → Jump to… |
| 3 | Switch Workspace/tab from the keyboard | Done: ⌘↑/↓ and ⌥⌘↑/↓ pages, ⌘←/→ and ⌥⌘←/→ the Chat / Todo / Artifacts tabs, the Mac's empty-composer rule. ⌘1…⌘9 not done (optional in the plan) |
| 4 | Search on the Workspaces list | Done: a search field on "All projects", ⌘F opens it focused |
| 5 | Viewer, artifact, Needs-you and Settings keys | Done: ←/→ and esc in the media viewer, ⌘[ ⌘] ⌘R ⌘F in the artifact viewer, ⌥⌘N the inbox, ⌘, Settings. @mentions: the phone composer has none |
| 6 | iPad target (`TARGETED_DEVICE_FAMILY "1,2"`) | Done: iPad builds and runs the phone layout full width, every orientation. The iPadOS 27 simulator shows no ⌘-hold overlay (iPadOS 26 moved shortcut discovery to the menu bar); the Jump sheet lists the keys instead |
| 7 | App Intents / Spotlight | Done: `OpenWorkspaceIntent`, `OpenNeedsYouIntent` (Siri, Shortcuts, Action button), Workspaces in Spotlight |

Not verified by the UI tests (XCUITest can't send them on iOS): esc, ⇧Return. Check by hand on a hardware keyboard.
⌘, (Settings) didn't reach the app in one iPad simulator run (iPadOS keeps it for its menu bar, it seems); not covered by a test.
New Session, Close Tab, Book Time and Playbook stay Mac-only: their routes are not on the phone's LAN allowlist.
