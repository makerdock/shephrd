# The PA's limits are instructions, audited in the Group chat, not enforced

The PA uses Fleet HQ's tools first, then falls back to a raw shell and the herdr CLI. Fleet HQ is the acpx client, so it *could* gate each fallback command: auto-allow reads, and hold changes on unprompted turns for a click. The user chose not to. The PA's limits (unprompted it only sends Revive requests or nudges, at most once per Orchestrator per hour; it never answers a blocked prompt it wasn't told to) are **standing instructions** in its prompt. Every fallback command is announced in the Group chat as it runs. We picked autonomy over prevention, knowing that an unprompted approval of a blocked prompt can only be seen after it has already happened.

## Considered Options

- **Gate by effect:** reads run, changes on unprompted turns wait for a click. Rejected as too limiting at night.
- **Refuse only unprompted send-keys into a blocked pane.** Rejected. If this later proves necessary, it is the smallest enforcement to add back.

## Consequences

- **When Fleet HQ wakes the PA is Fleet HQ's decision, and that is enforced; what the PA does once awake is not.** A Stalled Verdict wakes the PA at most once per Orchestrator per hour (`pa/wake.ts` `StalledGate`, kept in `<dataDir>/pa/stalled-wakes.json` so a restart doesn't reset it). This limits Fleet HQ's own behaviour, not the PA's: within the hour a Stalled Verdict wakes nothing, so there is no unprompted turn that could send a second Revive request. Once woken, the PA is only *told* "at most one Revive request or nudge per Orchestrator per hour", as before, and the Group chat log is still how that is checked.
- Needs-you and Run-done wake the PA only on entry, to write the Update's text, and only when it is idle. The template posts whenever the PA can't answer within a minute, so the Group chat never waits on the PA. Progressing and Resting never wake it.
