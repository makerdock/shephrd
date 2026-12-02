# herdr spins a core after `agent.start` (herdr 0.9.5)

Found 2026-12-02 on a Mac where `herdr server` sat at ~100% of one core. The cause is in herdr; Shephrd triggers it on
every Session it starts and now works around it (`settleLaunch` in `server/src/herdr/client.ts`).

## What happens

`agent.start` puts the pane's agent in a "launch pending" state with two timers: ready after 3 s
(`AGENT_START_SETTLE_DELAY`) and give up after `timeout_ms`. herdr's main loop includes the earlier one in the deadline
it sleeps until (`next_headless_loop_deadline_with_git_refresh` → `state.next_managed_agent_deadline()`), but
`handle_scheduled_tasks_headless` has no branch for it. The launch is only reconciled
(`TerminalState::reconcile_managed_agent_at`) from two places:

- an `agent.get` for that pane (`reconcile_managed_agent_target`), or
- a change in that pane's agent state (the agent-state update in `app/actions.rs`, which reconciles after a mutation).

So once the timer is in the past and neither happens, `sleep_until` returns at once on every pass and the loop never
sleeps. An agent started with its prompt on argv is `working` within a second and its state does not change again until
its first turn ends, which can be half an hour.

Shephrd's `startAgent` polled `agent.get` only until the agent was `working`, `blocked` or ready, then stopped.

## Evidence

- `sample` of the live server: the main thread never blocks; all of its time is in `HeadlessServer::run` →
  `handle_scheduled_tasks_headless` / `stream_host_mouse_capture_mode` / `sync_immediate_pty_sources` (one loop pass
  after another). The PTY and tokio threads are parked.
- `herdr api snapshot` showed exactly one agent with `launch_pending: true`: the Session started 21 minutes earlier
  with a 60 s timeout, still on its first turn.
- One `herdr agent get` on that pane (this Session's own; the call reads the agent and, as a side effect, reconciles
  its launch): 99.2% → 1.7% (average over the next 8 minutes awake), same 17 panes.
  ![Live herdr CPU before and after one agent.get](../screens/herdr-launch-spin/before-after-live.png)
- The timeline fits. herdr's log has four `agent.start` calls since the 06:58 restart: 07:46:19 (a Session whose first
  turn was still running at the 08:00 reading of 99.5%) and three at 08:19:19–08:19:50. At 08:20, with the 07:46
  Session's turn over and the new launches not yet past their 60 s, herdr read 0.1–0.9%; the spin was back at 08:37.
  It was not continuous since the restart: herdr had used 29 min of CPU in its first 82 min. Agents restored at
  startup are not "launch pending" and don't trigger it.
- The Shephrd server was not the cause: it sent about one request a second to herdr's socket.

## Minimal repro (isolated herdr, no real agent)

```sh
R=$(mktemp -d /tmp/hr.XXXX); mkdir -p $R/home $R/bin
printf '#!/bin/sh\nexec /bin/sleep 600\n' > $R/bin/claude; chmod +x $R/bin/claude   # stand-in for the agent CLI
env -i HOME=$R/home XDG_CONFIG_HOME=$R/home/.config PATH=$R/bin:/usr/bin:/bin SHELL=/bin/zsh TERM=xterm-256color \
  HERDR_SOCKET_PATH=$R/h.sock herdr server &
HP=$!; sleep 2
export HERDR_SOCKET_PATH=$R/h.sock
call() { printf '%s\n' "$1" | nc -U $HERDR_SOCKET_PATH; }
call '{"id":"1","method":"workspace.create","params":{"cwd":"'$R'/home","label":"repro","focus":false}}'
PANE=$(herdr api snapshot | python3 -c 'import json,sys; print(json.load(sys.stdin)["result"]["snapshot"]["panes"][0]["pane_id"])')
sleep 2
call '{"id":"2","method":"agent.start","params":{"pane_id":"'$PANE'","kind":"claude","name":"claude-repro","timeout_ms":12000}}'
call '{"id":"3","method":"pane.report_agent","params":{"pane_id":"'$PANE'","source":"herdr:claude","agent":"claude","state":"working","message":null}}'
sleep 6; ps -o pcpu= -p $HP        # climbing towards 100 (51 after 6 s here: ps averages, and the server was niced)
herdr agent get $PANE >/dev/null   # reconciles the launch
sleep 4; ps -o pcpu= -p $HP        # 0.0
kill $HP
```

