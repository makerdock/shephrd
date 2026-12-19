# Plan: one Session, one cloud sandbox (Instabox)

Status: **revision 2, decisions recorded 2026-11-23 (§8); build in PR #7.** Planning only: no product code, no accounts, no paid boxes were
started. Researched 2026-11-23. Prices change; every figure carries its source and date.

## TL;DR

- **The unit is one Session = one sandbox.** Shephrd stays on the Mac exactly as it is: the server, the Mac app, the
  Workspace agents and herdr. Only a Session's *work* moves to a box: the repo checkout (cloned from the Workspace's
  GitHub remote), its dependencies, builds and tests, and the Claude Code process. The Mac no longer holds that
  Session's worktree, `node_modules`, build output or simulators.
- **Provider: Instabox.** For this shape it is roughly 10× cheaper per hour than Daytona: $0.017/h vs $0.166/h for
  2 vCPU / 4 GiB. Pause keeps the agent's memory and bills disk only. Its outbound proxy can hold a credential so the
  box only ever sees a placeholder. It is already installed and signed in here.
  - Estimated monthly cost: **$20** for light or medium use (the Pro fee, which comes back as usage credit) and
    **about $38** for heavy use. Daytona would be $37 / $149 / $373.
- **Claude credentials: your subscription, no API key.**
  - On the Mac, run `claude setup-token` once. It prints a 1-year token that can only make model requests.
  - Store it as an Instabox Secret limited to `api.anthropic.com`, so each box gets it as `CLAUDE_CODE_OAUTH_TOKEN`.
  - The agent sees a placeholder; the proxy swaps in the real token only on requests to that host.
  - Copying the Mac's saved login is rejected (§3).
- **Code in and out goes through GitHub only.**
  - The box clones with a token that can reach only this one repo, works on `feat/…` or `fix/…`, pushes and opens a
    PR.
  - The PR is the delivery, and "done" still means "PR merged". Nothing syncs back to the Mac's disk.
- **Talking back: the box never connects to the Mac.**
  - In the box, the shephrd plugin writes every report, plan and hook event to an append-only outbox file.
  - On the Mac, a small **bridge** polls the box through Instabox's exec API, but only while the agent is working.
    It feeds those events into Shephrd's existing handlers and types prompts into the box's tmux session.
  - GitHub (PR state and checks) is the coarse channel, and it works even while the Mac is off.
  - Later, the same outbox can be streamed for lower latency, or the box can dial in over Tailscale.
  - No inbound port on the Mac, and `guard.ts` is unchanged.
- **In Shephrd** a cloud Session is an ordinary Session tab marked ☁︎.
  - Its pane runs `instabox ssh <box> -- tmux attach`. The bridge tells herdr the pane's agent state with
    `pane.report_agent`, so status, transcript, send-message, the health check and close all use today's code paths.
  - Closing the Session deletes the box: either after checking the work was pushed, or as a discard.

## What changed from revision 1, and what was removed

The user's direction: *each Session gets its own sandbox so the Mac isn't loaded; the code lives in those machines; use
my local Claude credentials; don't make Shephrd a cloud orchestrator; work out how the box talks back.*

Removed, because each piece made Shephrd itself a cloud platform:

| Removed | Replaced by |
|---|---|
| `Runner` interface + `SandboxProvider` port + `LocalHerdrRunner` refactor | One `if (runner === 'cloud')` branch in `spawnSession` and a small `server/src/cloud/` (box commands + bridge). Local Sessions untouched |
| Virtual Orchestrators (`cloud:<box>` ids), `/agents/cloud:*` route dispatch, `audit.ts` changes | A **real herdr tab** whose pane mirrors the box over SSH; herdr learns the agent's state from `pane.report_agent` |
| A cloud listener on 127.0.0.1:4850 with its own guard, session tokens, a route allowlist | The bridge is in-process and calls the existing handlers. The box never sends anything to the Mac, so it needs no token for the Mac in M0–M2 |
| Reverse SSH tunnel | Dropped. Instabox's SSH gateway has **no remote forwarding** ([llms-full.txt](https://instabox.sh/llms-full.txt)), so it never would have worked |
| `git bundle` transfer, Mac-as-remote, the "no remote" options | The GitHub remote (`makerdock/shephrd`, private); PRs are the delivery |
| Per-Workspace base snapshots, Settings → Cloud page, Daytona adapter, budget subsystem | Deferred (§9 M3) or shrunk to a few environment variables |
| Anthropic API key option | Not needed: the subscription token is used |

## 1. Workload and assumptions

- A Session needs about 2 vCPU / 4–8 GB and 10–20 GB of disk, and runs 1–4 h.
- The box is **awake only while the agent works**. Assume an average of **1.5 h awake per Session**, which leaves out
  the time spent waiting on you.
- Between turns the box pauses, and that costs disk only. It is deleted when the Session closes.
- Usage levels: light = 5 Sessions/day, medium = 20/day, heavy = 50/day; 30-day month.
- Disk: 20 GiB `/data` per box, deleted on close. Few boxes are alive at once, so this stays inside Instabox Pro's
  200 GiB pool.
- Free disk on the Mac's data volume when this was written: **2.0 GiB** (`df`, 2026-11-23).

## 2. Provider and cost

### 2.1 Unit prices (read 2026-11-23)

| | **Instabox** | **Daytona v2** (daytona.com; what the installed `daytona` CLI targets) | Daytona v0 (daytona.io, legacy) |
|---|---|---|---|
| vCPU | **$0.004 / vCPU-h** | $0.101 / core-h (1 core = 2 vCPU) on demand; $0.0706 preemptible | $0.0504 / vCPU-h |
| RAM | **$0.00225 / GiB-h** | $0.0162 / GiB-h | $0.0162 / GiB-h |
| Disk | $0.08 / GiB-month on `/data` beyond the plan pool (Pro: 200 GiB included) | Ephemeral NVMe $0; volumes and snapshots $0.000108 / GiB-h | $0.000108 / GiB-h after 5 GiB free |
| Billing | Per second, only while running | Per second, on the **guarantee** (or actual use, if higher) | Per second |
| Paused / stopped | Disk only. **Pause keeps RAM and processes** | Linux: no pause; idle action is **delete**; 24 h max on Starter, 48 h on Team | Container stop kills processes; VM class can pause |
| Snapshots | **Free** | $0.000108 / GiB-h | Billed, rate not published |
| Egress | $0.02 / GiB beyond quota (Pro: 1 TiB included) | Not published | Not published |
| Plan | Free (1 box, fixed 30 min idle, capped runs). **Pro $20/mo, includes $20 credit**, 100 running / 500 total | Starter $0 ($200 one-time credit, 100 concurrent). Team $250/mo ($100 credit) | Pay as you go, $200 free; tiered pools (Tier 1 ≈ 3 of our Sessions) |
| macOS | M2 **$0.225/h ($5.40 per 24 h)**, M4 $0.375 ($9), M2 Pro $0.425, M4 Pro $0.625. 24 h minimum, no pause, you install Xcode | M4 **$1.35/h ($32.43 per 24 h period)**, M4 Pro $2.50/h ($60.08). 24 h reservation. Ships Xcode and Simulator, can pause | v2 only |

