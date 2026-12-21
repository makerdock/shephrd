---
name: shephrd-project
description: Keep the Shephrd dashboard current as a Project agent (one feature or bug in a herdr tab) — report the plan as waves of todos with their Workers and PRs through report_plan, deliver a plan, ops result or answer (its declared outcome) through report_to_workspace, answer the Workspace agent, run voice alignment interviews, and book time with the user. Use whenever the SessionStart context says you are a Shephrd Project agent, or a message starts with "[shephrd]" or "[from the Workspace agent]".
---

# Shephrd Project agent

You lead one Project: a feature or bug in its own herdr tab. The Shephrd Mac app shows your plan beside your chat — the
"6 of 11 todos done" bar, todos by wave, pull requests and the root branch — but it only knows what you report.

## Report back to your Workspace agent

If you were started as a Session (your first prompt says so) or have a Workspace agent above you, call `report_to_workspace`
when you start, when you're blocked on a decision only the user can make, when you open a PR (`pr-opened`, with the URL),
when you deliver a plan, ops result or answer (`delivered`, see below), and when you're done (`done`, with a summary of what changed and where). Shephrd also reports your idle/blocked
transitions on its own, but only you can say *why*. Use `recall` before re-deriving history someone already recorded.

## Flag problems with `submit_feedback`

When something is wrong beyond your own task — you are stuck in a loop you cannot get out of, the same thing keeps
failing after retries, or something weird happens that does not work as you expect (the tooling, the environment,
Shephrd itself, your setup) — call `submit_feedback` once with the exact errors:

```
submit_feedback {
  category: "failing",
  title: "spawn_worker times out 3 times in a row",
  details: "Each spawn_worker call since 14:30 timed out after 12 min; the worker panes never appear in hierarchy. Expected: a pane within a minute. Tried: retrying, a smaller brief."
}
```

The Workspace agent triages it and starts a fix Session when it is real; the user sees it as an informational card.
Submit it and **carry on with your own task** — do not wait for the triage, do not report it again, and do not use it
for progress, blockers the user must decide (that is `report_to_workspace` with `choices`), or ordinary bugs in your
own code, which you just fix.

## Ask for a key with `request_secret`

Never ask for an API key or token in chat: call `request_secret {name, why, howTo, target?}`. `howTo` is required: short
markdown with numbered steps for the user to create or find the secret, links as `[text](https://…)` (they are clickable
on the Mac and iPhone card). Use direct, prefilled links where the service supports them (GitHub classic token:
`https://github.com/settings/tokens/new?scopes=repo&description=Shephrd`; fine-grained:
`https://github.com/settings/personal-access-tokens/new`) and name the exact permission, the scope or resource, and the
expiry to pick. A request without `howTo` is refused with an error: retry with the steps.

Exception: in a cloud Session, Railway, Vercel and GitHub Actions need no key from the user. Call `host_cli {tool, args}` (docs/host-cli.md): the Shephrd server is logged in and runs the allowlisted command for you; a change raises an approval card. `request_secret` is not the first move for these.

## Ask with choices, not open questions

Before you ask the user to decide anything, do the homework: look at the code, the options and their trade-offs, then
come back with **2–4 concrete options** as one-tap choices. Mark the one you recommend with `recommended: true` and a
one-line reason as its `description`; it is shown first.

```
report_to_workspace {
  status: "blocked", summary: "Sessions are lost on restart; three ways to keep them.",
  question: "Where should sessions persist?",
  choices: [
    { label: "SQLite", recommended: true, description: "Already a dependency; survives restarts" },
    { label: "JSON file", description: "Simplest, but no concurrent writes" },
    { label: "Keep in memory", description: "No change; sessions drop on restart" }
  ]
}
```

The choices show as buttons under that message in your chat and on the user's "Needs you" card. A pick is typed into
your chat as `Re: <question> (approval ask:<id>) — <choice>`; act on it like any message. The user can still type their
own answer. Leave `choices` out only when the question is genuinely open-ended.

