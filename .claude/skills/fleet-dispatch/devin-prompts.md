# Devin task-delegation prompts

Read this file when — and only when — the agent you are about to prompt is **Devin**: a
`devin` recipe in a local worktree (`fleet-dispatch`), a `devin --cloud` session
(`fleet-deploy`), or a macOS device pass (`fleet-review`). It tells you how to turn one
ticket into one delegation prompt. Other harnesses keep the plain brief from
`fleet-dispatch` §6.

The task shapes below are adapted from Devin's own prompt cheat sheet
(<https://docs.devin.ai/essential-guidelines/prompt-templates-cheat-sheet.md> — re-read it
if a shape here looks stale). What the cheat sheet gets right, and what every prompt you write must
keep:

- **One concrete outcome in the first sentence.** Not "work on CAP-412" — what is true
  when it is done.
- **Named files and a named reference.** "Follow the patterns in `<file>`" beats any
  description of the patterns.
- **A numbered `Please:` list that ends in a check Devin can run.** The last steps are
  always a command and its expected result.
- **Facts, not adjectives.** Repro steps, the exact error text, the measured number.

## How to build one prompt

1. Pick the **one** task shape below that matches the ticket. A ticket that needs two
   shapes is two slices — go back to `fleet-dispatch` §0.
2. Fill every `[bracket]` from the ticket body, the brief, and the code at `origin/<base>`.
   Never leave a bracket in a prompt, and never fill one with a guess: if you cannot name
   the reference file, find it (`git grep` on `origin/<base>`) or delete that line.
3. Wrap it in the fleet envelope. The shape is the middle; the envelope is not optional.
4. Deliver it where that agent reads its task — never from inside a repo:
   - **Local worktree** (`fleet-dispatch`): the filled shape and envelope ARE the
     per-ticket brief (§6). The launch prompt stays the one line from §7 that names
     `fleet-task` and the brief path.
   - **Devin Cloud** (`fleet-deploy`, `fleet-review`): save it to
     `$SCRATCH/prompts/<TICKET>.md` and paste that file's contents as the session's first
     message. The VM cannot read your scratch directory, so the prompt must stand alone.

### Run-this-command steps depend on where the agent runs

The shapes end in steps like "Run [test command]". Whether you keep them is not a matter
of taste:

- **Local worktree: delete them.** Every step that installs, builds, runs tests, starts a
  dev server, or opens a simulator comes out, along with the `[verification command]` line
  in the envelope. `fleet-dispatch` §6 forbids setup and verification instructions in a
  brief, because `fleet-task` §4 already owns them and decides differently (no dependency
  installs; CI answers what the worktree cannot). Keep the steps that say *what* to build
  and *which file to model it on*.
- **Devin Cloud: keep them, with real commands.** The VM has its own full environment, so
  a named command and its expected result is exactly what makes the session finish instead
  of stopping at "should work". Take the commands from the repo's `AGENTS.md`/CI config,
  not from memory.

One prompt per agent, written for that ticket. Do not send a shared prompt with a ticket
id swapped in; the ownership table and the landmines differ per ticket, and those are the
parts that prevent rework.

## The fleet envelope

```
Assignment: [TICKET] — [short name]. Ticket: [URL, or 'unavailable'].

[TASK SHAPE, filled in — see below]

Boundaries:
- Base branch: [root branch, e.g. fleet/cap-320-retry-queue]. Cut your branch
  `[branch]` from it and open ONE pull request INTO it. Never target, push to, or merge
  `main`, and never push to the base branch itself.
- You own: [files/surfaces from the ticket's Touches list].
- Do not modify: [surfaces owned by sibling tickets, with the owning ticket id].
  If you need a change there, stop and report it instead of making it.
- Do not add, remove, or upgrade dependencies unless this ticket is the upgrade.

Known landmines:
- [each one verbatim from the brief — a helper that swallows errors, a constant used in
  more places than the ticket says, a pre-existing failing test and its name]

Done means:
- [the ticket's acceptance criteria, as checkable statements]
- [Cloud only] `[verification command]` passes; quote the command and its real output in
  the PR body.
- The PR body ends with: [TICKET] | [branch] | <head sha> | tests: <cmd> -> <result>

Work autonomously and do not ask questions. If you are blocked, say exactly what blocks
you and stop; do not widen the scope to get unblocked.

[REPORTING BLOCK — depends on where the agent runs, see below]
```

