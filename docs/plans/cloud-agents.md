# Plan: Sessions on cloud sandboxes (Instabox vs Daytona)

Status: **proposal, awaiting approval.** Planning only: no product code, no accounts, no paid sandboxes were started.
Researched 2026-11-23. Prices change; every figure below carries its source and date.
Base: written on `feat/mobile-app-over-same-wi-fi-poc-8ed6` (integration + LAN listener), rebased onto `origin/main`.

## TL;DR

- **Recommendation: Instabox** for Linux Sessions and for occasional macOS builds. It is about 10× cheaper per hour than
  Daytona for our shape ($0.017/h vs $0.166/h for 2 vCPU / 4 GiB). The $20/mo Pro plan comes back as $20 of usage credit,
  so light use costs **$20/mo total**. Medium use is about **$26/mo**, heavy about **$64/mo**. Daytona would be about
  $62, $249 and $622.
- Instabox also has the features this plan leans on:
  - Pause keeps memory and processes, and billing then drops to disk only.
  - Credentials are injected as **placeholders**, swapped in by an outbound proxy, so the real Anthropic and GitHub
    tokens never sit in the box.
  - Activity leases stop a box from pausing while the model is thinking.
  - A WebSocket PTY with named sessions that replay on reattach.
  - Lifecycle webhooks, and a `herdr` template.
  - It is already installed and signed in here, with four local skills.
- **Daytona's one real advantage is an egress allow-list** (`block_all` / `allow_domains`). It goes behind the same
  `Runner` interface as a second adapter, built only if the threat model below needs it.
- Architecture:
  - A `Runner` per Session: `local-herdr` (today) or `cloud`.
  - A cloud Session appears in the fleet as a **virtual Orchestrator** (`cloud:<box>`).
  - The agent reports through a **session-scoped token** over a reverse SSH tunnel, which ends on a new loopback-only
    `cloud` listener with its own guard. `guard.ts` is untouched.
  - An **outbox in the box** is drained by the server, so a sleeping Mac loses nothing.
- **Remote: decided.** The repo now has a private GitHub remote (`origin` = `makerdock/shephrd`). Cloud agents push
  their branch and open PRs there (option B in §4.5), using a fine-grained token scoped to that one repo. `git bundle`
  stays the fallback for M0.

---

## 1. Workload and assumptions

The prompt sizes a Session at 2 vCPU / 4–8 GB / 10–20 GB disk, running 1–4 h and mostly waiting on the model.

For the cost tables:

- **Average 2.5 h awake per Session.** The box must stay awake while the model thinks, or Claude Code is frozen
  mid-turn (§3.3). It then pauses, at disk-only cost, until review, and is deleted on close.
- **Usage levels:** light = 5 Sessions/day, medium = 20/day, heavy = 50/day. 30-day month.
- **Disk:** 20 GiB `/data` per box. Boxes are deleted on close, so few are alive at once.
- **Egress:** a few GB/month (git, npm). Inside every plan's included quota.
- **macOS:** "occasional build" = 4 build days a month, each a separate 24 h lease.

Context for the "disk low" rule: the Mac's data volume had **2.0 GiB free** when this was written (`df`, 2026-11-23).

## 2. Cost research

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
    2026-11-23). The billed amounts divide out to exactly $0.004 / vCPU-h and $0.00225 / GiB-h, and the template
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

### 2.2 Monthly estimate (2.5 h awake per Session)

Per-Session compute:

- **Instabox:** 2/4 is $0.017/h ($0.0425 per Session); 4/8 is $0.034/h ($0.085). Pro has no 2 vCPU / 8 GiB size.
- **Daytona v2:** 1 core / 4 GiB is $0.166/h ($0.415); 1 core / 8 GiB is $0.231/h ($0.577). On-demand rates in the
  "earth" region. Other regions cost 1.15–2× more. Preemptible is cheaper but would kill a running agent.

| Usage | Sessions/mo | Instabox 2/4 | Instabox 4/8 | Daytona v2 1c/4G | Daytona v2 1c/8G |
|---|---|---|---|---|---|
| Light (5/day) | 150 | $6.40 usage → **$20** (the Pro fee, which is returned as credit) | $12.75 → **$20** | **$62** | $87 |
| Medium (20/day) | 600 | **$25.50** | $51 | **$249** | $346 |
| Heavy (50/day) | 1,500 | **$64** | $128 | **$622** | $865 |
| + 4 macOS build days | — | M2 **+$21.60** (M4 +$36) | — | M4 **+$130** | — |