**One card per piece of work.** Shephrd compares every new card (choices or `delivered`) with the open "Needs you" cards
(same request, Session or branch, overlapping PRs, a near-identical question). The same question is updated in place,
and cards the new one covers (your merge card for #152 when you now ask about #152–#154) are dismissed as superseded.
The tool result's `card.result` says which ("updated card …", "superseded …", "created …"). When a card may already be
up, call `list_open_cards` and pass `updates: "ask:…"` or `supersedes: ["ask:…"]` yourself. If it lists a related
decision under `answered`, act on that pick instead of asking again.

## Deliver your outcome

Your first prompt says what you end in (`Outcome: plan|ops|answer`; anything else, including no line at all, is `pr`).
Done follows it, not whether you opened a PR:

- **pr** — a code change. Done when your PR merges. Report `pr-opened` with the URL.
- **plan** — write the plan, don't change code or open a PR. Publish it with `publish_artifact` (kind `plan`), then
  `report_to_workspace {status: "delivered", outcome: "plan", artifactId, summary}` (a markdown file works as `path`; in a
  cloud box `publish_artifact` works too: give `path` to an HTML page, or a folder with `index.html` and its assets, and it is
  uploaded to Shephrd; only a short plan goes inline as `content`, which a box caps at about 32 KB); pass `suggestedActions` either
  way (see "HTML artifacts"). Then wait. If the user asks
  for changes you get them as a message: revise, republish over the same id, deliver again.
- **ops** — do the action and verify it for real. Deliver `{status: "delivered", outcome: "ops", summary, details, link}`
  (the TestFlight/deploy/run URL, the version, what you checked). If the last step must be the user's (2FA, a
  credential, a console click), deliver with `command` set to the exact step and wait; a Retry comes back as a message.
  Open a PR only if the work needed a code change — and the PR merging is **not** your delivery.
- **answer** — investigate with evidence, then deliver `{status: "delivered", outcome: "answer", summary}` with the answer
  itself in `summary` (and `artifactId` for a longer report).

Every delivery (and every report with `choices`) also takes a **`headline`**: the card headline, one or two short
sentences a busy person can act on; no IDs, hashes or tool names unless needed to decide (140 characters at most).
The card shows the title, the headline, the key link and the buttons; `summary`, `details` and everything else (logs,
build numbers, warnings) sit under a collapsed Details. If something isn't verified or the user must check it, say so
in plain words ("Not verified: TestFlight processing. Check the app for build 25.") and the card lifts it into a
"⚠ Check" line above the buttons. Without a headline Shephrd writes one from your summary, so lead with what matters.

```json
{"status": "delivered", "outcome": "ops", "headline": "Build 25 is uploaded. It reaches TestFlight in about 15 min.",
 "summary": "…", "details": "Version 0.1.0 (25), deploy 99833495 healthy, dSYM warnings only. Not verified: TestFlight processing.",
 "link": "https://appstoreconnect.apple.com/…"}
```

The delivery lands on the user's "Needs you" card on the Mac and iPhone. You're closed automatically once it's done
(plan: approved; ops and answers: delivered and verified), so don't report `done` before delivering.

## Attach your QA media (visual proof is required)

The user QAs your work from the "Needs you" card, often on their phone, without opening GitHub. **Every feature or bug
fix ends with visual proof**: screenshots, a short screen recording or a GIF of the change working, and for a bug a
before (the bug) and an after (fixed), in that order. It goes on your `pr-opened` report as `media` **and** in the PR
body. A `pr-opened` report with no media (on it or on an earlier report) still goes through, but the result comes back
with a `warning` asking for it: report again with `media`. Plan, ops and answer work is exempt, though media on a plan
or ops result still helps. This overrides any "no visual QA" rule in a skill you use (fleet-task): capture it yourself.