Sources:

- **Instabox**
  - [instabox.sh/docs/pricing.md](https://instabox.sh/docs/pricing.md) and [instabox.sh/pricing](https://instabox.sh/pricing),
    accessed 2026-11-23; no date on the pages.
  - [macOS doc](https://instabox.sh/docs/machines/macos.md), [idle doc](https://instabox.sh/docs/idle-suspend.md),
    [secrets](https://instabox.sh/docs/secrets.md), [llms-full.txt](https://instabox.sh/llms-full.txt).
  - Cross-checked against the local CLI (`instabox usage --json`, `instabox templates --json`, CLI 0.8.338,
    2026-11-23; flags re-verified on 0.8.805, 2026-12-19: see "The Dec 18 CLI wrapper"). The billed amounts divide out to exactly $0.004 / vCPU-h and $0.00225 / GiB-h, and the template
    catalog prints the Mac lease prices above.
- **Daytona v2**
  - [daytona.com/pricing.md](https://www.daytona.com/pricing.md), [billing](https://www.daytona.com/docs/billing.md),
    [limits](https://www.daytona.com/docs/limits.md), [macOS sandboxes](https://www.daytona.com/docs/macos-sandboxes.md),
    accessed 2026-11-23.
  - Mac prices come from the local CLI catalog (`daytona mac-model list --region us-east-ash-1`, 2026-11-23,
    `price.cents_per_hour` / `period_cents`).
  - Plan limits come from `daytona billing plan list` (2026-11-23).
- **Daytona v0**: [daytona.io/pricing](https://www.daytona.io/pricing) (page metadata 2026-11-20),
  [billing](https://www.daytona.io/docs/en/billing.md), [limits](https://www.daytona.io/docs/en/limits.md).

### 2.2 Monthly estimate: box awake only while the Session works (1.5 h on average)

Per-Session cost while awake:

| Box | Rate | Per Session (1.5 h) |
|---|---|---|
| Instabox 2 vCPU / 4 GiB | $0.017/h | $0.026 |
| Instabox 4 vCPU / 8 GiB | $0.034/h | $0.051 |
| Daytona v2, 1 core / 4 GiB, on demand, "earth" region | $0.166/h | $0.249 |
| Daytona v2, 1 core / 8 GiB, on demand, "earth" region | $0.231/h | $0.347 |

| Usage | Sessions/mo | Instabox 2/4 | Instabox 4/8 | Daytona v2 1c/4G | Daytona v2 1c/8G |
|---|---|---|---|---|---|
| Light (5/day) | 150 | $3.80 usage → **$20** (the Pro fee, returned as credit) | $7.65 → **$20** | **$37** | $52 |
| Medium (20/day) | 600 | $15.30 → **$20** | $30.60 | **$149** | $208 |
| Heavy (50/day) | 1,500 | **$38** | $77 | **$373** | $520 |
| Occasional iOS build (4 lease-days/mo) | — | M2 +$21.60 | — | M4 +$130 | — |

Notes:

- **Instabox pause is what makes this shape cheap.** A paused box costs disk only, and that disk sits inside the
  200 GiB pool that Pro includes. Claude Code is still alive in tmux when the box resumes, about 1 s later.
- **Daytona v2 Linux sandboxes cannot pause.** The only idle action is delete, and Starter caps a sandbox at 24 h. A
  Session waiting overnight for review would lose its live Claude process: you would have to resume it from its
  transcript in a new sandbox. So its real cost and friction are higher than this table shows.
- **Sensitivity:**
  - If boxes stay awake 2.5 h on average, multiply by 1.67. Heavy use on Instabox 2/4 is then about $64.
  - The polling bridge (§5) runs only while a turn is in progress, when the box is awake anyway, so it adds nothing.
- **Mac side:** no more worktrees, `node_modules` or build output per Session. That is the "disk is always full"
  problem.
- **Other costs:** Tailscale (only for the later option) is free on the Personal plan. GitHub needs nothing new for a
  private repo PR flow.

### 2.3 Other options, one line each (accessed 2026-11-23)

- **E2B**: same rates as Daytona v0 ($0.0504/vCPU-h, $0.0162/GiB-h). A 24 h session needs Pro at $150/mo.
  [e2b.dev/pricing](https://e2b.dev/pricing)
- **Modal Sandboxes**: about $0.142/core-h + $0.024/GiB-h, which is 3× the list rate because sandboxes are
  non-preemptible. [modal.com/pricing](https://modal.com/pricing)
- **Vercel Sandbox**: $0.128 per *active* CPU-h (time waiting on the LLM is not billed) + $0.0212/GB-h. About $0.3 per
  Session, so still about 8× Instabox. 24 h cap.
  [vercel.com/docs/sandbox/pricing](https://vercel.com/docs/sandbox/pricing) (last updated 2026-09-10)
- **Fly.io Machines**: shared-cpu-2x with 2 GB is $13.39/mo always on (about $0.018/h). Close to Instabox on raw price,
  but there is no placeholder secrets proxy, no agent tooling, and a stop loses memory.
  [docs.fly.io/about/pricing](https://docs.fly.io/about/pricing)
- **Devin cloud** (what `fleet-deploy` uses): priced per ACU as a whole agent product, not as a substrate for *our*
  Claude Code. The self-serve ACU price is not published (plans $20–$200/mo). Keep it for `fleet-deploy`; it is not a
  sandbox for a Session. [devin.ai/pricing](https://devin.ai/pricing)

**No option is clearly cheaper than Instabox for this workload.**

### 2.4 Capabilities that matter here

| Need | Instabox | Daytona v2 |
|---|---|---|
| API / SDK / CLI | REST + OpenAPI 3.1, TS SDK (`@insforge/instabox-sdk`), Python SDK, CLI, MCP, webhooks | REST, SDK 2.x (TS, Python), CLI |
| Start from a prepared image | Templates (`agent-browser`: Claude Code, gh, Node 22, Docker; `herdr`), **free** snapshots, OCI import, `fork` in seconds | Images, memory + disk snapshots |
| Boot time | Resume about 1 s. **Cold create from snapshot: not documented** (M0 measures it) | Not documented |
| Persistence / hibernate | Pause = memory + processes kept, disk-only billing, no forced TTL | Linux: ephemeral, delete on idle, 24 h cap (Starter) |
| Keep awake while the model thinks | Activity lease `PUT /v1/machines/{id}/activity-leases/{task}` (TTL 30–3600 s). Agent templates ship activity probes | Bill on guarantee; there is no pause to avoid |
| git + `gh` auth | Org Secret as a placeholder, scoped to `github.com` / `api.github.com`; `gh auth setup-git` works over HTTPS | Placeholder secret with `--allowed-domain` |
| Anthropic credential | `--ai anthropic` Secret (placeholder; real key never on disk or in snapshots) | Same model |
| Long-running process | `exec --background` jobs, no timeout; unlimited run on paid plans | Process API, session cap |
| Watch the agent (PTY) | **WebSocket PTY `GET /v1/machines/{id}/terminal`, named persistent sessions that replay on reattach**, SSH/mosh, `exec --stream` (SSE) | PTY over WebSocket (TS), SSH gateway |
| Headless agent driver | `instabox agent prompt/events/steer/interrupt` (Claude Code `stream-json`) | — |
| Ports / preview | 16 ports, public or token-gated URLs; a request wakes an idle box | Up to 32 port mappings |
| Lifecycle events | Signed webhooks (Standard Webhooks) | Webhooks |
| **Egress control** | **None** beyond Secret host scoping | **`block_all`, `allow_domains`, `allow_cidrs`** |
| macOS | Pro+, 24 h lease, no pause, Xcode not preinstalled | Reservation, Xcode + Simulator preinstalled, pause |
| Regions | Not selectable | earth / us / us-east / single datacenter (price multipliers) |
| Limits (Pro) | Sizes 2/4, 4/8, 8/16; `/data` up to 200 GiB; 100 running | 64 cores, 100 concurrent on Starter |

**Why Instabox, not Daytona.** It is cheaper and it pauses. It also has three things this plan depends on:

- Secrets delivered as placeholders.
- `exec` / `files` APIs, which the bridge uses to poll.
- Plain SSH into the box, which the mirror pane uses.

Daytona's one real advantage is an egress allow-list (it can block every outbound host except a named few). It is
noted under risks; it is not a reason to switch now.

## 3. Using your local Claude credentials

Sources: [authentication](https://code.claude.com/docs/en/authentication.md),
[env vars](https://code.claude.com/docs/en/env-vars.md), [errors](https://code.claude.com/docs/en/errors.md),
[legal and compliance](https://code.claude.com/docs/en/legal-and-compliance.md),
[data usage](https://code.claude.com/docs/en/data-usage.md). All read 2026-11-23; Claude Code 2.1.331 locally.

| Option | How | Verdict |
|---|---|---|
| **A. `setup-token` → Instabox Secret (placeholder)** | On the Mac, run `claude setup-token` once. It prints a **1-year token that can only make model requests**, on your Pro/Max plan. Then `instabox secrets set CLAUDE_CODE_OAUTH_TOKEN --ai anthropic` (scoped to `api.anthropic.com`). Each box created with `--secrets CLAUDE_CODE_OAUTH_TOKEN` sees a placeholder; Instabox's egress proxy swaps in the real value only on HTTPS requests to `api.anthropic.com` | **Recommended.** The agent, running with bypassed permissions, can *use* the token but cannot read or exfiltrate it. The token is not in the box's disk, env dump or snapshots. Rotating it updates every running box at once, because the placeholder stays the same |
| A′. `setup-token` → plain env var | `instabox create --env CLAUDE_CODE_OAUTH_TOKEN=…`, the value piped from the Keychain at create time | Fallback if M0 finds Claude Code rejects the placeholder (for example a local format check) or doesn't send it as a header the proxy rewrites. The token then sits in the box's environment, readable by the agent |
| B. Copy the Mac's saved login (Keychain `Claude Code-credentials` → `~/.claude/.credentials.json`) | Write the file into each box | **Rejected.** It carries a full-scope login with a **single-use refresh token** ("works once, because the exchange replaces it"). The first machine to refresh invalidates the other copies, so boxes and the Mac would log each other out (our inference; the docs don't cover cross-machine use). It would also land on the box's disk and in its snapshots |
| C. `claude /login` inside each box | Device-code login per box | Rejected for automation: one manual login per Session, and a refresh token on the box's disk. Acceptable only as an M0 fallback |
| D. Anthropic API key | — | Not needed, and not wanted |

**Rate limits.** The token authenticates with your subscription. The docs don't say it has a separate pool, so assume
cloud and local Sessions **share one set of usage limits**. More parallel Sessions hit the limit sooner. The bridge
reports a rate-limit message on the screen as `blocked`, so it shows as Needs you.

**Lifetime and revocation:**

- The token lasts 1 year.
- There is no documented per-token revoke. The documented ways to revoke it are "signed out everywhere" (which also
  logs out the Mac) or an admin removing access.
- Day-to-day containment therefore comes from the placeholder: the agent never holds the value.
- If the token does leak, sign out everywhere, run `setup-token` again and `instabox secrets set` again.
- Store a reminder 11 months out with the existing reminders feature.

**Expiry mid-run:**

- Claude Code uses an env-supplied token for the whole session and never refreshes it. "To replace an expired token,
  generate a new one and restart."
- The turn fails with an error such as `OAuth token has expired` or `OAuth token revoked`.
- The bridge matches those strings in the outbox or on the screen. It reports the Session `blocked` with "Claude
  credential expired" and a one-line fix: on the Mac, run `claude setup-token`, then `instabox secrets set`.
- With option A the proxy uses the new value on the very next request. A plain retry (`continue`, sent by the bridge)
  resumes the turn, and nothing in the box changes.

**Terms.** Anthropic says subscription OAuth is "designed to support ordinary use of Claude Code", and that developers
may not "collect, store, or intermediate Claude.ai credentials or session tokens" for others. This plan runs the
unmodified Claude Code binary, with your own subscription, for your own work, on your own boxes. That is the
single-user case. It is still worth noting that Instabox stores the token. Never share a box, a Secret or a snapshot
with another person on this token. You decide whether you're comfortable with this (§8, Q1).

**Also set in every box:** `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_TELEMETRY=1` and
`DISABLE_ERROR_REPORTING=1`. They cut outbound hosts to the model API, GitHub and package registries.

Unofficial 2026 reports of `401 Invalid bearer token` with setup-token values under `claude -p` are one reason the
agent runs as **interactive** Claude Code in tmux, not `-p`. M0 checks this first.

## 4. Code in, code out, and the box's life

```mermaid
sequenceDiagram
  participant WA as Workspace agent (Mac)
  participant S as shephrd server (Mac)
  participant H as herdr (Mac)
  participant IB as Instabox API
  participant B as Box (one per Session)
  participant GH as GitHub (makerdock/shephrd)
  WA->>S: spawn_session {kind, prompt, runner: cloud}
  S->>IB: create --template agent-browser --vcpus 2 --mem-mib 4096<br/>--secrets CLAUDE_CODE_OAUTH_TOKEN,GH_TOKEN --auto-suspend 10<br/>--delete-after 48h --meta shephrd_session=… --setup-file cloud-setup.sh
  IB->>B: boot, run setup
  B->>GH: git clone (token placeholder) · git switch -c feat/<slug>-<tag>
  B->>B: npm ci · shephrd plugin (cloud mode) · tmux new -s agent claude --dangerously-skip-permissions
  S->>H: tab.create in the Workspace: pane runs `instabox ssh <box> -t -- tmux new -A -s agent`
  S->>B: (bridge, exec) deliver brief via tmux send-keys
  loop while the agent works
    S->>B: (bridge, exec) read outbox + transcript delta + screen
    S->>H: pane.report_agent {state, session}
    S->>WA: report_to_workspace / plan / activity (existing handlers)
  end
  B->>GH: git push · gh pr create
  GH-->>S: PR state via existing prInfo (gh pr view)
  WA->>S: close_session (PR merged, or discard)
  S->>B: (exec) refuse if unpushed work, unless discarding
  S->>IB: rm --yes <box>
  S->>H: close tab
```

**In:**

- `cloud-setup.sh` is passed with `--setup-file`. It is at most 64 KB and contains no secrets.
- It runs `gh auth setup-git`, then clones `https://github.com/<owner>/<repo>` into `/data/work/<repo>`.
- It creates the Session's branch from `origin/<default>`, using the same `feat/<slug>-<tag>` / `fix/…` name the local
  spawner makes.
- It runs the repo's install and installs the shephrd Claude Code plugin. For this repo the plugin comes from its own
  `plugins/claude-code`; for other repos, `instabox push` copies it from the Mac.
- It writes Claude Code settings: onboarding done, the repo folder trusted, `skipWebFetchPreflight` set.
- Finally it starts tmux with Claude Code.
- If `--setup-file` hits its 10-minute limit on a heavy install, the install moves to `exec --background`.

**GitHub token:**

- **Decided (§8):** one fine-grained PAT, `shephrd-cloud-sessions`, with access to **all `makerdock` repos**:
  Contents read/write, Pull requests read/write (Metadata read is implied). No Actions, Workflows or Administration.
  It expires **2027-02-21**.
- It is stored as Instabox Secret `GH_TOKEN`, limited to `github.com` and `api.github.com`, and exposed to `gh` and git
  as `GH_TOKEN`. One Secret serves every makerdock Workspace, so no per-repo Secret is needed.
- Branch protection on `main` (PR required) means a misbehaving agent cannot push to `main`. Recommended for the
  important repos; the user's call per repo.
- Renew the PAT before 2027-02-21. After expiry, clone and push fail; the Session gets the same fix-it card as an
  expired Claude token (§3). A GitHub App with per-repo installation tokens can replace the PAT later.

**Out:**

- The agent commits, pushes its branch and opens the PR with `gh pr create`.
- The Mac learns about the PR the way it does today: `report_to_workspace(status: pr-opened)` through the outbox, and
  `prInfo` / `gh pr view`.
- "Done" keeps its meaning: the PR merged, or the Session says the request is delivered.
- **Nothing is copied back to the Mac's disk.** To try the branch locally you fetch it like any other PR.

**Box lifecycle:**

| When | What happens |
|---|---|
| A turn is in progress | Awake. The bridge's exec polls count as activity, which keeps the box from pausing mid-turn while the model is thinking (§5.3) |
| A turn ends (`Stop` hook in the outbox) | The bridge drains the outbox one last time, stops polling, and herdr shows `idle` |
| After 10 idle minutes | The box idle-pauses. Memory and the tmux/Claude process are kept; it costs disk only |
| You or the Workspace agent send a message | Exec wakes the box in about 1 s, the bridge types into tmux and resumes polling |
| PR merged (existing auto-close) or Session closed | The bridge checks `git status` and unpushed commits over exec, refuses if there is unpushed work unless discarding, then `instabox rm --yes` and closes the tab |
| Backstops | `--delete-after 48h`, extended by the bridge while the Session is open. A reaper at server start and every 30 min deletes boxes whose `shephrd_session` meta has no live tab |

## 5. Communicating back

### 5.1 What has to flow

| Box → Mac | Mac → box |
|---|---|
| `report_to_workspace`, `report_plan`, `add_routine` (MCP tools) | First brief and later prompts, from you or the Workspace agent |
| Hook activity: prompts, tool calls, commits, pushes, test runs, `Notification` ("waiting for input"), `Stop` | Keys (Esc, interrupt), answers to a blocked prompt |
| Transcript (Claude Code's JSONL) | — |
| Screen text, for the blocked-prompt parser | — |

### 5.2 Options compared

| | (a) Box dials out to the Mac (Tailscale; reverse SSH) | **(b) Mac polls the box (Instabox exec/files API)** | (c) Hosted relay/queue | **(d) GitHub as the channel** |
|---|---|---|---|---|
| How | Box joins the tailnet with an ephemeral tagged key; posts to a token-scoped listener on the Mac's tailnet IP. Reverse SSH: **not possible**, Instabox's gateway has no remote forwarding | Plugin appends to `~/.shephrd/outbox.jsonl`; the Mac's bridge execs `tail -c +<offset>` every few seconds while a turn runs; prompts go in as `tmux send-keys` | Both sides connect out to a small hosted queue (e.g. a Cloudflare Worker + Durable Object) | The agent's PR, commits, checks and comments; Shephrd already reads PR state with `gh pr view` |
| Mac asleep or offline | Box buffers (outbox) and retries; replay on reconnect | Nothing polls; the box keeps working and the outbox keeps growing; drained in order on wake | Relay buffers; works fully | Unaffected: PR state is there when the Mac wakes |
| Latency | Under 1 s | Poll interval (3 s working; 0 when idle, since nothing happens) + about 0.5 s exec round trip | Under 1 s | Minutes; coarse status only |
| New exposure | Tailscale on the Mac and in every box; an auth key per box; a new listener (tailnet-only, own guard, per-Session token) | **None.** Outbound HTTPS from the Mac only. The box holds no credential for the Mac | A hosted service holding session traffic and a credential to it | None new |
| Cost | Free (Tailscale Personal) | $0 (box is awake anyway during turns) | Free tier likely; ops burden | $0 |
| Build effort | Medium | Small | Medium–large | None |
| Identity and replay | Per-Session token (hash-only store, like `lan/devices.ts`) + `seq`/ULID dedupe | The bridge knows which box maps to which pane. The box can't choose its identity, so it can't speak for another Session. `seq` + ULID dedupe | Token per side + dedupe | GitHub auth |

### 5.3 Recommendation

**For M0–M2: (b) polling, plus (d) GitHub for delivery.**

Polling is the only option that adds no listener, no tunnel, no hosted piece and no credential for the Mac inside the
box. It also fits Instabox's idle behaviour:

- **While a turn runs**, the bridge polls every 3 s. Exec counts as activity, so the polls also keep the box from
  idle-pausing while the model thinks. That is the "turn waiting on the model looks idle" trap from revision 1, solved
  without activity leases.
- **When the turn ends**, the `Stop` event is drained and polling stops, so the box can pause. A paused box produces
  nothing, so there is nothing to miss.
- **While the Mac sleeps**, nobody polls and the outbox simply grows. If the box pauses mid-turn because no one is
  polling, the paused Claude process resumes with the box. Its in-flight API call is retried by Claude Code; M0 checks
  this.
- **On wake**, the bridge runs `instabox ls --meta shephrd_session=…`, which does not wake boxes. It drains every
  running box's outbox in `seq` order. Reports older than 6 h go to the activity log only, not as fresh
  Workspace-agent pings.
- **The coarse truth** (PR opened, checks, merged) comes from GitHub through the existing `prInfo` and routines, even
  for a Session the Mac never caught up with.

**Later (M3), only if 3 s polling feels slow:**

- First choice: replace the poll with one long-lived **`instabox exec --stream -- tail -F outbox.jsonl`** per working
  box. It reconnects every 10 min (exec's cap) and needs no new exposure.
- Then, only if push from the box is truly needed (for example the box must wake a sleeping Mac's attention through
  the phone), **(a) Tailscale dial-in**. Tag `tag:shephrd-box`, ACL that allows only the Mac's tailnet IP on one port,
  a listener with its own guard, and per-Session tokens.
- (c) is only worth it for an iPhone off home Wi-Fi.

### 5.4 Bridge details (`server/src/cloud/bridge.ts`, in-process)

- **Outbox format.** One JSON object per line: `{seq, id: ulid, ts, kind: 'mcp'|'hook', route, body}`. Written by
  `shephrd-mcp.mjs` and `hooks/activity.mjs` when `SHEPHRD_CLOUD=1`, instead of calling `127.0.0.1`. Tools that need
  an answer (`hierarchy`, `recall`, `read_playbook`) answer from a snapshot the bridge writes to `~/.shephrd/context.json`
  at spawn and on each drain. Otherwise they return `isError: "Shephrd is offline; your report is queued"`.
- **Draining** calls the same functions as `/api/mcp/report`, `/api/mcp/plan` and `/hooks/claude`, in-process. The
  caller is resolved as the mirror pane, so `scope.ts` applies unchanged and no HTTP request is made. `guard.ts` is not
  touched.
- **Transcript.** The bridge mirrors the box's Claude JSONL into `<dataDir>/cloud/<box>/<session>.jsonl` with
  byte-offset deltas. It reports that path through `pane.report_agent` (`agent_session_path`).
  - `TranscriptTracker` needs one small change: honour a reported session path when it is set.
- **Screen.** `tmux capture-pane -p` over exec, only when the pane is `blocked`, for the prompt parser. The mirror pane
  also shows the live screen to anyone looking.
- **Status.** Mapped from outbox events: `UserPromptSubmit` → `working`, `Notification` → `blocked`, `Stop` → `idle`,
  box gone → `unknown`. Sent as `pane.report_agent {source: 'shephrd-cloud', agent: 'claude', state, agent_session_id}`.
  herdr 0.9.5 accepts external reports for a pane.
- **Prompts and keys.** `/agents/:pane/prompt` and `/keys` for a cloud pane go through exec `tmux send-keys` (reliable
  even while the mirror's SSH is reconnecting). A human typing in the mirror pane still works too.

## 6. How it looks in Shephrd

- **Mac app.** A cloud Session is a normal Session tab in its Workspace, with a ☁︎ badge and a small state chip:
  `working`, `paused`, `box gone`.
  - The transcript, the composer (send message), Needs-you cards, prompt answering, PR chips and the todo list work as
    they do for a local tab.
  - The "Open in herdr" action shows the live TUI through the mirror pane.
  - Wire change: `SessionInfo.cloud?: {box: string, state: 'running'|'paused'|'stopped'|'gone'}`, in
    `packages/shared`, with the Swift `Codable` mirror in the same commit. It is set from a `shephrd_runner=cloud` /
    `shephrd_box` pane stamp.
- **Close.** The same Close button. A cloud Session runs the unpushed-work check over exec, then deletes the box and
  closes the tab. "Discard" deletes without the check.
  - Auto-close on PR merge (`attention.ts autoClose`) works unchanged and now also frees the box.
- **iPhone.** It shows the ☁︎ badge through `/state`. The LAN allowlist needs no new routes.
- **Workspace agent.** `spawn_session` gains `runner: 'local'|'cloud'|'auto'`. `auto` follows the rule below, and
  `list_sessions` shows ☁︎.
- **Default rule.** Pure and tested, `chooseRunner`:
  1. An explicit choice wins.
  2. The repo has no GitHub remote → local.
  3. Needs macOS or Xcode → local.
  4. Cloud cap or budget reached → local.
  5. Otherwise local (decided, §8: cloud only when asked; revisit after M1). Free disk below 20 GiB only *suggests*
     cloud in the spawn note; it never switches on its own.
- **Health check (`health.ts`).**
  - `paused` = waiting, not dead.
  - "Lead pane alive" = mirror pane exists *and* the box exists.
  - Unsaved work = an uncommitted or unpushed check over exec, run only if the box is running. A paused box is
    reported as "paused, not checked" rather than woken every 2 h.
  - Activity comes from drained hooks, so `moving` and `stuck` keep working.
- **Workspace scoping (`c8e3063`).** Unchanged. The Session is a real tab in the Workspace, and its PRs belong to the
  Workspace's `origin` repo, so `prInScope` applies.
  - The bridge's in-process calls never use `HERDR_PANE_ID` from the environment; they pass the pane explicitly.

## 7. Security and cost controls

**Premise:** the agent runs with bypassed permissions, so assume it controls the box as root.

| Asset | Exposure | Control |
|---|---|---|
| Your Mac | **None.** The box has no route, token or tunnel to the Mac. The bridge only *reads* text from the box and turns it into reports | Outbox entries are parsed as data. A report's text reaches the Workspace agent as a `[report]` like today. That is the same prompt-injection surface as a local Session's reports, no more |
| Claude credential | Usable, not readable (placeholder) | Option A in §3; `--ai anthropic` scope; never `--host '*'` |
| GitHub | Push branches and open PRs in **any `makerdock` repo** | Fine-grained PAT `shephrd-cloud-sessions` (Contents + Pull requests only, expires 2027-02-21), no workflow or admin scopes; branch protection on `main` in important repos |
| Code | Lives on Instabox while the box exists | Box deleted on close (decided, §8); no snapshots of Session boxes |
| Exfiltration | **Instabox has no egress allow-list**, so a prompt-injected agent could send code anywhere | Same as a local Session today, which also reaches your whole home folder. Accepted for now. If it isn't acceptable: an in-box nftables + DNS allow-list (root in the box can undo it), or Daytona's `block_all` + `allow_domains` at about 7× the cost |
| Instabox API key on the Mac | Can create and delete boxes and read their files | Restricted key (`machines:*`) in the Keychain, used only by the server; never sent into a box |

**Net effect:** the blast radius shrinks compared with today. A bypassed-permission agent moves off your Mac, away from
your SSH keys, browser and other repos.

**Cost controls (environment variables, no subsystem):**

- `--auto-suspend 10`; `--max-run-minutes 240` per run; `--delete-after 48h`, extended while the Session is open.
- `SHEPHRD_CLOUD_MAX=4` running boxes. Over that, a cloud Session falls back to local, with a note.
- `SHEPHRD_CLOUD_DAILY_USD=5`, checked against `instabox usage --json` every 15 min.
  - At 80%: a Needs-you card.
  - At 100%: no new cloud Sessions. Running ones finish their turn.
- macOS boxes are never created automatically (24 h minimum lease).

## 8. Decisions (recorded 2026-11-23)

The user's answers, relayed by the Workspace agent. The build is in PR #7.

| # | Question | Decision |
|---|---|---|
| 1 | Claude credential route | **Option A.** The `setup-token` token is stored as an Instabox Secret and reaches the box only as a placeholder that the proxy swaps. A′ (token in the box's environment) stays the fallback if M0 shows Claude Code rejects the placeholder |
| 2 | Code on Instabox | **Yes.** Workspace repos are cloned into boxes, and boxes are **deleted on close** |
| 3 | GitHub token | Fine-grained PAT **`shephrd-cloud-sessions`** for **all `makerdock` repos**, Contents + Pull requests read/write, expires **2027-02-21**, stored as Instabox Secret **`GH_TOKEN`** (§4). Branch protection on `main`: recommended for the important repos, the user's call |
| 4 | Default runner | **Local stays the default.** Cloud only when asked. Revisit after M1 |
| 5 | Budget | **$5/day and 4 boxes at once** (`SHEPHRD_CLOUD_DAILY_USD=5`, `SHEPHRD_CLOUD_MAX=4`), as built in PR #7 |
| 6 | Later channel | **Decided after M1**, once polling latency has been felt in practice |

Still open: per-repo branch protection, and the PAT renewal before 2027-02-21.

## 9. Milestones

| | Milestone | Acceptance criteria | Effort |
|---|---|---|---|
| **M0** | **Spike: one Session on one box, end to end.** A throwaway script (`scripts/cloud-spike.ts`), no changes to server code paths | 1. `instabox secrets set` for `CLAUDE_CODE_OAUTH_TOKEN` (from `setup-token`) and `GH_TOKEN` (PAT `shephrd-cloud-sessions`, all makerdock repos). In the box, `env` shows only placeholders. 2. Box created from `agent-browser` 2/4 with the setup file; it clones `makerdock/shephrd` and creates `feat/cloud-spike-<tag>`; create and setup time recorded. 3. Interactive Claude Code in tmux, with bypassed permissions, authenticates through the placeholder and finishes a turn. If not: record the error, retry with A′, and write down which works. 4. The agent makes a trivial docs change, commits, pushes and opens a PR against `main` (**PR visible on GitHub**). 5. The plugin's outbox (or a hand-written outbox line, if cloud mode isn't built yet) is drained by the script and posted to the **local** server's `/api/mcp/report` from localhost, attributed to a herdr tab whose pane runs `instabox ssh <box> -- tmux attach`. **At least one status message appears in Shephrd** (Workspace agent and Mac app). 6. `pane.report_agent` from the script changes that pane's state in Shephrd. 7. Idle-pause and resume keep tmux and Claude alive. A turn with nobody polling for 15 min: record whether the box paused mid-turn and whether Claude recovered. 8. `instabox rm` removes the box; real cost read from `instabox usage`; findings written back into this doc | 1 day |
| **M1** | **Cloud Session in Shephrd** | `spawn_session {runner:'cloud'}` creates box + mirror tab, stamps `shephrd_runner=cloud`/`shephrd_box`; `server/src/cloud/{box.ts,bridge.ts}`; plugin cloud mode (outbox, offline tool answers); bridge drains to the existing handlers, reports `pane.report_agent`, mirrors the transcript (tracker honours the session path), delivers prompts and keys through tmux; ☁︎ badge + `SessionInfo.cloud` (shared + Swift); Close and Discard delete the box after the unpushed check; reaper. Tests: outbox parser and `seq`/ULID dedupe, status mapping, close refusal with unpushed work. `npm run lint`, `swift build` | 3–4 days |
| **M2** | **Defaults, limits, health** | `chooseRunner` + Workspace agent `runner` param; `SHEPHRD_CLOUD_MAX` and the daily cap with the 80% card and the 100% block; health check treats paused as waiting and checks unpushed work only on running boxes; credential-expiry detection with the fix-it card; iPhone badge; `STRUCTURE_SERVER.md` / `STRUCTURE_PLUGINS.md` / `docs/API.md` updated | 2–3 days |
| M3 (later) | Speed and reach | Exec-stream outbox instead of polling; base snapshot per repo for faster setup; GitHub App instead of PAT; Tailscale dial-in or relay if wanted; on-demand macOS box for iOS builds behind an approval card | 3–5 days each, as needed |

This is one sequential track: M1 and M2 touch the same few files. It does not need fleet-dispatch.

## 10. Risks

- **Placeholder vs Claude Code.** If Claude Code checks the token's format locally, or sends it somewhere other than
  an `api.anthropic.com` header, option A fails. Then A′ (token in the box's environment) is the fallback. M0 step 3.
- **Shared rate limits.** Cloud and local Sessions use the same subscription limits. More parallel Sessions hit the
  limit sooner, and the bridge surfaces this as a blocked Session.
- **Mid-turn pause while the Mac sleeps.** With no poller, Instabox may pause a box whose model call is in flight.
  M0 step 7. Fallbacks: rely on the template's activity probes; or `--auto-suspend 0` with the max-run cap; or a
  narrowly scoped in-box activity lease.
- **Polling cost in API calls.** 4 working boxes × 1 exec every 3 s is about 80 calls/min. Check Instabox rate limits
  in M0. Back off to 10 s when nothing new arrives.
- **Setup time.** Cloning and installing on every create could take minutes. Per-repo base snapshots (free on
  Instabox) are the M3 fix.
- **Instabox maturity.** No regions, no egress control, cold start undocumented. Box commands stay behind
  `server/src/cloud/box.ts`, so another provider is a contained change.
- **Terms.** Subscription OAuth is meant for ordinary individual use. Keep it to one user, own boxes, unmodified
  Claude Code, and never share Secrets or boxes.
- **Prices** are as read on 2026-11-23. M0 records the actual cost.

## 11. Best practices for the simpler model (research, 2026-11-23)

The approved direction narrows the plan to four parts: a prepared **snapshot**; per-box **env prefill** at create time;
**orchestrator prework over SSH/exec** (branch, brief, Claude Code in tmux); and the polling **talk-back**. Sources were read
on 2026-11-23. Instabox flags were checked against the local CLI 0.8.338 `--help` (re-checked on 0.8.805, 2026-12-19). "L" means a line of
[llms-full.txt](https://instabox.sh/llms-full.txt).

### 11.1 Instabox

- **Snapshots are prebuilds, but not credential-free.** "A snapshot holds … saved sign-ins (gh, Claude, Codex, git,
  SSH)" (llms-full, Snapshots). Only org-Secret *values* are excluded. There is no refresh: `snapshot save BOX --name N`
  makes a new one, and a running box is saved live. `--setup-file` scripts persist at `/tmp/instabox-setup.sh` and end
  up in snapshots.
  - **Design:** `scripts/cloud-snapshot.ts` never logs in. It audits the box for sign-in files and refuses to save if it
    finds any.
- **Secrets are placeholders.** `secrets set NAME --host … | --ai anthropic` reads the value from stdin. The box sees a
  per-box placeholder, and the proxy swaps it only in HTTPS headers to the allowed hosts (L829–860). Rotation keeps the
  placeholder, and running boxes get the new value in about 10 s. Placeholders load only into login shells
  (`/etc/profile.d`, L909); exec runs `bash -lc`, so tmux inherits them.
  ([secrets](https://instabox.sh/docs/secrets.md))
- **`--env` is not secret.** Every process in the box can read the values (they are stored in `/run/instabox/env/env`,
  L499), and `--env K=V` would also put them in the Mac's argv.
  - **Design:** only ids, the branch and the cloud flag go in, through `--env-file -` on stdin. `plainEnv` refuses
    anything that looks like a credential.
- **exec history is stored on the server:** the last 200 commands, with the first 64 KiB of each output stream
  (instabox skill).
  - **Design:** scripts go on stdin, contain no credential, and never print one.
- **Idle pause ignores a process waiting on the network.** The box is idle when there is "no coding agent working, no
  terminal or SSH traffic and no CPU load". A lease or an exec *in progress* keeps it awake (L2150), so a Claude turn
  waiting on the model can be paused.
  - The fix is `PUT /v1/machines/{id}/activity-leases/{task}` with `{"ttlSeconds": 30–3600}`, renewed, then `DELETE`
    (L2152). The CLI has no lease command.
  - **Design:** the bridge holds a 180 s lease, renewed at half-life, while the pane is working or blocked. It uses
    `INSTABOX_API_KEY` or the CLI's own sign-in.
- **`--delete-after` accepts 1m–24h and is fixed at create.** `PATCH /v1/machines/{id}` can't change it (L3319+).
  - **Design:** `--delete-after 24h` is the backstop. A Mac-side reaper deletes paused or stopped boxes that have no tab.
- **SSH:** the gateway pins host keys with an `@cert-authority` line and issues short-lived user certificates, so there
  is no trust-on-first-use. It has no agent forwarding and no remote forwarding (L688–690).
  - **Design:** `instabox ssh <box> -- -t -o ForwardAgent=no -o ClearAllForwardings=yes tmux new-session -A -s agent`.
- **`ls --meta k=v` and `get` don't wake a box; exec, ssh and leases do.** The bridge checks idle boxes with `ls` only.
- **Cost:** `usage --json` reports `cost.costUSD` for the billing period, not per day.
  - **Design:** `SpendTracker` takes today's spend as the difference from the first reading of the UTC day. The server
    takes a reading at boot and every 30 min. Spend that happened before the day's first reading isn't counted, so
    the cap is a floor, not an exact figure.

### 11.2 Claude Code headless/remote

- `claude setup-token` mints a **one-year** OAuth token for `CLAUDE_CODE_OAUTH_TOKEN`. It is printed, not saved, and
  can only make model requests. `ANTHROPIC_AUTH_TOKEN` and then `ANTHROPIC_API_KEY` take precedence over it, so the box
  must have neither. ([authentication](https://code.claude.com/docs/en/authentication.md))
- Pre-trust a folder with `projects["<path>"].hasTrustDialogAccepted = true` in `~/.claude.json`
  ([permissions](https://code.claude.com/docs/en/permissions.md)).
- `skipDangerousModePermissionPrompt: true` in user settings skips the bypass confirmation
  ([settings](https://code.claude.com/docs/en/settings.md)). Bypass is refused as root; Instabox's box user is non-root.
- `hasCompletedOnboarding` is community-known but undocumented. We set it, and if it ever stops working the cost is
  one extra screen.
- `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` and `DISABLE_AUTOUPDATER=1` are set
  ([env vars](https://code.claude.com/docs/en/env-vars.md)).
- The [devcontainer doc](https://code.claude.com/docs/en/devcontainer.md) warns that bypass does not stop exfiltration
  of anything in the box. That is why only placeholders are in it.

### 11.3 GitHub credential

- A **fine-grained PAT** is limited to one resource owner and the chosen repos, with Contents RW, Pull requests RW and
  Metadata R. It expires after at most 366 days, or the org's maximum. An org can require approval, and until then the
  token can read only public resources.
  ([PATs](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens),
  [org policy](https://docs.github.com/en/organizations/managing-programmatic-access-to-your-organization/setting-a-personal-access-token-policy-for-your-organization))
- A **GitHub App** is the better long-term identity: it doesn't depend on a user and needs no seat
  ([deciding](https://docs.github.com/en/apps/creating-github-apps/about-creating-github-apps/deciding-when-to-build-a-github-app)).
  Its installation tokens last 1 h, though, so the Mac would have to re-set the Secret on a timer. Rotation keeps the
  placeholder, so this is feasible later. **v1 uses the PAT.**
- `GH_TOKEN` takes precedence over stored credentials, and `gh auth setup-git` makes gh git's credential helper
  ([gh env](https://cli.github.com/manual/gh_help_environment), [setup-git](https://cli.github.com/manual/gh_auth_setup-git)).

### 11.4 Ephemeral dev-environment patterns

- Codespaces prebuilds "cannot use any user-level secrets"
  ([configuring prebuilds](https://docs.github.com/en/codespaces/prebuilding-your-codespaces/configuring-prebuilds)).
  devcontainer `onCreateCommand` and `updateContentCommand` run during prebuild without user secrets, and
  `postCreateCommand` runs once the environment belongs to a user
  ([json reference](https://containers.dev/implementors/json_reference/)).
  - **Design:** the snapshot plays the part of the prebuild (secret-free, slow steps). `preworkScript` plays the part
    of postCreate: the branch, the brief, folder trust and tmux.

### 11.5 SSH hardening and secret hygiene

- `ForwardAgent no` and `ClearAllForwardings yes` are set, and so is `BatchMode yes` for non-interactive calls.
  `StrictHostKeyChecking=no` is never used. Instabox's CA-pinned `known_hosts` handles host keys (`man ssh_config`).
- Secret hygiene:
  - Never put a credential in argv, which is visible through `ps` / `/proc/*/cmdline`. Values go on stdin.
  - Never log one: `redact()` runs on every error that leaves `server/src/cloud/`.
  - Never put one in a snapshot, setup script or `--env`.
  - Rotate upstream on any suspected leak. The placeholder means no box has to change.

### 11.6 Deviations from §1–§10, and why

| Plan said | Built | Why |
|---|---|---|
| `cloud-setup.sh` via `--setup-file`, clone + install on every create | A **snapshot** built by `server/scripts/cloud-snapshot.ts`; per-Session prework over `exec` (stdin) | Your direction. Setup files persist into snapshots, and exec keeps setup errors in our hands |
| Exec polls alone keep the box awake (§5.3) | A **REST activity lease** while working/blocked, plus exec polls | Instabox counts an exec as activity only while it runs; a Claude process waiting on the model API is "idle" |
| `--delete-after 48h`, extended while open | `--delete-after 24h` (the max, fixed at create) + a reaper for paused/stopped orphans | Instabox caps it at 24h and can't extend it |
| Bridge calls handlers in-process | Bridge posts to the server's **own loopback routes** with `X-Shephrd-Pane` = mirror pane | Same handlers, same `scope.ts` and `guard.ts`, no refactor of route code; the box still reaches nothing |
| Prompts via exec `tmux send-keys` | Prompts via herdr into the mirror pane (attached to the box's tmux) | Reuses `agent.prompt`; exec send-keys is the fallback if the mirror's SSH proves unreliable |
| Transcript mirroring (JSONL deltas) | **Not in this PR**: the tab shows the live terminal (herdr reads the pane) | Kept minimal; the transcript mirror is next once M0 confirms the paths |
| Cap over → fall back to local | Cap over → **refuse** with the reason; the Workspace agent re-spawns locally | An explicit `runner: 'cloud'` silently running locally would surprise you |
| `chooseRunner` / `auto` | Not built; `runner` is `local` (default) or `cloud` | M2 |
| `scripts/cloud/build-snapshot.ts` (ticket) | `server/scripts/cloud-snapshot.ts` (`npm run cloud:snapshot -w @shephrd/server`) | Inside the server's tsconfig, so `npm run lint` typechecks it |

### 11.7 Before the live test: what was still unproven

- Claude Code authenticates through the **placeholder** `CLAUDE_CODE_OAUTH_TOKEN`. It should work: the proxy swaps any
  header to `api.anthropic.com`, and Instabox's own agent runner takes this token from a Secret. If it fails, the
  fallback is A′ in §3: `--secret-env` with a direct Secret, which puts the real value in the box's env.
- herdr's `agent.prompt` into a pane whose agent was reported externally (`pane.report_agent`).
- Cold create time from the snapshot, and the real cost per Session.

### 11.8 Live test result (2026-11-24)

One run, following the instructions in the task. The snapshot was `shephrd-base-shephrd-20261124-0131`, built by
`npm run cloud:snapshot` with the plugin taken from this branch; its prep box was deleted. The server ran this branch on
4848 in place of the launchd job, which was restored afterwards.

| Step | Result |
|---|---|
| `spawn_session {runner: 'cloud'}` through the Workspace agent | Box `m_agrawmoidw5jdbgxde6jd4rrou` (2 vCPU / 4 GiB) created from the snapshot; ☁︎ tab `w13P:t17` appeared in Shephrd as `working` |
| Claude Code with the **placeholder** `CLAUDE_CODE_OAUTH_TOKEN` | **Works**: interactive, bypass mode, no login. Option A in §3 holds; A′ is not needed |
| GitHub through the placeholder `GH_TOKEN` | Pushed `feat/cloud-test-docs-tweak-9bb3` and opened makerdock/shephrd#13 with `gh pr create` |
| Talk-back | `report_to_workspace` [started] and [pr-opened] reached the Workspace agent through the outbox bridge; hook events showed "pushed its branch" and the turn end; the pane went `working` → `idle` |
| Close (`POST /sessions/:id/close`) | Unpushed check passed, box deleted (`instabox get` → `not_found`), tab closed |
| Cost | Not yet rated: Instabox rates usage hourly (`ratedUntil` 01:00Z, before both boxes ran). At $0.017/h, the prep box (~10 min) and the Session box (~8 min) come to about **$0.005** |

Fixed after the test: the box had no git identity, so the agent set one itself. Prework now sets a repo-local
identity. Still open: the turn-end report has no reply text, because a cloud tab has no local transcript (transcript
mirroring is the next step). The agent also said its branch was behind `origin/main`, but the PR diff is the single
intended line.


## The Dec 18 CLI wrapper (and the 0.8.805 re-check)

On 2026-12-18 `npm install -g instabox` put the package's Node wrapper (`bin/instabox.mjs`) first on PATH. `findCli`
returned it, `--env-file -` went to `node` instead of the CLI (`node: -: not found`), and two Moneta spawns failed.
Since then (`server/src/cloud/instabox.ts`):

- `findCli` resolves a wrapper, or a symlink to it, to the native `<pkg>/cli/instabox-<os>-<arch>` beside it. A wrapper with no native build (or a bare `.mjs` / node-shebang script) is never run: it is skipped for the next PATH entry or the installed copy, else the spawn fails saying the PATH instabox is the Node wrapper with no native binary for this OS and arch.
- `checkCli` runs once per CLI binary before its first spawn: `--version` and the `--help` of `create`, `exec`, `ls`, `rm`,
  `resume` and `secrets set` must list every flag Shephrd passes (`REQUIRED_FLAGS`). A missing flag throws
  `CliUnsupportedError` ("The instabox CLI at <path> (<version>) can't be used by Shephrd: `create` has no --env-file;
  Point PATH at the native binary … or run: instabox update"); Settings → Instabox shows it. A version other than
  `VERIFIED_CLI` only logs a warning. `SHEPHRD_INSTABOX_BIN` is trusted and not probed.
- **Verified on 0.8.805** (`instabox 0.8.805+4d76ba8b25`, 2026-12-19): every flag in `createArgs`, `exec --stdin --json
  --timeout -- bash -s`, `ssh <id> -- args` (`ssh --json` is refused by the CLI; Shephrd never passes it), `ls --meta
  --json`, `rm --yes --json`, `resume --json`, `secrets set/ls`, `usage`, `whoami`; exit 3 = signed out. Not re-checked
  against live output: nothing; the signed-in `--json` shapes of `ls` (a top-level array), `secrets ls` (`{items}`),
  `usage` and `exec` were captured by the Workspace agent and kept, redacted, in `cloud/fixtures/instabox-0.8.805/`.
  **One drift found:** `usage --json` `cost` no longer has `costUSD` (0.8.338 did), so `linuxCost` returned null and the
  spend cap read nothing. It now sums `runtimeUSD + storageUSD + egressUSD` (leased Macs, `macosUSD`, stay out); `vcpuUSD` + `memUSD` equal
  `runtimeUSD` exactly (checked on a real Dec 1-19 period), so they are not added again. Until this fix the Linux spend cap
  read null, i.e. it was effectively off. When bumping `VERIFIED_CLI`, re-capture the fixtures.