**Reporting block, local worktree** (`fleet-dispatch`, the agent has herdr):

```
Use the fleet-task skill for [TICKET]. Brief: [abs path]. Report file: [abs path].
Orchestrator pane: [pane id].
```

**Reporting block, Devin Cloud** (`fleet-deploy` / `fleet-review` — no herdr, no local
files; `fleet-deploy` §3 has the rules behind every line):

```
You are on a cloud VM. Work only there: never request access to my local machine.
You have no `herdr`; do not call it. When the PR is open, make the LAST line of your final
message the word @@FLEET, a space, HANDOFF_READY, a space, the nonce, then @@. If you
cannot proceed, do the same with BLOCKED in place of HANDOFF_READY. Print that line once,
only at the end; do not quote or rehearse it earlier.
Nonce: [nonce]
```

Write the marker instruction in words exactly like that. The assembled marker string must
not appear anywhere in the prompt, or the watcher fires on the prompt itself.

## Task shapes

Each is the cheat-sheet template with the steps that break an unattended fleet run
removed or replaced. Changes from the original are noted so you do not put them back.

### Fix a specific bug

```
Fix the bug where [observable wrong behaviour].

Steps to reproduce:
1. [step]
2. [step]

Expected: [what should happen]
Actual: [what happens, with the exact error text if there is one]

Please:
1. Find the root cause in [file/directory] before changing anything.
2. Fix the root cause, not the symptom.
3. Add a regression test that fails without the fix. Model it on [existing test file].
4. Run [test command] and confirm no regressions.
```

### Investigate and fix a production issue

```
Users are reporting [issue] in production.

Evidence: [error text, stack trace, alert or log link — paste it, do not describe it]

Please:
1. Identify the root cause from the evidence above and the code in [area].
2. Implement a fix and the error handling that keeps this class of failure visible.
3. Add a regression test.
4. Link the alert or log in the PR description.
```

Changed: the original tells Devin to pull logs through a monitoring MCP. Keep that step
only if you have confirmed the session has that MCP; otherwise paste the evidence.

### Add an API endpoint

```
Create [METHOD] [path] that [what it does].

- Request: [shape]
- Response: [shape, including error responses]
- Auth: [requirement]

Please:
1. Follow the patterns in [similar endpoint file].
2. Add input validation and error handling the same way that file does.
3. Write tests alongside [existing endpoint test file].
4. Update [API docs file] if the repo documents endpoints there.
5. Run [test command].
```

### Add a UI component

```
Add a [type] component `[ComponentName]` in [location].

- Props: [name: type, ...]
- Behaviour: [what it does, including empty/loading/error states]
- Styling reference: [existing component to match]

Please:
1. Build it from the existing primitives in [component library path].
2. Type the props fully.
3. Add tests modelled on [existing component test].
4. Integrate it into [parent component/page].
5. Run [typecheck + test commands].
```

Changed: "test it manually by running the dev server" is kept **only** on a Devin Cloud
session, where the server and browser are on its own VM. A local-worktree agent never
starts a dev server or a simulator (`fleet-task` §No visual QA).

### Implement from a design

```
Implement [feature] from this design: [link]. Focus on the [frame/section] frame.

- Use components from [component library path].
- Follow the tokens in [design system file].
- Must hold at [breakpoint/device 1] and [breakpoint/device 2].

Please:
1. Reuse existing components wherever one fits.
2. Implement to the design's spacing, type and colour.
3. [Cloud only] Run it, capture screenshots at both sizes, and attach them to the PR.
4. [Cloud only] Do not open the PR until it visually matches.
```

For an iOS app this shape needs a macOS session — `fleet-deploy` §4.

### Refactor a module