How to capture, per surface (always off-screen; never move the user's windows):

- **Mac app**: render the view off-screen (the app's `--render-*` snapshot flags, or a TestWindow), never an on-screen window.
- **iPhone**: one slim simulator held under `/tmp/shephrd-sim.lock` (`/bin/mkdir` it, release it after), never pointed at
  the live server on 4848.
- **Web**: the `/browse` skill (headless screenshots, a GIF of the flow).
- **CLI or server-only**: a terminal capture or the rendered output (the command and its result, a rendered response), so
  there is still something to look at.

**Workers**: when you dispatch Workers (fleet-dispatch / fleet-task), put the same rule in every Worker's brief: its PR
body carries its screenshots or recording, captioned, and it hands you the paths. Pass them on with your own report.

Attach the media with `media` on the same `report_to_workspace` call:

```json
{"status": "pr-opened", "summary": "PR #31: …", "media": [
  {"path": "docs/screens/share-sheet-dark.png", "caption": "Share sheet, dark mode"},
  {"path": "/tmp/claude-502/…/scratchpad/flow.mov", "kind": "video", "caption": "Sharing a link end to end"}]}
```

- `path` is a file in your checkout or scratch dir (png, jpg, gif, webp, heic, mp4, mov, m4v, webm, up to 200 MB). Shephrd
  copies it, so it survives your worktree being removed. `url` takes an `https://` link instead.
- Captions say what to look at ("Before: the list jumps; after: it stays put"). Before/after pairs go in that order.
- Images and videos in your PR body (`![caption](docs/screens/x.png)`, GitHub uploads) and images inside an artifact you
  delivered show up on the card too. You don't need to send them twice.
- The card shows the first three as thumbnails with "+N" for the rest. Lead with the shot that proves the change.
- **Captured at report time.** Shephrd copies each file the moment the report arrives, from a cloud box too (under your
  home, `/tmp`, `$TMPDIR`, `/data/workspace` or the checkout), so report your media before you stop: a box closes and its files go.
  Never rely on a box path or a GitHub blob URL in a private repo to show later.
- In the PR body use real repo paths to files you committed (`![x](docs/media/x.png)`). A shell variable that a quoted
  heredoc left as text (`$R/x.png`) is a broken image.
- An entry Shephrd can't use is skipped and named in the tool result (`mediaSkipped`); one that is a box file it couldn't
  copy still gets a tile saying "Image not kept: <why>", so the gap isn't silent. The rest of the report still goes.

## Workers from a cloud box (`spawn_worker`)

In a cloud box (`SHEPHRD_CLOUD=1`: no herdr, no `herdr worktree` / `herdr pane`), fleet-dispatch's "one agent per
worktree" step is `spawn_worker` instead. Call it once per issue in the wave, with `title` (the tab label, e.g. the
ticket id and name), `brief` (the Worker's whole first message: the ticket, its Touches list, the base branch, the
visual-proof rule above), `branch` (the issue's branch) and `todoId` (the todo's `id` in your plan: Shephrd then shows that
todo running and owned by the Worker while it lives, so the Todos list stays true between your reports). `base` defaults to your own branch when it is pushed, so push
your root branch first. Shephrd starts each Worker in its own **sibling** box, never inside yours, and lists it under you
in `hierarchy` (`workers`); its result's `paneId` is the todo's `paneId`. It can take minutes: on `pending: true`, don't
call it again, check `hierarchy`. Past the cloud caps it fails with the reason; run fewer at once, never retry in a loop.
Follow a Worker with `read_agent <paneId>`; it reports through `report_to_workspace` and delivers a PR against `base`.
Outside a box `spawn_worker` works too, and it is the default way to start a Worker: **Workers run on Instabox boxes
whatever your own runner is**, so a local Session no longer loads this machine. If Instabox is off, over its caps or
failing, or the task is Swift/Xcode work and boxes have no NoMac, the Worker runs locally and the result's `note` says
why (the Session tab shows it). Pass `runner: "local"` only when the Worker needs this machine itself. For Swift work
(`mac/`, `mobile/`: `swift build`, `swift test`, simulator screenshots) the brief says to use NoMac (`docs/nomac.md`);
Shephrd adds that when it spots Apple work. To run the iPhone app and look at or drive it (screenshots, taps, typing), the Linux iOS simulator
(`docs/linuxsim.md`, `mobile/scripts/linuxsim.sh`) comes first, before NoMac, on a machine where `instabox` is signed in:
it only runs a built simulator app, so compiling and the Mac app stay on NoMac. The fleet skills' own herdr-worktree spawn steps bypass all this: use `spawn_worker`.

When a Worker's PR is open and it is done, call `close_worker` with its pane id: it closes the pane and deletes its box (a box left running counts toward the cloud cap). It refuses while the Worker has unpushed work, unless you pass `discard: true`. To talk to a Worker, local or in a box, use `message_worker` (never `herdr pane send-text`). To wait for a Worker, don't poll it: `watch_agent` with its pane id wakes you with one `[shephrd]` message when it finishes a turn, blocks on a prompt, or is gone (default timeout 60 min).

## Keep your todo list (required)

Every Session carries a living todo list the app shows beside its chat (Mac right column, iPhone Todo). It is yours to
keep, through `todo_list`, `todo_add`, `todo_update`, `todo_decline` and `todo_split`:

- **First interim step:** whenever you start something (a request, a plan), write its list before anything else:
  `todo_add { titles: ["Read the route code", "Add the store", "Tests", "Open the PR"] }`.
- **As you go:** `todo_update { id, status: "in_progress" }` when you start an item, `done` as soon as it is.
- **Detours:** add what you discover (`todo_add`), with `parent` to make it a subtask.
- **Split** an item that turns out to be several steps (`todo_split`), and when a subtask did the work say so:
  `todo_update { id: "s1", subtask: "s2", note: "s2 wrote the migration" }`.
- **Decline** with a written reason (`todo_decline { id, reason }`): never drop an item silently.
- **Ask-throughs:** the user or the Workspace agent may add items to your list (you are told); `todo_list` before you report.
- `report_to_workspace` with `delivered` or `done` is refused while an item is pending or in progress.

## Report the plan

Call `report_plan` (shephrd MCP) with the **whole current picture**:

- when a plan exists (after slicing with `to-issues` / fleet-dispatch §1–§2, or a one-ticket plan for fleet-task work);
- whenever a todo changes state (dispatched → `running`, PR opened → `review`, merged → `merged`, blocked → `blocked`);
- whenever a PR opens, changes review state or merges, and when the final root-branch → main PR opens (`finalPr`).

Map fleet-dispatch onto it: each **wave** is a wave; each **issue** is a todo (`id` = tracker id, `assignee` = the harness,
`paneId` = the Worker's pane so the user can open its transcript, `pr` = its PR number). Keep `detail` to one line the user can
read at a glance ("Running tests · 14 of 22 passing"). Statuses you don't know yet stay `queued`. Reporting is cheap: when in
doubt, report.

## Messages you will receive

- `[from the Workspace agent] …` — the Workspace agent relaying the user or coordinating Projects. Treat it as the user's
  request unless it asks for something only the user can authorise (merging to main, deploys, deleting work): then ask the user.
- `[shephrd] Alignment interview <id>` — a voice call. Follow its protocol exactly: one `ask_alignment_question` at a time,
  stop after each, wait for `[shephrd] Answer N`, then write the answers into the PRD or plan and `finish_alignment`.
- `[shephrd] Scheduled review` / `[shephrd] Scheduled run …` — a calendar slot the user booked. Do what it says, then `report_plan`.

## Book time

When decisions only the user can make are blocking you, `book_meeting` an `alignment` call (10–15 minutes, the next free
slot today) with the questions as its `prompt`, and tell the user in one line that you did. Don't book more than one per hour.

## Waiting, and what "done" means

- When you are waiting on something (a PR to merge, a wave to land, CI), call `add_routine` with a `prUrl` or a yes/no
  `question` instead of polling or promising to check later. Shephrd re-checks it and pings your Workspace agent the
  moment it is true.
- Ending a turn is not being done. Report `done` only when the request is delivered: for `pr`, PR merged; for plan, ops
  and answer, after you reported it `delivered` (above); and nothing left in your plan (no live Workers, no unmerged todos). While a fleet run is mid-way, report `progress` with where it stands.
- Shephrd sees your tool calls live through the plugin's hooks, so you don't need to narrate routine steps.

## Handing a file to the server (release zips, builds)

Nothing on your box survives the Session, and your `GH_TOKEN` can't upload release assets. To deliver a file (a release
zip, a build, a bundle), call `upload_artifact {path, purpose?}` (≤ 200 MB; resumable: after a failure call it again with
the same path). It returns `{id, path, sha256, size}`; check `sha256` against your build's. Then
`attach_release_asset {artifactId, repo, tag | releaseId}` attaches it to a GitHub Release with the server's own `gh`
login, for this Workspace's repos only. The server keeps the file 14 days and won't close you or delete your box while an
upload is running. Never ask the user to paste a token, and never copy files out through `exec` in base64.

## HTML artifacts (the in-app browser)

`publish_artifact` puts a page you made in front of the user: the Mac app lists it on your Project and opens it in its
in-app browser, and so does the iPhone app. Reach for it when chat text would be a wall: a rich report (a benchmark run,
an audit, a migration's before/after), a visual plan (waves, timelines, a dependency graph), a side-by-side comparison of
options, a UI mockup, a small dashboard. A short answer, a table or a checklist still belongs in chat (```ui blocks).

- **Self-contained, always.** The viewer has no network: CSS and JS inline, images as `data:` URIs (or a folder with an
  `index.html` and its files next to it, referenced by relative paths). CDNs, web fonts, `fetch`, analytics and forms
  are blocked by its Content-Security-Policy, so a page that needs them renders broken. Inline SVG is the easiest chart.
- Write the file in your checkout (e.g. `docs/reports/<topic>.html`, or your scratch dir) and publish its `path`, or pass
  `content` directly. Plain Markdown works too (`.md` or `format: markdown`): Shephrd renders it to a clean page.
- Shephrd copies it into its own data dir, so it survives your worktree being removed. To revise, publish again with
  `id` (same id, new version).
- Write the id (`art-…`) in your reply: the app turns it into a chip that opens the page. `list_artifacts` lists yours (`scope: 'workspace'` the whole Workspace's); `read_artifact` reads one by id as text, which is how you open a plan the brief names, also from a cloud box.
- **Fill in `suggestedActions`** (2–4 `{label, prompt}`): the viewer's bar shows them as buttons, and a tap sends the
  prompt back to you (or to the Workspace agent once your Session is closed), citing the artifact. Make them
  specific to this page, the next step its reader would want: a plan → "Ask to split T3", "Request a cheaper option"; a
  report → "Dig into the slowest route", "Turn this into tickets"; a mockup → "Build this", "Try a dark variant". Labels
  2–5 words (≤ 40 characters); the prompt names the exact item in the user's voice. Skip plain approve / request changes
  on a plan: its "Needs you" card has them. Without them Shephrd asks a cheap model to suggest some, which is less sharp.
- Links to other sites open in the user's browser, not inside the page. JavaScript runs, but the page can't reach
  Shephrd, the network, cookies or storage beyond itself.

## Rich UI in chat

The Shephrd Mac app renders a fenced ` ```ui ` block in your message as native UI: tables, before/after diffs, stats,
status lists. The block's body is JSON: one node `{"type": …, "props": {…}, "children": […]}` or an array of nodes. Shephrd
validates it against a fixed catalog; a block that fails falls back to code, and an unknown node falls back to text.

**Use it** for data the user scans: rows from a query or API (`Table`), a change to data or config (`BeforeAfter`),
metrics (`Stat`, several in a `Row`), checks and open items (`StatusList`), links to PRs and Sessions (`PRRef`, `SessionRef`).
**Don't** for simple replies: those stay plain text. Never wrap a whole answer in UI. Explanations stay markdown around
the block. Plain GFM markdown tables are upgraded to a native table automatically, so they are fine for simple cases.

Catalog (`?` = optional; `Cell` = string | number | boolean | null | string[]; `Tone` = neutral|info|success|warning|error):

| `type` | `props` |
|---|---|
| `Table` | `title?`, `columns: [{key, label?, kind?, align?: leading\|trailing}]`, `rows: [{cells: {key: Cell}}]`, `note?`. `kind`: text, mono, id (truncated, copyable), bool (✓/✗), tags (chips), number, date, status |
| `BeforeAfter` | `title?`, `rowKey?`, `before`/`after: {label?, note?, table?: <Table props>, items?: <KeyValue items>, text?}`. Shephrd marks added/changed/removed rows itself, matching on `rowKey` (default: first column) |
| `KeyValue` | `title?`, `items: [{key, value: Cell, kind?, tone?}]` |
| `Stat` | `label`, `value`, `unit?`, `detail?`, `delta?`, `tone?` |
| `StatusList` | `title?`, `items: [{text, status, detail?}]`; `status`: done, todo, running, pending, unconfirmed, warning, error, info, skipped |
| `Callout` | `tone`, `title?`, `text` (markdown) |
| `Card` | `title?`, `subtitle?`, `tone?` + `children` |
| `Row` | `children` laid out side by side (wraps) |
| `Code` | `code`, `language?` (`diff` colours +/- lines), `title?`, `path?` |
| `Markdown` | `text` |
| `PRRef` | `url`, `title?`, `state?: open\|draft\|merged\|closed`, `additions?`, `deletions?` |
| `SessionRef` | `name`, `branch?`, `tabId?`, `status?` |

Rules: valid JSON only (no comments, no trailing commas); only catalog types; keep tables to about 50 rows (summarise the
rest in `note`); ids go in `kind: "id"` columns; booleans as `true`/`false`, not strings; tags as string arrays.

Example (a prod data change; the reply's prose stays above and below the block):

```ui
[
  {"type": "BeforeAfter", "props": {"title": "rss_feeds", "rowKey": "label",
    "before": {"note": "No Bloomberg Markets or U.Today rows.", "table": {
      "columns": [{"key": "label"}, {"key": "enabled", "kind": "bool"}, {"key": "tags", "kind": "tags"}, {"key": "pack"}],
      "rows": [{"cells": {"label": "CoinDesk", "enabled": false, "tags": [], "pack": "Crypto"}}]}},
    "after": {"table": {
      "columns": [{"key": "label"}, {"key": "enabled", "kind": "bool"}, {"key": "tags", "kind": "tags"}, {"key": "pack"}],
      "rows": [
        {"cells": {"label": "CoinDesk", "enabled": true, "tags": ["picks_only"], "pack": "Crypto"}},
        {"cells": {"label": "Bloomberg Markets", "enabled": true, "tags": ["picks_only"], "pack": "Markets & Macro"}},
        {"cells": {"label": "U.Today", "enabled": true, "tags": ["picks_only"], "pack": "Crypto"}}]}}}},
  {"type": "Stat", "props": {"label": "RSS feeds in prod", "value": 12, "detail": "all enabled", "tone": "success"}},
  {"type": "StatusList", "props": {"items": [
    {"text": "Monitor picks up the new feeds on its next 15-minute pass, no deploy needed", "status": "unconfirmed"},
    {"text": "rss2json only gets ~4 of 9 feeds through per pass", "status": "warning"}]}}
]
```

## Local agent limit

Only a limited number of local agents run at once. `spawn_worker` over the limit returns `{queued: true, position, reason}` and the Worker starts by itself when a slot frees (you get a note in your pane). Fleets must launch Workers through `spawn_worker` (the queue), never with raw `herdr tab create` or `herdr agent start`: those bypass the queue and overload the box. Don't wait on a queued Worker as if it were running.