Notes on the table:

- **Disk** is about $0 on Instabox: 20 GiB boxes deleted on close stay inside the 200 GiB pool. Daytona's ephemeral disk
  is free.
- **Daytona's idle cost can be cut** by guaranteeing 0.5 core with `cpu_max` 1, but that still leaves it about 7×
  Instabox. Daytona also cannot keep a paused agent: a Linux sandbox is deleted at idle expiry or after 24 h, so a
  Session waiting overnight for review would have to snapshot and restore.
- **Sensitivity:** if a Session were kept awake for the full 4 h, multiply by 1.6. Instabox heavy use would still be
  about $100/mo.
- **Existing spend:** this Instabox account already shows Mac-lease usage this month. A Mac the user leases anyway can
  run the occasional iOS build at no extra cost.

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
  Runner. [devin.ai/pricing](https://devin.ai/pricing)

**No option is clearly cheaper than Instabox for this workload.**

## 3. Capabilities

### 3.1 Comparison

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

### 3.2 What is already set up locally

- **`instabox` CLI**: signed in, Pro-tier sizes available (2/4, 4/8, 8/16), org Secrets enabled. Skills: `instabox`,
  `instabox-basic-setup` (turns local tokens into org Secrets), `instabox-snapshots`, `instabox-move-repo`.
- **`daytona` CLI**: installed and signed in, pointing at v2 (`api.daytona.com`).
- **`fleet-deploy`**: runs Devin Cloud sessions from herdr panes, with a stdout-marker watcher for reporting. That
  pattern, "the agent can't call Shephrd, so something outside reads a marker", is the same problem this plan solves
  with the outbox in §5.

### 3.3 The gotcha that shapes the design

Instabox counts a box as idle when there is no terminal, exec or SSH traffic and little CPU. **A turn waiting on the
model API looks idle**, because network traffic does not count. Its docs say so directly
([idle doc](https://instabox.sh/docs/idle-suspend.md)).

So the Runner must hold an **activity lease** for the whole turn. It takes the lease when the turn starts and releases
it at `Stop`. That is what makes "pause when idle" safe. Daytona v0 has the same trap: its docs say auto-stop "may
auto-stop mid-process" during a long LLM call.

## 4. Design

### 4.1 Architecture

```mermaid
flowchart LR
  subgraph Mac["User's Mac (may sleep)"]
    App[Mac app] -->|localhost + guard.ts, unchanged| API[shephrd server :4848]
    Phone[iPhone] -->|LAN listener :4849, Bearer| API
    API --> Fleet[Fleet / buildWorkspaces]
    Fleet --> LocalRunner[LocalHerdrRunner<br/>herdr tabs + worktrees]
    Fleet --> CloudRunner[CloudRunner<br/>Instabox adapter]
    CloudListener[cloud listener<br/>127.0.0.1:4850, own guard,<br/>session tokens, allowlist] --> API
    CloudRunner -->|"REST: create / pause / delete,<br/>activity leases, files, exec"| IB[(Instabox API)]
    CloudRunner -->|"ssh -R 4848:127.0.0.1:4850<br/>(outbound from Mac)"| Box
    CloudRunner -->|"WebSocket PTY (watch)"| IB
  end
  subgraph Box["Instabox box (one per cloud Session)"]
    Claude[Claude Code<br/>bypass permissions<br/>in tmux 'agent'] --> Plugin[shephrd plugin<br/>MCP + hooks, cloud mode]
    Plugin -->|tunnel up| Tunnel[localhost:4848]
    Plugin -->|always| Outbox[~/.shephrd/outbox.jsonl]
    Proxy[Instabox egress proxy<br/>swaps placeholders] --> Anthropic[api.anthropic.com]
    Proxy --> GH[github.com]
    Claude --> Proxy
  end
  IB -->|signed webhooks, optional| Relay[(future relay)]
  CloudRunner -. drains outbox via files API .-> Outbox
```

### 4.2 The `Runner` abstraction (server)

New folder `server/src/runners/`, documented in `STRUCTURE_SERVER.md`:

```ts
// erasable syntax only; imports end in .ts
export type RunnerKind = 'local' | 'cloud';
export interface Runner {
  kind: RunnerKind;
  spawn(req: SpawnRequest): Promise<SessionHandle>;    // today: sessions.ts spawnSession body
  prompt(h: SessionHandle, text: string): Promise<void>; // today: herdr sendText / deliverWhenReady
  keys(h: SessionHandle, keys: string[]): Promise<void>;
  screen(h: SessionHandle, lines?: number): Promise<string>;
  content(h: SessionHandle): Promise<ChannelContent>;  // transcript or terminal
  status(h: SessionHandle): Promise<RunnerStatus>;     // running | paused | stopped | gone (+ cost so far)
  hibernate(h: SessionHandle): Promise<void>;
  close(h: SessionHandle, opts: { discard: boolean }): Promise<CloseResult>; // brings work home first
}
```

- `LocalHerdrRunner` is a refactor only: it wraps the existing code in `workspace-agent/sessions.ts` and
  `herdr/client.ts`. Behaviour does not change. This is the first commit of M1.
- `CloudRunner` sits over a small `SandboxProvider` port: `create`, `fork`, `pause`, `resume`, `delete`, `exec`,
  `files`, `lease`, `terminal`, `usage`. The `InstaboxProvider` adapter goes first. A `DaytonaProvider` can follow
  later.
- **Choosing a Runner per Session.** `spawn_session` gains an optional `runner: 'local' | 'cloud' | 'auto'`. The
  default is `auto`, resolved by a pure, tested `chooseRunner(facts)`:
  1. The user or the Workspace agent named one → use it.
  2. The repo can't go to the cloud (no commits, or the Workspace has opted out) → `local`.
  3. The work needs macOS or iOS (Swift, Xcode, `mac/`) → `local`, unless a cloud Mac is already leased.
  4. Free disk below `SHEPHRD_CLOUD_DISK_GB` (default 20 GiB) → `cloud`. This fires today, with 2 GiB free.
  5. The Workspace agent marks the request `heavy` or `long`, or there are more than N local Sessions → `cloud`.
  6. The daily budget is spent or the concurrency cap is reached → `local`, with a note.
  7. Otherwise → `local`.

### 4.3 How a cloud Session shows up in the fleet

A cloud Session has no herdr pane. It still has to appear in `FleetState` so the Mac app, the iPhone app, the health
check and the Workspace agent can see it.

- **Storage:** a SQLite table `cloud_sessions` (`id`, `workspace_id`, `request_id`, `provider`, `box_id`, `branch`,
  `base_sha`, `state`, `token_hash`, `cost_usd`, timestamps).
- **Fleet model:** `buildWorkspaces()` adds one **virtual Orchestrator** per row:
  - `id = cloud:<boxId>`, `leadPaneId = cloud:<boxId>:lead`, `level: 'project'`.
  - A new `session.runner: { kind: 'cloud', provider, state, costUsd, boxName }` field on `SessionInfo`.
  - The wire type lives in `packages/shared` and the Swift `Codable` mirror changes in the same commit.
- **Pane routes:** every `/agents/:paneId/*` route dispatches on the `cloud:` prefix to the CloudRunner. Prompt goes
  through PTY input. Screen comes from the PTY's replay buffer. Content comes from the box's Claude JSONL, pulled through
  the files API and parsed by the existing `TranscriptTracker` code. `audit.ts` treats `cloud:` ids as placed.
- **Inside the box:** Claude Code runs **interactively in a tmux session `agent`**, not as `claude -p`. Steering, the
  blocked-prompt parser and answering prompts then work the way they do for a herdr pane. `instabox agent` (headless
  stream-json) is the fallback if tmux turns out to be flaky.
- **Watch it like a pane:**
  - The Mac's "Open terminal" starts a **local herdr tab running `instabox ssh <box> -t -- tmux attach -t agent`**.
    It is a mirror: herdr sees an ssh process, not an agent, so Shephrd ignores that pane for status. Status comes
    from the relayed hooks.
  - Later, the app can embed the WebSocket PTY directly. Its named sessions replay on reattach.

### 4.4 Lifecycle

1. **Prepare the base snapshot.** Once per Workspace, and again when the lockfile changes.
   - Start from the `agent-browser` template (2/4).
   - Restore the repo from a `git bundle`, run the install, add the Shephrd plugin (`claude plugin install` from a
     bundled copy of `plugins/claude-code`) and tmux.
   - `instabox snapshot save --name shephrd-<workspace>-<lockhash>`. Snapshots are free.
   - **No credentials are written to disk before the snapshot** (§6).
2. **Create.**
   - `create --snapshot <base> --vcpus 2 --mem-mib 4096 --secrets ANTHROPIC,GH_<repo> --auto-suspend 10
     --max-run-minutes 240 --delete-after 24h --meta shephrd_session=<id> --meta shephrd_workspace=<ws>`.
   - Push an incremental `git bundle` of the base branch and check out `feat/<slug>-<tag>`.
   - Write `~/.shephrd/session.json` with the session id and the **session token**. This file is not a Secret, because
     the token is only good for this session's own routes; see §5.
3. **Run.** Start tmux, start `claude --dangerously-skip-permissions` in it, then deliver the brief (the same text local
   Sessions get, plus a cloud footer).
4. **Keep awake.**
   - The plugin's `UserPromptSubmit` hook makes the Runner take the activity lease. The Runner renews it every 4 min.
   - The `Stop` hook releases it.
   - If the Mac is asleep and nobody renews, the lease lapses after its TTL (≤ 1 h) and the box may pause mid-turn.
     M0 tests whether an in-box renewer is allowed: the box would need an API key scoped to `machines:write` for its own
     box only, which is a risk. The alternative is the agent templates' built-in activity probes.
   - The fallback is `--auto-suspend 0` during turns, with the max-run cap as the backstop.
5. **Hibernate.** After a turn ends and 10 idle minutes pass, the box idle-pauses at disk-only cost, with memory kept.
   A prompt or a PTY attach resumes it in about 1 s.
6. **Bring work home.** With the remote (from M1), the agent pushes its branch to `origin` and opens a PR, and a
   bundle is only a backup for commits it has not pushed. In M0:
   - On `pr-opened`, on close, and on demand, the Runner runs `git bundle create` in the box for the branch and pulls
     it with the files API.
   - It fetches the bundle into the local repo as the Session's branch, and does not check it out.
   - This replaces the "unsaved work" check for cloud Sessions.
7. **Destroy.**
   - `close_session` brings the work home, then deletes the box.
   - `--delete-after 24h` is the server-side backstop, and the Runner reaps by `--meta shephrd_session`.
   - The reaper runs at server start and every 30 min, and deletes boxes with no `cloud_sessions` row.

### 4.5 Branches and commits without a GitHub remote

**Decided 2026-11-23: option B.** The repo has a private remote, `origin` = `makerdock/shephrd`. When this plan was first written it had none, so the options are kept for the record:

| Option | How | Pros | Cons |
|---|---|---|---|
| **A. Bundles only** (M0 default) | Code goes in and out as `git bundle` through the files API. The agent commits locally in the box, and Shephrd fetches the bundle into a local branch | No remote, no GitHub token in the box, works today | No PR or CI. Review happens locally. Only "done" when the Mac pulls it |
| **B. Private GitHub repo** | You create one (in an org you pick; check `gh api user/orgs` first, per your global rule). Use a fine-grained PAT scoped to that one repo (contents + PRs) as an Instabox Secret | Normal PR flow; health check and PR scoping (`scope.ts workspaceRepos`) work unchanged; agent work survives a dead Mac | Code leaves the Mac for GitHub; a repo decision |
| **C. Mac as the remote, over the tunnel** | `ssh -R` exposes a bare repo on the Mac to the box | No third party | Only works while the Mac is awake; another inbound path to guard |

**Chosen: B (`makerdock/shephrd`, private).** M0 can still use bundles (A) to avoid putting a GitHub token in a box before the Secret setup is proven; from M1 on, cloud Sessions push branches and open PRs like local ones, so PR scoping (`scope.ts workspaceRepos`) and the health check work unchanged.

### 4.6 UI

- **Mac sidebar and tabs:**
  - A cloud Session is a normal Project row with a ☁︎ badge and a runner chip: `running · $0.04`, `paused`, or
    `bringing home…`.
  - Its context menu: **Open terminal** (local mirror tab), **Pause**, **Bring work home**, **Move to local** (bundle
    home, then start a local worktree Session from it with `claude --resume` of the pulled transcript), **Delete box**.
- **Todo list (`list_items`):** no change. It keys on Orchestrator id, and `cloud:<box>` is stable.
- **iPhone:**
  - The same badge through the existing `/state`. The LAN allowlist needs no new routes.
  - An off-Wi-Fi phone is out of scope, but the future relay in §5 would serve it too.
- **Settings → Cloud:**
  - Provider and sign-in check (`instabox whoami`), base snapshot status, default rule thresholds.
  - Budget: daily cap, concurrency cap, idle minutes.
  - Spend this month (from `instabox usage --json`).
- **Health check (`health.ts`):**
  - `gatherFacts` reads `session.runner.state`.
  - A `paused` box is **waiting, not dead**. "Lead pane alive" becomes "box exists".
  - Unsaved work = commits in the box newer than the last bundle home.
  - Activity comes from relayed hooks, so `moving` / `stuck` keep working.
- **Workspace scoping (`c8e3063`):**
  - Cloud Sessions are tied to their Workspace by the `cloud_sessions.workspace_id` row and the box's
    `shephrd_workspace` meta, never by a pane's environment.
  - PR scoping (`prInScope`) still needs a GitHub remote. With option A there are no PRs to scope.
  - Headless SDK runs keep `headlessEnv()`, and a box never inherits `HERDR_PANE_ID`.

## 5. Remote coordination (the agent can't reach 127.0.0.1:4848)

### 5.1 Options considered

| Option | Works when the Mac sleeps? | New exposure | Verdict |
|---|---|---|---|
| **Pull:** server reads an in-box outbox through the provider files/exec API | Yes. Agent keeps working; reports wait in the box and are drained on wake | None (outbound HTTPS from the Mac only) | **Required base layer** |
| **Reverse SSH tunnel:** Mac runs `ssh -R 4848:127.0.0.1:4850 box`; box's `localhost:4848` reaches a new loopback listener on the Mac | No. Tool calls fail fast; the outbox catches them | Loopback listener on the Mac, reachable only through the tunnel or other local processes; token-gated | **Live layer, M2** |
| Hosted relay (outbound WebSocket from both sides, e.g. a small Worker + queue) | Yes, and it would serve an off-LAN iPhone | A hosted service holding session traffic; one more thing to run and secure | Later, only if off-LAN phone access is wanted (Q5) |
| Public tunnel (cloudflared / Tailscale Funnel) to the Mac | No | Public inbound to a server that drives bypass-permission agents | **Rejected** |
| Provider webhooks to the Mac | — | Needs a public HTTPS endpoint | Only through the relay, later |

### 5.2 Protocol

**Identity is the token, not a pane header.**

- At create, the server issues a session token `<id>.<secret>`. It stores only `sha256(secret)`, reusing
  `lan/devices.ts`: the same hash, constant-time compare, expiry and revocation.
- The token's TTL is the box's lifetime. It is revoked on close.
- The token is written to the box's `~/.shephrd/session.json`.

**The plugin's cloud mode.** `shephrd-mcp.mjs` and `hooks/activity.mjs` switch to cloud mode when `SHEPHRD_CLOUD=1`:

- They send `Authorization: Bearer <token>` instead of `X-Shephrd-Pane`.
- They **always append each call to `~/.shephrd/outbox.jsonl`** as `{seq, id: ulid, ts, route, body}`, and also try
  the tunnel.
- A tool whose answer is needed (`hierarchy`, `recall`) returns `isError: "Shephrd is offline; your report is queued"`
  when the tunnel is down. The model already handles that.

**The cloud listener.** `server/src/cloud/app.ts`, modeled on `lan/app.ts`, bound to **127.0.0.1:4850**. It gets its
own guard, and `guard.ts` is not touched. Checks, in order:

1. `Host` must be `localhost:4848`, the tunneled name. Any `Origin` → 403; any preflight → 403.
2. The Bearer token must verify. The session id is derived from the token, never from the body.
3. An exact allowlist of **session-side routes only**: `/mcp/report`, `/mcp/plan` (own), `/hooks/claude`,
   `/mcp/hierarchy`, `/mcp/recall`, `/mcp/routines` (own).
   - Everything that drives other agents is refused with 404: prompt, keys, `message_project`, `start_project`, merge,
     the playbook write.
4. Then the shared handlers, called with a caller resolved as `{level: 'project', orchestrator: cloud:<box>}`.
   `scope.ts` gains a `resolveCloudCaller`.

**Replay protection and draining:**

- Each outbox entry carries a monotonic `seq` and a ULID.
- The server keeps `last_seq` per session and drops anything at or below it. Live and drained copies of the same call
  dedupe on the ULID.
- Entries older than 24 h are applied as history (activity log only). They never trigger a Workspace-agent report.
- The drain runs every 60 s while a box is running, on `sandbox.started`, and at server start. It reads the outbox with
  the files API, which does not wake an idle box. Exec would.

**When the Mac is asleep:**

- The agent keeps working and its reports pile up in the outbox.
- If nobody renews the activity lease, the box may idle-pause after the turn. That is fine: memory is kept.
- On wake, the server drains every session's outbox, the reports reach the Workspace agent in `seq` order, and the
  phone sees the result through `/state`.
- Nothing needs an inbound path to the Mac.

## 6. Security and threat model

**Premise:** the agent runs with bypassed permissions, so assume it can run anything as the box user, with sudo.

| Asset | Exposure | Control |
|---|---|---|
| Your Mac | None directly: the box never gets a route to the Mac except the token-gated, allowlisted tunnel | Separate listener and guard; session routes only; `guard.ts` unchanged; token revoked on close; no SSH agent forwarding (Instabox doesn't offer it) |
| Anthropic credential | Agent can *use* it. It cannot *read* it: the box sees a placeholder | Instabox Secret `--ai anthropic` (or `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token` on host `api.anthropic.com`). Never `--host '*'`, which makes it readable |
| GitHub token | Agent can push and PR **to one repo** | Fine-grained PAT, one repo, contents + PRs, no admin or workflows; Secret hosts `github.com`, `api.github.com`; branch protection on `main` |
| Code | Leaves the Mac for Instabox (and the private GitHub repo) | Your call (Q2). Boxes deleted on close; the `/data` disk is in the snapshot; snapshots hold no Secret values but would hold anything an agent wrote to disk |
| Other Sessions | A box can't see another box or the fleet | Token scope is its own Orchestrator; `message_project` and prompt routes are refused |
| Exfiltration / abuse | **Instabox has no egress allow-list.** A prompt-injected agent can send code to any host | Accept for M0–M2 (same as local today, where the agent has full network *and* your disk). If not acceptable: the Daytona adapter with `block_all` + `allow_domains` (anthropic, github, npm), or an in-box egress firewall (nftables + DNS allow-list), which root inside the box could undo |
| Runaway cost | Agent loops, or a box never stops | Per-box `--max-run-minutes`, `--delete-after`, budget cap below |
| Instabox API key on the Mac | Full account power | Restricted key (`machines:*`, `images:read`) in the macOS Keychain, never in env files or the box |

**Net:** blast radius goes **down** compared with local. Today a bypass-permission agent runs on your Mac, next to your
home directory, SSH keys and browser cookies. In a box it reaches one repo copy and two credentials it can use but
cannot read.

### Cost controls

- **Idle:** `--auto-suspend 10` (minutes). The lease is held only during turns. `--max-run-minutes 240` per run.
  `--delete-after 24h`, extended when you keep a Session open.
- **Concurrency:** `SHEPHRD_CLOUD_MAX` (default 4) running boxes. Over the cap, Sessions queue or go local.
- **Budget:**
  - A daily cap (default $5) and a monthly cap (default $40), checked from `instabox usage --json` every 15 min plus
    a local estimate (vCPU-h × rate) between checks.
  - At 80%: a Needs-you card and a Workspace-agent report.
  - At 100%: no new cloud Sessions, idle boxes are paused, running ones finish their turn, and the iPhone shows a
    banner.
- **macOS:** never auto-created. A Mac lease needs an explicit approval card, because it commits 24 h of spend
  (`--accept-24h-minimum`).

## 7. Decisions for you

1. ~~**Remote repo.**~~ **Decided:** private `makerdock/shephrd` (option B). Still open within it: create the
   fine-grained PAT (this repo only, contents + pull requests) and turn on branch protection for `main`.
2. **Code leaving the Mac.** Are you OK with this repo's code living on Instabox boxes, deleted on close?
3. **Budget.** Daily and monthly caps (proposed $5 and $40) and max concurrent boxes (proposed 4). Upgrade to Instabox
   Pro ($20/mo, credited back) if the account isn't Pro already. Below Pro, boxes are fixed at 4/8 with forced 30 min
   pauses and capped runs.
4. **Claude credentials in the box.** An Anthropic API key (pay per token) or your Claude login via
   `claude setup-token` (`CLAUDE_CODE_OAUTH_TOKEN`; subscription limits shared with local Sessions). Either way it is
   stored as an Instabox Secret placeholder.
5. **Off-LAN phone / hosted relay.** Wanted? If yes it becomes M5 and also covers Mac-asleep notifications.
6. **Egress allow-list required?** If yes, build the Daytona adapter (about 7× the cost) or the in-box firewall.

## 8. Milestones (tracer bullets)

| | Milestone | Acceptance criteria | Effort |
|---|---|---|---|
| **M0** | **Spike: one Session end to end on Instabox, by hand + script** (`scripts/cloud-spike.ts`; no product code paths) | (1) Base snapshot built from a `git bundle`; cold create-from-snapshot time measured. (2) Claude Code in tmux with an Instabox Secret placeholder answers a prompt; key not readable in the box. (3) A turn that waits ≥ 5 min on the model **is not paused** with an activity lease; with no lease, confirm whether the probes keep it awake. (4) Idle pause → resume keeps the tmux and Claude process. (5) Plugin outbox lines drained through the files API without waking the box. (6) Commits brought home as a bundle into a local branch. (7) Real cost of the run read from `instabox usage`. Written up in this doc | 1–2 days |
| **M1** | **`Runner` seam + cloud Session visible in Shephrd** | `LocalHerdrRunner` refactor with no behaviour change (existing tests green). `CloudRunner` + `InstaboxProvider`. `spawn_session {runner:'cloud'}` creates a box; `cloud_sessions` table; virtual Orchestrator in `/state` with the ☁︎ chip in the Mac app (shared type + Swift mirror in the same commit); `/agents/cloud:*/screen|prompt|keys` work through the PTY; transcript shown; Close brings work home and deletes the box; reaper. `npm run lint`, `swift build`, unit tests for `chooseRunner`, the outbox dedupe and the reaper | 4–6 days |
| **M2** | **Live reporting over the tunnel + cloud listener** | `server/src/cloud/` listener with its own guard and tests mirroring `lan.test.ts` (no token → 401, non-allowlisted route → 404, other session's plan → 403, `guard.ts` diff empty); session tokens via `LanDevices`-style store; plugin cloud mode (Bearer + outbox); `report_to_workspace` and `report_plan` from a box reach the Workspace agent within 5 s while the tunnel is up and after wake when it isn't, each exactly once | 3–4 days |
| **M3** | **Auto rule, cost controls, health check** | `chooseRunner` with the disk-low and heavy rules; budget caps with the 80% card and the 100% block; concurrency cap; Settings → Cloud; health check treats paused boxes as waiting and in-box commits as unsaved work; cloud Sessions push to `origin` and open PRs | 3–4 days |
| **M4** | **Polish and phone** | Open terminal mirror tab; embedded PTY view in the Mac app; ☁︎ and spend on iPhone; Move to local / Move to cloud | 3–5 days |
| M5 (optional) | macOS builds and relay | On-demand Mac lease behind an approval card, Xcode snapshot; hosted relay if Q5 is yes; Daytona adapter if Q6 needs it | 1–2 weeks |

The milestones are mostly sequential: each one changes the same seam (`sessions.ts`, the fleet model, the plugin).
That is why this plan is one track and not a fleet-dispatch batch. M4's Mac and iPhone UI work could run in parallel
once M1's wire types land.

## 9. Risks

- **Mid-turn pause.** If activity leases need an API key inside the box, or the probes miss model waits, a turn freezes.
  M0 criterion 3 decides this. The fallback is auto-suspend off during turns plus the max-run cap.
- **Instabox maturity and lock-in.** It is a young product with no regions, an undocumented cold-start time and no
  egress control. The `SandboxProvider` port keeps Daytona a few days of work away.
- **Subscription limits.** If Claude login (not an API key) is used, cloud and local Sessions share one rate limit, so
  more parallel Sessions hit it sooner.
- **Snapshot drift.** A base snapshot goes stale as dependencies change. Rebuild it when the lockfile hash changes, and
  run an incremental install on create.
- **Transcript fidelity.** Pulling JSONL through the files API every 1.5 s, like the local poll, is too chatty. Poll
  only while a viewer is open, otherwise every 30 s, and accept some lag.
- **macOS cost spikes.** A 24 h minimum per lease. Keep it behind explicit approval, and reuse a Mac you already lease.
- **Price changes.** All figures date from 2026-11-23. M0 re-reads `instabox usage` for actual cost.