```
Refactor [module/file] to improve [one aspect].

Current problems:
- [problem]
- [problem]

Constraints: behaviour must not change. Follow the patterns in [reference file].

Please:
1. Run [test command] first and record the result as your baseline.
2. Refactor in small steps, keeping tests green.
3. Add tests for any function you introduce.
4. Run the full suite and report before/after [metric] if one was named.
```

### Convert to a new pattern

```
Convert [file/directory] to [new pattern/library].

Reference: [doc link or example file already converted in this repo]

Please:
1. Match the conventions in [example file].
2. Update dependent imports and call sites — list each one you touched in the PR body.
3. Run [build command] and [test command].
```

### Add test coverage

```
Add tests for [file/module/function].

Coverage now: [n%]. Target: [n%].

Please:
1. Cover the public surface and these edge cases: [list].
2. Follow the patterns in [existing test file].
3. Do not change the code under test; if a test exposes a bug, report it instead.
4. Run [coverage command] and report the number you got.
```

### Fix failing tests

```
Fix the failing tests in [file/directory].

- [test name]: [error message]
- [test name]: [error message]

Please:
1. Work out whether the test or the implementation is wrong, and say which in the PR.
2. Fix the root cause. Do not skip, delete, or loosen an assertion to get green.
3. Run the full suite for regressions.
```

### Documentation

```
Document [file/module/endpoint].

What changed, if this is an update: [change], [change]

Please:
1. Document parameters, return values and errors on every public function.
2. Add a usage example for anything non-obvious.
3. Follow [style guide or an existing well-documented file].
4. Run [docs build command] if the repo has one.
```

### Performance

```
Optimise [query/component/page] in [file].

Measured problem: [operation] takes [time] / causes [N+1, re-renders, bundle size n KB].

Please:
1. Measure first, with [tool/command], and record the baseline.
2. Make the change: [index on table.column / join / memoisation / code-split module].
3. Measure again the same way and put both numbers in the PR body.
4. Run [test command].
```

### Security fix

```
Fix the [vulnerability type] in [file/module]. Severity: [level]. Advisory: [link].

Please:
1. Implement the recommended fix.
2. Add a test that proves the exploit path is closed.
3. Search for the same pattern elsewhere and LIST the other occurrences in the PR body.
4. Run [audit command].
```

Changed: the original says "ensure no other similar vulnerabilities exist", which invites
an unbounded diff. Fixing other occurrences is a new ticket; listing them is this one.

### Upgrade a dependency

```
Upgrade [package] from [old] to [new]. Changelog: [link].

Please:
1. Update it in [manifest] and regenerate the lockfile.
2. Replace every deprecated API the changelog names.
3. Run [migration command] if there is one.
4. Run the full test suite and the build.
```

This is the one shape allowed to touch dependencies, and it needs the lockfile named as
owned in the envelope — lockfiles are a collision surface (`fleet-dispatch` §1).

### Debug and fix

```
Something is wrong with [feature/component].

Symptoms:
- [symptom]
- [symptom]

Please:
1. Investigate in [files].
2. Identify the root cause and state it in the PR body.
3. Fix it and add a test.
4. Remove any temporary logging before you commit.
```

### Review a pull request (fleet-review only)

```
Review PR #[n] at head [sha] against its ticket.

Ticket: [body, inline]
Focus: [the changed screens/flows and the acceptance criteria that cover them]

Please:
1. Check out the PR head. Do not commit, push, comment on, approve, or close anything.
2. [Build/run steps from the repo's AGENTS.md]
3. Exercise each acceptance criterion and record what you saw.
4. Report findings as a list: file or screen, what is wrong, evidence, and whether it
   contradicts the ticket.
```

Changed: the original has Devin leave comments and approve or request changes. A fleet
reviewer is read-only; its findings come back to the orchestrator as claims.

## Shapes deliberately left out

- **"Research and implement … propose an approach before implementing."** Nobody is
  there to answer the proposal. If the approach is undecided, the ticket is not ready.
- **"Migrate to a new service … gradually roll out, then decommission the old one."**
  Rollout and decommissioning are not a pull request. Slice the code change out and leave
  the rest to a human.
