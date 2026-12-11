# Keeping the server up when a box runs out of memory

On 2026-12-05 the hosted 8 GB box ran out of memory with about ten agents running (Claude Code at 250–360 MB each,
plus nested fleets). The kernel's OOM killer took the Shephrd server, then root's systemd user manager (`user@0`). The
server was a **user** unit in that manager (`scripts/install-systemd.sh`), so `Restart=always` never got to run, and the
dashboard, the app, the iPhone and every agent's `shephrd` MCP were down for 29 minutes until someone ran
`systemctl start user@0.service`.

`scripts/harden-systemd.sh` makes the server the last thing to go, and makes the agents the first.

| | Before | After |
|---|---|---|
| Server unit | user unit in `user@0` | **system** unit `/etc/systemd/system/shephrd.service`, `User=root`, same command and environment |
| If the server is killed | restarted only while `user@0` lives | `Restart=always`, `RestartSec=5`, by PID 1 |
| A child that ignores SIGTERM | held a restart for 90 s (an update on 2026-12-11) | `TimeoutStopSec=15`: what is left of the group is killed after 15 s |
| OOM priority | default (0) | `OOMScoreAdjust=-900`, `MemoryLow=512M` |
| Agents (herdr and its children) | the SSH login's `session-N.scope`, no limit | `shephrd-agents.slice`: `MemoryHigh=5G` (reclaim, throttle), `MemoryMax=5800M` (an agent is OOM-killed inside the slice), `oom_score_adj` 300 |

## Why a system unit rather than protecting `user@0`

An `OOMScoreAdjust` on `user@.service` would be inherited by everything that manager starts. If herdr ever runs as its
`herdr.service`, that includes every agent, which then becomes as hard to kill as the server and defeats the point. A
system unit doesn't depend on any user manager or login at all. The server reaches herdr through its socket, so it needs
no unit ordering with it.

## Apply (restarts the server for a few seconds)

```bash
scripts/harden-systemd.sh              # dry run: prints the unit, the slice, and what moves; changes nothing
sudo scripts/harden-systemd.sh --apply
systemctl status shephrd shephrd-agents.slice
curl -s -o /dev/null -w '%{http_code}\n' -H 'X-Shephrd: 1' http://127.0.0.1:4848/api/state   # 200
```

Settings: `AGENTS_MEMORY_HIGH` (5G), `AGENTS_MEMORY_MAX` (5800M), `SERVER_MEMORY_LOW` (512M). Re-run with `--apply`
after changing them. It is idempotent: a re-run restarts the server only when its unit changed, so it is also how to
put a restarted herdr back in the slice.

Step 4 moves the **running** herdr server and every process under it into `herdr-agents.scope` without restarting
anything: no agent pane is lost. Agents herdr starts later land there too, because a child starts in its parent's cgroup.
The scope is started with herdr's PID alone and the rest are moved through `cgroup.procs`: `StartTransientUnit` with the
whole tree failed on the box with "No such process" every time. Memory the agents had already allocated stays charged
to the cgroup they were in (cgroup v2 doesn't move it), so the slice's limits cover new allocations and every agent
started from then on: right after applying, `MemoryCurrent` of the slice reads a few MB.

## After it is applied

- **Deploys** restart the system unit: `systemctl restart shephrd` (not `systemctl --user …`). `scripts/install-systemd.sh`
  refuses to run, so it can't start a second server next to it.
- **After a reboot**, start herdr inside the slice, so its agents are limited again:
  `systemd-run --scope --slice=shephrd-agents.slice choom -n 300 -- /root/.local/bin/herdr server` (from the login
  that owns the herdr session), or re-run `sudo scripts/harden-systemd.sh --apply` once herdr is up.
- Children the server starts itself (an Agent SDK turn for the Workspace agent) inherit `-900`. They are short-lived and
  part of the dashboard; agents proper run under herdr.

## Undo

```bash
sudo systemctl disable --now shephrd && sudo rm /etc/systemd/system/shephrd.service /etc/systemd/system/shephrd-agents.slice
sudo systemctl daemon-reload
systemctl --user enable --now shephrd        # the user unit is still in ~/.config/systemd/user
```

The scope ends on its own when herdr exits.
