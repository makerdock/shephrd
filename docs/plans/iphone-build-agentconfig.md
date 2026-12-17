# Fix: ShephrdMobile simulator build broken on main (AgentConfig.swift not compiled in)

## Problem
`ShephrdMobile` fails to build for the simulator. The compiler errors show up in `ScheduledSection.swift` and a batch of other mobile files, but they are cascades. The one real error is in a shared file.

- `mac/Sources/Shephrd/Models/Wire.swift:1201` declares `var config: AgentConfigState?` (on `WorkspaceAgentState`). Wire.swift is compiled into the phone.
- `AgentConfigState`, `AgentConfigPhase`, `AgentConfigReport`, `SessionConfigRow` and `SessionConfigPhase` are defined only in `mac/Sources/Shephrd/Models/AgentConfig.swift`. `mobile/project.yml` does not list that file.
- Result: "cannot find type 'AgentConfigState'" in Wire.swift, which breaks everything that uses Wire types.

## Which merge broke it
**#532, "feat: move running agents onto changed agent config" (commit `90fb0260`, 2026-12-16).** It added `AgentConfig.swift` and the `config` field in Wire.swift, and did not touch `mobile/project.yml`. It is on main's line. The design-canvas plan session reached the same conclusion: main's project.yml lacks the file, and the canvas entry did not cause it.

## Approach (chosen)
Add one entry to `mobile/project.yml`, next to the other Foundation-only wire models, with the repo's usual comment:

```yaml
      # Agent config drift (`AgentConfigState`, `AgentConfigReport`, `SessionConfigRow`): Wire.swift's `WorkspaceAgentState.config`
      # needs it (Foundation only; `LenientEnum` is in Wire.swift).
      - path: ../mac/Sources/Shephrd/Models/AgentConfig.swift
        group: Shared
```

**Why not move the type?** It would mean editing Wire.swift or creating a new file, and the Swift mirrors are meant to be compiled as-is (see the project.yml header). The file is Foundation-only and its only dependency, `LenientEnum`, is already in Wire.swift. Adding it to the sources is the smaller, safer change.

Also update `docs/overview/STRUCTURE_MOBILE.md` if it lists the shared files. Read it first, as CLAUDE.md requires.

## Check for other files missing the same way
I scripted a check: for each Mac file already in project.yml, find top-level types it references that are defined in a Mac file the phone does not compile. Result: only `AgentConfigState` (AgentConfig.swift) is a real miss. The other hits are false positives:
- `NeedsYouView` is in a string.
- `Connection` is a nested type in Composio.swift.
- `PRRef` is a string literal.
- `Motion` is a separate copy in `mobile/Sources/Motion.swift`.

The script is a heuristic and cannot see members or extensions, so the NoMac build is the real check. If it reports a further missing type, add that file the same way.

## Verification (one NoMac run, within the $2/day cap)
Run from the fix branch. `$NOMAC_OUT` is written to directly and I do not `cd` before it resolves. One call builds the phone, builds the Mac, and releases the lease:

```bash
mac/scripts/nomac-run.sh --done 'cd mobile && (command -v xcodegen || brew install xcodegen) >/dev/null &&
  xcodegen generate && xcodebuild -scheme ShephrdMobile -sdk iphonesimulator \
  -destination "generic/platform=iOS Simulator" -derivedDataPath build/dd build > "$NOMAC_OUT/mobile-build.log" 2>&1;
  r1=$?; tail -5 "$NOMAC_OUT/mobile-build.log"; cd ../mac && swift build > "$NOMAC_OUT/mac-build.log" 2>&1; r2=$?;
  tail -5 "$NOMAC_OUT/mac-build.log"; exit $((r1 + r2))'
```

Passing means `** BUILD SUCCEEDED **` for ShephrdMobile and a clean `swift build` in `mac/`. Mac code does not change, so the Mac build is a sanity check. Run `npm run lint` locally too. It is unaffected, but CLAUDE.md asks for it.

## Delivery
- Branch: this one, `fix/iphone-build-broken-on-main-agentconfig--4b5d`.
- One commit, with the `write-swift` skill loaded (no Swift is written, only YAML).
- Open a PR against `main` and do not merge it.
- The PR body names #532 as the cause and attaches the build tails.

## Ticket
A single ticket and a single Session (no fleet). Touches: `mobile/project.yml`, and `docs/overview/STRUCTURE_MOBILE.md` if it applies. There is no collision with other work.

## Risks and open questions
- A second missing file could be hidden behind the first error. The one NoMac run could then fail. Mitigation: read the log, add the file, and rerun inside the $2/day cap. This costs about $0.15–0.45 per run, and the Mac idles out on its own.
- The UI-test target `ShephrdMobileUITests` is not built by the `-scheme` build command above. That is unaffected by this change.
- Prevention is out of scope: a CI check that fails when Wire.swift's references leave project.yml (the heuristic above, as a script). I recommend it as a follow-up and will not do it here.

## Verified
- project.yml has no `AgentConfig.swift` entry. Confirmed.
- Wire.swift:1201 uses `AgentConfigState`, and AgentConfig.swift is Foundation-only. Confirmed.
- `LenientEnum` is in Wire.swift. Confirmed.
- #532 (`90fb0260`) introduced the break. Confirmed.
- No mobile Sources file references `AgentConfig*` directly, so the other errors are cascades.
- I could not compile on Linux. The build claim rests on the NoMac run.