Run as written on 2026-12-02: 51.1% before the `agent.get`, 0.0% after. Sampled every second from Node with the same
calls (the server niced, on a loaded Mac): 0% for the first 3 s, then 77% on average for the next 22 s with no
`agent.get`; with Shephrd's `settleLaunch`, 0.0%.

![Isolated herdr CPU with and without settleLaunch](../screens/herdr-launch-spin/before-after-isolated.png)

## Shephrd's workaround

`startAgent` arms `settleLaunch(paneId, timeoutMs)`: one `agent.get` 250 ms past each timer (3.25 s, `timeout_ms` +
0.25 s, and once more 2 s later), in the background, stopping as soon as herdr reports `launch_pending` false or the
pane is gone. At most three requests per launch. It can go when herdr reconciles launches on its own timer.

The read at `timeout_ms` also ends the launch on time. Before, herdr kept refusing `agent.prompt` on such a pane ("is
not an active named agent") until something else happened to call `agent.get`; the load guard's own notices to a
freshly started Session failed that way every 15 s.

## What is verified, and what is not

- Verified on the live herdr: a real Session, working, 21 minutes past its 60 s launch timeout; one `agent.get` ended
  the spin and herdr reported the launch over. That is the read `settleLaunch` sends at `timeout_ms` + 0.25 s.
- Verified on an isolated herdr: the spin from second 3 without any `agent.get`, and none with `settleLaunch`. There the
  stand-in agent reads as idle, so the 3.25 s read ends the launch at once.
- Not exercised on a real herdr: a launch still pending at the 3.25 s read and ended by the `timeout_ms` read, in one
  run. That needs a real agent mid-turn. herdr's source says the first read moves the wake-up to `timeout_ms`
  (`ready_after` becomes `None`), and `settle-launch.test.ts` covers Shephrd's side against a fake herdr. The first
  Session started after this ships shows it: `herdr server` should stay near idle through that Session's first turn.
- The live Shephrd server runs from its own checkout and was not restarted for this, so the fix is not live yet.

## Upstream issue (draft, for herdrdev/herdr)

**Title:** Server busy-loops at 100% CPU after `agent.start` until `agent.get` is called or the agent's state changes

**Version:** herdr 0.9.5 (protocol 22), macOS 26, headless server with one attached client.

**What happens.** After `agent.start`, `herdr server` uses 100% of one core from 3 s after the call (and again from
`timeout_ms` after it) until either an `agent.get` targets that pane or the pane's agent state changes. With an agent
that goes straight to `working` on a prompt passed in `args`, that is the whole first turn.

**Why.** `App::next_headless_loop_deadline_with_git_refresh` includes `state.next_managed_agent_deadline()`
(`ready_after`, then `deadline`, of `ManagedAgentPhase::Pending`), but `HeadlessServer::handle_scheduled_tasks_headless`
never acts on it. `reconcile_managed_agent_at` is only reached from `reconcile_managed_agent_target` (`agent.get`) and
from the agent-state mutation path. A due managed-agent deadline therefore stays due, `sleep_until_or_pending` returns
immediately, and the loop spins.

**Repro.** The script above (a `sleep` standing in for the agent CLI, `pane.report_agent … working` standing in for its
hooks). CPU goes to ~100% 3 s after `agent.start`; `herdr agent get <pane>` brings it back to ~0%.

**Expected.** The server reconciles pending managed agents when their deadline falls due, e.g. in
`handle_scheduled_tasks_headless`:

```rust
if self.app.state.next_managed_agent_deadline().is_some_and(|d| now >= d) {
    changed |= self.app.reconcile_due_managed_agents(now); // reconcile_managed_agent_at for each Pending terminal
}
```

and, as a guard, `next_managed_agent_deadline` should not return an instant the reconcile would leave unchanged.

**Workaround.** Call `agent.get` on the pane just after 3 s and just after `timeout_ms`.
