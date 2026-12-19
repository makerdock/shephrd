#!/usr/bin/env bash
# Ask Shephrd for NoMac's key on this box (the `nomac_key` call): a box made while NoMac spend was over the daily cap has none,
# and after the 00:00 UTC reset it can get one without a new Session. Shephrd re-checks credit, the cap and that the Session's
# own work is Swift/Xcode; on a grant it writes NOMAC_API_KEY into ~/.config/shephrd/env and `ok` into ~/.shephrd/nomac-status.
#   GRANTED            0   the key is in ~/.config/shephrd/env (nomac-check.sh / nomac-run.sh source it)
#   REFUSED: <why>     1   still over the cap (the reason says when it resets), not Swift work, no key on the server...
#   NO_ANSWER          2   Shephrd did not answer in $NOMAC_GRANT_WAIT_SECS (default 45); try again
#   NOT_IN_CLOUD       3   no ~/.shephrd outbox: this is not a cloud box
#   --cap              ask for the cap decision instead (`nomac_cap_decision`): use it when REFUSED says the daily cap is reached.
#                      Shephrd shows the user ONE card (raise today's cap?); a Raise re-grants this box. CAP_CARD: <text>, 0.
# Never prints the key (the reply never holds it).
home=${HOME:-}
[ -d "$home/.shephrd" ] && command -v node >/dev/null 2>&1 || { echo "NOT_IN_CLOUD"; exit 3; }
mkdir -p "$home/.shephrd/inbox"
exec node - "$@" <<'JS'
const fs = require("fs");
const cap = process.argv.includes("--cap");
const home = process.env.HOME, wait = Number(process.env.NOMAC_GRANT_WAIT_SECS) || 45;
const id = Date.now() + "-" + Math.random().toString(36).slice(2, 10);
fs.appendFileSync(home + "/.shephrd/outbox.jsonl", JSON.stringify({ id, v: 1, ts: Date.now(), kind: "call", tool: cap ? "nomac_cap_decision" : "nomac_key", args: {} }) + "\n");
const file = home + "/.shephrd/inbox/" + id + ".json";
const end = Date.now() + wait * 1000;
(function poll() {
  let r = null;
  try { r = JSON.parse(fs.readFileSync(file, "utf8")); fs.unlinkSync(file); } catch {}
  if (r) {
    const g = r.result || {};
    if (cap) { console.log(r.ok && g.ok ? "CAP_CARD: " + (g.raised ? "raised" : "already up") + ", suggested $" + g.suggestedUsd + " for today; wait for the user, then run nomac-grant.sh again" : "REFUSED: " + String(g.reason || r.error || "no reason given").replace(/\s+/g, " ").slice(0, 500)); process.exit(r.ok && g.ok ? 0 : 1); }
    if (r.ok && g.granted) { console.log("GRANTED"); process.exit(0); }
    console.log("REFUSED: " + String(g.reason || r.error || "no reason given").replace(/\s+/g, " ").slice(0, 500));
    process.exit(1);
  }
  if (Date.now() > end) { console.log("NO_ANSWER"); process.exit(2); }
  setTimeout(poll, 500);
})();
JS
