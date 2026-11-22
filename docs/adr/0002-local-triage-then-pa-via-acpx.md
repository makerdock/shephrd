# Local Laya triage where facts overrule, and the user's own agent as the PA through acpx

Fleet HQ runs a **Status check** on every **Orchestrator** every 5 minutes. Running the user's Claude Code or Codex on each check would spend their plan on 22+ orchestrators × 12 checks an hour. So the check is classified locally, by **Laya** (Convai's open System-1 decision model, run on ONNX Runtime through `@receptron/laya`). Laya is on by default. It answers two typed questions per digest: a choice over the five **Verdicts**, and a yes/no "is the Lead agent's last message asking you something?".

**Hard facts from herdr overrule Laya.** A blocked Lead agent or **Spawned agent** is **Needs-you**, and a terminal tab tag (`[done N/N]`, `[failed k/N]`) is **Run-done**, whatever Laya says. Other facts rule Verdicts out, and Laya's best remaining answer stands: with no active **Fleet run** a tab is never **Stalled** or **Run-done**, **Stalled** also needs 30 minutes with nothing moving, and so on. Each Verdict records whether Laya or a fact decided it. When Laya can't load (missing weights, too little RAM), Status checks use facts only and the UI says so. Every digest, Verdict and your corrections of them are logged locally, so Laya's real accuracy can be measured and it can be trained later.

The **PA** is only woken when the **Verdict** calls for an Update or an action, or when the user talks to it. The PA is the user's existing Claude Code or Codex, driven through acpx (the Agent Client Protocol), so Fleet HQ has no model API key and no billing of its own.

## Considered Options

- **Cactus Needle (8–29 MB, typed tool calls).** The first choice. Replaced by Laya: in a zero-shot test on real digests, Needle got 1 of 4 Verdicts right. Laya got 2 of 5 with the same one-phrasing setup, and on 26 labelled live digests, with a digest built for it and facts overruling it, the final Verdict was right 23 times (see #6).
- **Laya alone, without facts.** Rejected. Zero-shot it is confidently wrong in ways a fact settles for free: it calls a blocked Codex update prompt Run-done, and a tab idle for two days Run-done at 0.72.
- **TypeSafe Jev (hosted API).** Rejected by the user in favour of a local model.
- **PA-only status checks.** Simpler, but it costs a PA turn per orchestrator per check.
- **Driving the harness by scraping a herdr pane.** acpx gives structured turns and persistent named sessions instead.

## Consequences

- Laya costs ~2 GB of RAM and ~7 s to load, and ~200 ms per check on an Apple-silicon CPU. It is loaded once, lazily, and kept warm. Checks run one at a time.
- Fleet HQ never downloads the 1.7 GB weights itself. They live in the package's cache path (`~/.cache/receptron-laya/receptron--laya-onnx/main`) or `LAYA_MODEL_DIR`, and the "Laya unavailable" notice says where to put them.
