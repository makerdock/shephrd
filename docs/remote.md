# Shephrd on a remote box

A **remote Shephrd server** is the same server (`server/`) running on another machine, usually a VPS, next to its own
herdr. The Mac app and the iPhone app connect to it over the network instead of to `127.0.0.1:4848`. Your agents keep
running when the Mac sleeps or is closed, and the phone keeps working.

Setup is in README "Deploying to a VPS". Routes and token rules are in docs/API.md "Phone access (LAN)" ("Device scopes",
"Audit log"). This page explains how it fits together and what it trusts.

## The design in short

These are the decisions from the plan (issue #31):

| # | Decision | What shipped |
|---|---|---|
| D1 | Where the server runs | On the box, next to herdr. It reads transcripts, git and artifacts from its own disk, so nothing works over SSH. Each server has its own herdr and its own `shephrd.db`, and nothing is synced between servers. "This Mac" is one connection and each box is another. |
| D2 | Transport | Tailscale only. The box's LAN listener (`server/src/lan/`) binds the `tailscale0` address (`SHEPHRD_REMOTE_HOST`), and ufw opens :4849 on `tailscale0` only. There is no public port. |
| D3 | Full control for the Mac | A `full`-scope device token reaches every `/api` route, minus a denylist. Only two things can create a full-scope code: a shell on the box (`shephrd pair --scope full`, through loopback), or a full-scope device that is already paired. The token lasts 14 days. |
| D4 | Template | `deploy/vps/install.sh`: idempotent, and re-running it upgrades. `deploy/vps/cloud-init.yaml` wraps it thinly. No Docker. |
| D5 | Claude auth on the box | `claude setup-token` on your Mac. The script writes it as `CLAUDE_CODE_OAUTH_TOKEN` in `/root/.config/shephrd/env` (0600), and both units read that file. An API key also works (`ANTHROPIC_API_KEY`). |
| D6 | Several servers in the apps | One server is active at a time, chosen with a switcher on each app. There is no combined overview yet. |
| D7 | Getting repos onto the box | `REPOS="owner/a owner/b"` at install time (`gh repo clone` into `/root/code/`). You can also clone by hand and then use Add Workspace with a path on the box. |
| D8 | Who runs it | root: herdr, the server and every agent, so agents reach everything on the box (Claude Workers as root run with `--permission-mode auto`, since Claude Code refuses bypass as root: `server/src/hierarchy/harness.ts`). A full token is therefore a root shell. Boxes installed with the old `shephrd` user move over on the next install run. |

```
 Mac app ──┐                                   ┌─ the box (Ubuntu 24.04, as root, linger on) ─────────────────────┐
           │  https://<tailscale ip>:4849      │  shephrd.service (user unit)                                    │
           ├── pinned self-signed TLS ────────▶│    loopback :4848  ← plugins, `shephrd pair`, guard.ts unchanged │
 iPhone ───┘  Authorization: Bearer <token>    │    listener :4849  ← Host/Origin check → token → scope → /api   │
                                               │  herdr.service (`herdr server`, headless) → panes run claude    │
                                               └──────────────────────────────────────────────────────────────────┘
```

## Setting one up

1. **Install.** Copy `deploy/vps/install.sh` to the box and run it as root. You can also use `cloud-init.yaml` as the
   provider's user-data and SSH in to finish. The script asks for the secrets without echo, or reads them as
   `KEY=VALUE` lines on stdin. Secrets never go in argv or in user-data.
   - `CLAUDE_CODE_OAUTH_TOKEN` (or `ANTHROPIC_API_KEY`)
   - `GH_TOKEN`: a fine-grained PAT, used for `gh auth` and for cloning the repo and `REPOS`
   - `TS_AUTHKEY`: a one-off Tailscale key

   The run installs Node 24, herdr, Claude Code with the plugins, the NoMac CLI (cloud Macs for Xcode and the iOS
   Simulator), and the repo with `npm ci`. It also sets up the `herdr.service` and `shephrd.service` user units, ufw and
   Tailscale, runs a smoke check, and on the first full install prints the Mac's pairing link. NoMac signs in with a
   browser approval, so you do that once yourself: `nomac login`.
2. **Upgrade.** Run the script again. It pulls, runs `npm ci` only when the lockfile changed, and restarts
   `shephrd.service` only when the code changed. It never restarts `herdr.service`, because that ends every pane. A
   run with nothing to do ends with "Nothing to change". `--secrets` rotates any secret.
3. **Pair your Mac.** On the box, run `shephrd pair --scope full`. It prints a terminal QR code and a
   `shephrd://pair?url=https://<ip>:4849&code=…&fp=<sha-256>&name=<server>` link. Open the link on the Mac, or paste it
   into the sidebar switcher → **Pair a Server…**. The code is single use and valid for 5 minutes.
   A Mac that should only ever talk to the box (no server or herdr on the Mac) picks **Connect to a server** on its
   first launch and pastes or opens the same link; Settings → General switches an existing Mac to client only (see
   "Client-only Macs" below). A second Mac can also get its link from a Mac already connected: Settings → Phone →
   **Pair a Mac…**.
4. **Pair a phone.** In the Mac app, with the box selected, open Settings → Phone → **Pair a phone…**. That shows the
   box's phone QR code (`shephrd-mobile://pair?…`). You can also run `shephrd pair` (default `--scope phone`) on the
   box and scan its terminal QR code. The iPhone keeps several servers too: ⋯ → Servers.

To try it without a VPS, the README's OrbStack recipe runs the same script in a throwaway VM in test mode:
`SHEPHRD_SRC`, `SHEPHRD_NO_TAILSCALE=1` and `SHEPHRD_REMOTE_HOST=<vm ip>`. In that mode ufw opens :4849 on the VM's
interface instead of on `tailscale0`.

## How the switchers work

**Mac** (`mac/Sources/Shephrd/Store/Connections.swift`, `Views/Sidebar/ServerSwitcher.swift`): the sidebar header shows
the active server. This Mac has a laptop glyph. A box has a cloud glyph, its name and `host:port`.

- **Storage.** The list is kept in UserDefaults (`serverConnections`, no secrets), and each token in the login Keychain
  (service `dev.shephrd.mac.server`).
- **Pairing.** It posts the code to `<url>/lan/pair` over a session that pins the link's `fp`. A certificate that
  doesn't match is refused before anything is sent. A phone-scope answer is refused.
- **Switching.** Switching stops the event stream, cancels in-flight requests, clears every piece of server state, and
  connects to the other server.
- **What changes on a box.** Some things only work next to the server, so on a box the app hides or replaces them:
  - Finder and editor actions are hidden, and file links are plain text.
  - Add Workspace takes a path on the box plus its "known" list, instead of a file panel.
  - Phone access has no on/off toggle and names the server.
- **A refused token.** A 401 (the token expired or was revoked) marks the connection "Needs pairing again" instead of
  retrying.

![The switcher on a remote box](screens/remote-servers/mac-switcher.png)
![Its menu](screens/remote-servers/mac-switcher-menu.png)

**iPhone** (`mobile/Sources/Connection.swift`, `MobileStore.swift`): the Keychain holds a list of servers. A
single-server install migrates on first launch, so no re-pairing is needed.

- ⋯ → **Servers**: tap one to switch, Pair another server, or Unpair one.
- The Overview header names the active server.
- The phone only ever keeps a `phone`-scope token. It refuses a `shephrd://` (full-scope) link.

## Client-only Macs

The Mac app has a mode (`mac/Sources/Shephrd/Store/MacMode.swift`): **local** (This Mac is a server, today's app) or
**client** (no local server: every window is on a paired box). Onboarding asks on a fresh install; an existing install
stays local without asking. In client mode the app makes no request to `127.0.0.1:4848`, hides This Mac in the switcher,
and doesn't update itself through a local server. It pairs exactly like the switcher does: a full-scope device (D3), with
the same pinned TLS, 14-day token, denylist and audit log. No new device kind or server route was needed; a client Mac
is a `full` device in the box's device list and is revoked the same way. Local mode is only turned on explicitly
(onboarding or a confirmed Settings button).

## Threat model

**A full-scope token is roughly a shell on the box.** It can start Sessions whose agents run with bypassed permissions,
type into any pane, and open a Workspace on any repo under the `shephrd` user's home. Treat it like an SSH key. The
defences, in the order an attacker meets them:

| Layer | What it does |
|---|---|
| Tailscale-only bind | The listener binds the box's `tailscale0` address, never `0.0.0.0`, and ufw allows :4849 (and :22, once Tailscale is up) on `tailscale0` only. From the internet the port doesn't answer. An attacker needs your tailnet first. |
| ufw | Deny incoming by default. Until Tailscale is up, :22 stays open to the internet, and the script says so. `SHEPHRD_KEEP_PUBLIC_SSH=1` keeps it open after that. |
| Pinned self-signed TLS | Both apps accept the one certificate whose SHA-256 is in the pairing link, with no CA and no trust on first use. An `https` link without `fp` is refused. A tailnet node in the middle can't read or replay traffic. |
| Host and Origin | `Host` must be the bound IP, or a name in `SHEPHRD_REMOTE_HOSTNAMES`. Any `Origin` header gets 403, and so does every preflight. A web page can't reach it from a browser on the tailnet. |
| Pairing code | 50 bits, single use, 5 minutes, one open at a time, burnt after 10 wrong guesses, rate-limited (429). A full-scope code can only be opened from loopback (a shell on the box) or by an already-paired full device. |
| Scopes | A `phone` token reaches only the allowlist in docs/API.md. Anything else gets 404. A `full` token reaches every `/api` route except writes to `/api/lan` itself (403), so a remote client can't switch off its own listener. |
| Short TTL | Full tokens expire after 14 days, phone tokens after 30 (`SHEPHRD_LAN_TOKEN_DAYS` can shorten both). Tokens are stored as SHA-256 only. |
| Revoke | Any full client can revoke any device: Mac → Settings → Phone, or `POST /api/lan/devices/:id/revoke`. Revoking is final, and it ends that device's open event stream at once. |
| Audit log | Every full-scope write (anything but GET/HEAD), refused ones included, is appended to `/root/.shephrd/remote-audit.jsonl` (0600) before it runs. Each line has the time, device id and name, method and path, never the body, query or token. If the line can't be written, the request gets 503. |
| Loopback untouched | `server/src/http/guard.ts` and the `127.0.0.1:4848` listener are unchanged. The plugins and `shephrd pair` use loopback, and a test pins `guard.ts` by hash. |

**What a stolen Mac Keychain entry plus tailnet access allows:** everything a full token allows, until it expires
(14 days at most) or someone revokes it. That means running agents, reading every transcript, opening Workspaces,
pairing more phones, and revoking other devices. The audit log records the writes under that device's name, so revoke
it from another full client (or from the box's loopback) and read the log. Neither alone is enough. Without the tailnet,
the port doesn't answer. Without the token, every route answers 401.

**What is not defended:** a compromised box, or a compromised `shephrd` user, is game over (it holds the Claude and
GitHub tokens). A box exposed with a public :4849 is outside the design (D2).

## Known gaps

- **Both apps need the MagicDNS name.** App Transport Security refuses the self-signed certificate on a bare Tailscale IP (the Mac app shows "A TLS error caused the secure connection to fail"), so list the box's `*.ts.net` name in `SHEPHRD_REMOTE_HOSTNAMES` (install.sh does): pairing links of both scopes then use it, and both apps have an ATS exception for `ts.net` (mobile/project.yml, mac/scripts/bundle.sh) that lets the pin decide.

- **Mac preferences are shared across servers.** Archived Workspaces and last-viewed times are keyed by repo path, so
  two servers with the same path share them (#55).
- **A refused full-scope link still costs a device.** When a phone refuses a full-scope link, it has already redeemed
  the code. So that phone shows up in the server's device list as a full device until someone revokes it (#54).
- **Self-revoke has an empty reply.** A full-scope device that revokes its own token over the LAN gets `200` with an
  empty body, because revoking ends that device's open responses, including this one. The Mac app never does this: it
  hides Revoke on its own device.
- **Untested environments.** Real Tailscale, Debian 12 and x86_64 are untested (#52). The end-to-end below ran on an
  Ubuntu 24.04 arm64 VM in no-Tailscale test mode.
- **Push notifications.** For a remote server to send APNs pushes, that server needs its own APNs key
  (`SHEPHRD_APNS_KEY_PATH`, `SHEPHRD_APNS_KEY_ID`, `SHEPHRD_APNS_TEAM_ID`, `SHEPHRD_APNS_TOPIC` in its env file).
  Without one, phones paired to it get no pushes.

## Verified end to end

This ran against a local stand-in: an OrbStack Ubuntu 24.04 VM installed by `install.sh` in test mode. It never ran on
a real VPS.

- `install.sh` upgraded the VM in place, and a second run printed "Nothing to change".
- The Mac paired over pinned TLS. A wrong fingerprint was refused.
- `GET /api/server`, `GET /api/state` and the SSE stream all worked with the full token.
- A Session was spawned on the box and ran under herdr there.
- A phone code was minted through the full token and redeemed. The phone token reached `/api/state`, and full-only
  routes answered 404.
- Revoking the phone closed its open stream in the same second.
- With no Mac-side client running, herdr and the spawned agent kept running.
- `remote-audit.jsonl` listed the full-scope writes.

The Mac renders came from `--render-server-switcher <dir> --pair <link>` (`mac/…/ServerSwitcherSnapshot.swift`) and
are in `screens/remote-servers/`.
