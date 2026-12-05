#!/usr/bin/env bash
# Shephrd + herdr on a VPS: turns a fresh Ubuntu 24.04 box (Debian 12 best effort) into a Shephrd server that your Mac
# and iPhone reach over Tailscale. Idempotent: re-run it to upgrade; a run with nothing to do changes nothing.
#
# Everything runs as root (herdr, the server, every agent), so agents reach everything on the box. Treat a paired
# device like a root shell. A box set up before that, with a `shephrd` user, is moved over on the next run (step 3).
#
#   sudo bash install.sh              # install or upgrade; asks for any secret it doesn't have yet
#   sudo bash install.sh --secrets    # ask for every secret again and rotate the ones you give (empty answer = keep)
#   sudo bash install.sh --pair       # also print a new Mac pairing code (the first full install always does)
#
# Secrets are never taken from argv or cloud-init user-data. On a terminal they're prompted for (no echo). Otherwise
# they're read from stdin as KEY=VALUE lines, e.g.
#   sudo bash install.sh < secrets.env
# with any of these keys:
#   CLAUDE_CODE_OAUTH_TOKEN   from `claude setup-token` on your Mac (or ANTHROPIC_API_KEY, an API key, instead)
#   GH_TOKEN                  a fine-grained GitHub PAT: clones the private Shephrd repo and REPOS
#   TS_AUTHKEY                a one-off, preauthorized Tailscale auth key
# Without a terminal and without stdin (cloud-init), the steps that need a missing secret are skipped and named at the end.
#
# Settings (environment, all optional):
#   REPOS="owner/a owner/b"     repos cloned with `gh repo clone` into /root/code/
#   SHEPHRD_REPO=makerdock/shephrd, SHEPHRD_REF=main
#                               where the Shephrd repo comes from, cloned to /root/shephrd after `gh auth`
#   SHEPHRD_SRC=/path/to/shephrd
#                               clone from a local checkout instead (tests); a GitHub token is then optional
#   SHEPHRD_NO_TAILSCALE=1      test mode for a box without Tailscale; needs SHEPHRD_REMOTE_HOST=<an address of this box>
#   SHEPHRD_REMOTE_HOST=<ip>    the address the phone/Mac listener (:4849) binds to (default: the Tailscale IPv4)
#   TAILSCALE_SSH=1             also turn on Tailscale SSH (`tailscale up --ssh`)
#   SHEPHRD_KEEP_PUBLIC_SSH=1   keep port 22 open on every interface even once Tailscale is up
set -euo pipefail
umask 022

SH_USER=root
OLD_USER=shephrd # the user boxes installed before root ran it all; migrated away in step 3
SHEPHRD_REPO="${SHEPHRD_REPO:-makerdock/shephrd}"
SHEPHRD_REF="${SHEPHRD_REF:-main}"
SHEPHRD_SRC="${SHEPHRD_SRC:-}"
SHEPHRD_NO_TAILSCALE="${SHEPHRD_NO_TAILSCALE:-}"
SHEPHRD_REMOTE_HOST="${SHEPHRD_REMOTE_HOST:-}"
TAILSCALE_SSH="${TAILSCALE_SSH:-}"
SHEPHRD_KEEP_PUBLIC_SSH="${SHEPHRD_KEEP_PUBLIC_SSH:-}"
REPOS="${REPOS:-}"
API_PORT=4848
LAN_PORT=4849
ROTATE=0
PAIR=0

for arg in "$@"; do
  case "$arg" in
    --secrets) ROTATE=1 ;;
    --pair) PAIR=1 ;;
    -h | --help) sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $arg (try --help)" >&2; exit 2 ;;
  esac
done

# ---- output ------------------------------------------------------------------------------------------------------------
CHANGES=0
SKIPPED=()
step() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
ok() { printf '  ✓ %s\n' "$*"; }
did() { printf '  + %s\n' "$*"; CHANGES=$((CHANGES + 1)); }
warn() { printf '  ! %s\n' "$*" >&2; }
skip() { printf '  - %s\n' "$*"; SKIPPED+=("$*"); }
die() { printf '\n✗ %s\n' "$*" >&2; exit 1; }

# ---- preflight ---------------------------------------------------------------------------------------------------------
[ "$(id -u)" -eq 0 ] || die "run as root: sudo bash $0"
[ -r /etc/os-release ] || die "no /etc/os-release: Ubuntu 24.04 or Debian 12 only"
# shellcheck disable=SC1091
. /etc/os-release
case "${ID:-}" in
  ubuntu | debian) ;;
  *) die "unsupported distribution '${ID:-unknown}': Ubuntu 24.04 or Debian 12 only" ;;
esac
[ -d /run/systemd/system ] || die "systemd is not running: the units need it"
if [ -n "$SHEPHRD_NO_TAILSCALE" ] && [ -z "$SHEPHRD_REMOTE_HOST" ]; then
  die "SHEPHRD_NO_TAILSCALE=1 needs SHEPHRD_REMOTE_HOST=<an address of this box>"
fi
if [ -n "$SHEPHRD_SRC" ] && [ ! -d "$SHEPHRD_SRC" ]; then
  die "SHEPHRD_SRC=$SHEPHRD_SRC is not a directory"
fi
export DEBIAN_FRONTEND=noninteractive

# ---- secrets (collected up front, applied where they're needed) --------------------------------------------------------
# They live only in this shell's variables: never argv, never echoed, tracing off while they're around.
case $- in *x*) set +x; echo "  (tracing turned off: this script handles secrets)" ;; esac
IN_CLAUDE_OAUTH=""
IN_ANTHROPIC_KEY=""
IN_GH_TOKEN=""
IN_TS_AUTHKEY=""
if [ ! -t 0 ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in "" | \#*) continue ;; esac
    key="${line%%=*}"
    value="${line#*=}"
    case "$key" in
      CLAUDE_CODE_OAUTH_TOKEN) IN_CLAUDE_OAUTH="$value" ;;
      ANTHROPIC_API_KEY) IN_ANTHROPIC_KEY="$value" ;;
      GH_TOKEN | GITHUB_TOKEN) IN_GH_TOKEN="$value" ;;
      TS_AUTHKEY | TAILSCALE_AUTHKEY) IN_TS_AUTHKEY="$value" ;;
      *) warn "ignoring unknown key on stdin: $key" ;;
    esac
  done
  unset line key value
fi
INTERACTIVE=0
[ -t 0 ] && INTERACTIVE=1
ask_secret() { # ask_secret <var> <prompt>: reads without echo from the terminal; an empty answer leaves <var> empty
  local answer=""
  [ "$INTERACTIVE" -eq 1 ] || return 0
  read -rsp "  $2: " answer
  echo
  printf -v "$1" '%s' "$answer"
}

# ---- 1. base packages --------------------------------------------------------------------------------------------------
step "Base packages"
APT_UPDATED=0
apt_update() { [ "$APT_UPDATED" -eq 1 ] || { apt-get update -qq; APT_UPDATED=1; }; }
missing=()
for pkg in git curl ca-certificates gnupg build-essential openssl unattended-upgrades ufw; do
  [ "$(dpkg-query -W -f='${Status}' "$pkg" 2>/dev/null)" = "install ok installed" ] || missing+=("$pkg")
done
if [ "${#missing[@]}" -gt 0 ]; then
  apt_update
  apt-get install -y -qq "${missing[@]}" >/dev/null
  did "installed ${missing[*]}"
else
  ok "git curl build-essential openssl unattended-upgrades ufw present"
fi

write_root_file() { # write_root_file <path> <mode> <content>: rewrites only when the content differs
  if [ -f "$1" ] && [ "$(cat "$1")" = "$3" ]; then return 1; fi
  printf '%s\n' "$3" > "$1.tmp" && chmod "$2" "$1.tmp" && mv "$1.tmp" "$1"
}
if write_root_file /etc/apt/apt.conf.d/20auto-upgrades 644 'APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";'; then
  did "unattended-upgrades turned on"
else
  ok "unattended-upgrades on"
fi

if ! command -v gh >/dev/null 2>&1; then
  install -d -m 755 /etc/apt/keyrings
  curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg
  chmod 644 /etc/apt/keyrings/githubcli-archive-keyring.gpg
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
    > /etc/apt/sources.list.d/github-cli.list
  APT_UPDATED=0
  apt_update
  apt-get install -y -qq gh >/dev/null
  did "installed gh $(gh --version | head -1 | awk '{print $3}')"
else
  ok "gh $(gh --version | head -1 | awk '{print $3}')"
fi

# ---- 2. Node 24 --------------------------------------------------------------------------------------------------------
step "Node 24"
node_major() { command -v node >/dev/null 2>&1 && node -p 'process.versions.node.split(".")[0]' || echo 0; }
if [ "$(node_major)" -lt 24 ]; then
  tmp_setup="$(mktemp)"
  curl -fsSL https://deb.nodesource.com/setup_24.x -o "$tmp_setup"
  bash "$tmp_setup" >/dev/null 2>&1 || die "the NodeSource setup failed: run bash $tmp_setup to see why"
  rm -f "$tmp_setup"
  apt-get install -y -qq nodejs >/dev/null
  APT_UPDATED=1
  [ "$(node_major)" -ge 24 ] || die "NodeSource didn't give Node 24 (have $(node -v 2>/dev/null || echo none))"
  did "installed node $(node -v)"
else
  ok "node $(node -v)"
fi

# ---- 3. root's user manager, and moving off the old `shephrd` user ---------------------------------------------------
step "Running as $SH_USER"
SH_UID="$(id -u "$SH_USER")"
SH_HOME="$(getent passwd "$SH_USER" | cut -d: -f6)"
SH_PATH="$SH_HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
REPO="$SH_HOME/shephrd"
ENV_FILE="$SH_HOME/.config/shephrd/env"
STATE_DIR="$SH_HOME/.local/state/shephrd"
# The units are user units in root's own user manager (not system units), so the layout matches a desktop install.
if [ ! -e "/var/lib/systemd/linger/$SH_USER" ]; then
  loginctl enable-linger "$SH_USER"
  did "lingering on (its user units run without a login)"
else
  ok "lingering on"
fi
if ! systemctl is-active --quiet "user@$SH_UID.service"; then
  systemctl start "user@$SH_UID.service"
fi
for _ in $(seq 1 50); do [ -S "/run/user/$SH_UID/bus" ] && break; sleep 0.2; done
[ -S "/run/user/$SH_UID/bus" ] || die "the systemd user manager for $SH_USER didn't start"

# A box installed when a `shephrd` user ran everything: stop its server (the ports move to root's), keep its herdr
# running (stopping it ends every pane) but off at boot, and bring its data and token over when root has none yet.
if id -u "$OLD_USER" >/dev/null 2>&1; then
  OLD_UID="$(id -u "$OLD_USER")"
  OLD_HOME="$(getent passwd "$OLD_USER" | cut -d: -f6)"
  old_uctl() { runuser -u "$OLD_USER" -- env XDG_RUNTIME_DIR="/run/user/$OLD_UID" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$OLD_UID/bus" systemctl --user "$@"; }
  if [ -S "/run/user/$OLD_UID/bus" ]; then
    if old_uctl is-enabled --quiet shephrd.service 2>/dev/null || old_uctl is-active --quiet shephrd.service 2>/dev/null; then
      old_uctl disable --now --quiet shephrd.service
      did "stopped and disabled $OLD_USER's shephrd.service (root's takes its ports)"
    fi
    if old_uctl is-enabled --quiet herdr.service 2>/dev/null; then
      old_uctl disable --quiet herdr.service
      did "disabled $OLD_USER's herdr.service at boot"
    fi
    if old_uctl is-active --quiet herdr.service 2>/dev/null; then
      warn "$OLD_USER's herdr is still running so its panes live on; stop it when you choose: runuser -u $OLD_USER -- env XDG_RUNTIME_DIR=/run/user/$OLD_UID systemctl --user stop herdr"
    fi
  fi
  if [ -d "$OLD_HOME/.shephrd" ] && [ ! -e "$SH_HOME/.shephrd" ]; then
    cp -a "$OLD_HOME/.shephrd" "$SH_HOME/.shephrd"
    chown -R "$SH_USER:$SH_USER" "$SH_HOME/.shephrd"
    did "copied $OLD_HOME/.shephrd to $SH_HOME/.shephrd (paired devices and history come along)"
  fi
  if [ -f "$OLD_HOME/.config/shephrd/env" ] && [ ! -e "$ENV_FILE" ]; then
    install -D -m 600 -o "$SH_USER" -g "$SH_USER" "$OLD_HOME/.config/shephrd/env" "$ENV_FILE"
    did "copied the Claude token from $OLD_HOME/.config/shephrd/env"
  fi
  [ -d "$OLD_HOME/code" ] && ok "repos under $OLD_HOME/code stay there; root can open them as Workspaces"
fi

# Runs a command as $SH_USER, with a clean environment that reaches its systemd user manager.
as_user() {
  (cd "$SH_HOME" && runuser -u "$SH_USER" -- env -i \
    HOME="$SH_HOME" USER="$SH_USER" LOGNAME="$SH_USER" SHELL=/bin/bash LANG=C.UTF-8 PATH="$SH_PATH" \
    XDG_RUNTIME_DIR="/run/user/$SH_UID" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$SH_UID/bus" "$@")
}
as_user mkdir -p "$SH_HOME/.local/bin" "$SH_HOME/.config/systemd/user" "$STATE_DIR" "$SH_HOME/code"
as_user install -d -m 700 "$SH_HOME/.config/shephrd"

# ---- 4. herdr, Claude Code and NoMac -----------------------------------------------------------------------------------
step "herdr, Claude Code and NoMac"
if [ ! -x "$SH_HOME/.local/bin/herdr" ]; then
  as_user bash -c 'curl -fsSL https://herdr.dev/install.sh | sh' >/dev/null
  did "installed $(as_user herdr --version)"
else
  ok "$(as_user herdr --version) (upgrade: herdr update)"
fi
if [ ! -x "$SH_HOME/.local/bin/claude" ]; then
  as_user bash -c 'curl -fsSL https://claude.ai/install.sh | bash' >/dev/null
  did "installed Claude Code $(as_user claude --version 2>/dev/null | head -1)"
else
  ok "Claude Code $(as_user claude --version 2>/dev/null | head -1) (it updates itself)"
fi
# NoMac (nomac.app): cloud Macs for Xcode builds and the iOS Simulator, which agents on this Linux box can't run here.
# A user-prefix npm install, so it lands in ~/.local/bin beside herdr. Signing in is a browser approval, so it's left to
# you: `runuser -u shephrd -- nomac login`, then approve the link it prints.
if [ ! -x "$SH_HOME/.local/bin/nomac" ]; then
  as_user npm install -g --prefix "$SH_HOME/.local" @nomac/cli >/dev/null 2>&1 || die "npm couldn't install @nomac/cli"
  did "installed NoMac CLI $(as_user nomac --version)"
else
  ok "NoMac CLI $(as_user nomac --version) (upgrade: npm install -g --prefix ~/.local @nomac/cli)"
fi
if ! as_user nomac whoami >/dev/null 2>&1; then
  skip "NoMac isn't signed in: runuser -u $SH_USER -- nomac login"
fi
# acpx drives the orchestrator when its harness is switched away from the embedded SDK
# (docs/plans/orchestrator-harness.md): the server expects the binary on PATH and never bundles it.
if [ ! -x "$SH_HOME/.local/bin/acpx" ]; then
  as_user npm install -g --prefix "$SH_HOME/.local" acpx >/dev/null 2>&1 || die "npm couldn't install acpx"
  did "installed acpx $(as_user acpx --version 2>/dev/null)"
else
  ok "acpx $(as_user acpx --version 2>/dev/null) (upgrade: npm install -g --prefix ~/.local acpx@latest)"
fi
# Codex, the orchestrator's other acpx harness. Sign-in is yours: `runuser -u shephrd -- codex login` prints a
# browser link, or copy ~/.codex/auth.json over from a signed-in machine.
if [ ! -x "$SH_HOME/.local/bin/codex" ]; then
  as_user npm install -g --prefix "$SH_HOME/.local" @openai/codex >/dev/null 2>&1 || die "npm couldn't install @openai/codex"
  did "installed Codex CLI $(as_user codex --version 2>/dev/null | head -1)"
else
  ok "Codex CLI $(as_user codex --version 2>/dev/null | head -1) (upgrade: npm install -g --prefix ~/.local @openai/codex@latest)"
fi
if [ ! -f "$SH_HOME/.codex/auth.json" ]; then
  skip "Codex isn't signed in: runuser -u $SH_USER -- codex login, or copy ~/.codex/auth.json over"
fi

# ---- 5. Tailscale ------------------------------------------------------------------------------------------------------
step "Tailscale"
TS_UP=0
TS_DNS=""
if [ -n "$SHEPHRD_NO_TAILSCALE" ]; then
  skip "Tailscale skipped (SHEPHRD_NO_TAILSCALE=1): the listener binds to $SHEPHRD_REMOTE_HOST"
else
  if ! command -v tailscale >/dev/null 2>&1; then
    tmp_ts="$(mktemp)"
    curl -fsSL https://tailscale.com/install.sh -o "$tmp_ts"
    sh "$tmp_ts" >/dev/null
    rm -f "$tmp_ts"
    did "installed tailscale $(tailscale version | head -1)"
  else
    ok "tailscale $(tailscale version | head -1)"
  fi
  ts_running() { tailscale status >/dev/null 2>&1; }
  if ! ts_running || { [ "$ROTATE" -eq 1 ] && [ -n "$IN_TS_AUTHKEY" ]; } || { [ "$ROTATE" -eq 1 ] && [ "$INTERACTIVE" -eq 1 ]; }; then
    [ -n "$IN_TS_AUTHKEY" ] || ask_secret IN_TS_AUTHKEY "Tailscale auth key (tskey-auth-…, empty to skip)"
    if [ -n "$IN_TS_AUTHKEY" ]; then
      ts_args=(up --auth-key=file:/dev/stdin --hostname="$(hostname -s)")
      [ -n "$TAILSCALE_SSH" ] && ts_args+=(--ssh)
      ts_running && ts_args+=(--force-reauth)
      printf '%s' "$IN_TS_AUTHKEY" | tailscale "${ts_args[@]}" >/dev/null
      did "tailscale up$([ -n "$TAILSCALE_SSH" ] && echo ' (with Tailscale SSH)')"
    elif ! ts_running; then
      skip "Tailscale is not up: no auth key. Re-run with TS_AUTHKEY (or on a terminal) to bring it up"
    fi
  else
    ok "tailscale up"
  fi
  IN_TS_AUTHKEY=""
  if ts_running; then
    TS_UP=1
    [ -n "$SHEPHRD_REMOTE_HOST" ] || SHEPHRD_REMOTE_HOST="$(tailscale ip -4 | head -1)"
    TS_DNS="$(tailscale status --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write((JSON.parse(s).Self?.DNSName??"").replace(/\.$/,""))}catch{}})')"
    ok "this box is $SHEPHRD_REMOTE_HOST${TS_DNS:+ ($TS_DNS)} on the tailnet"
  fi
fi

# ---- 6. secrets: Claude and GitHub -------------------------------------------------------------------------------------
step "Secrets"
env_get() { [ -f "$ENV_FILE" ] && sed -n "s/^$1=//p" "$ENV_FILE" | tail -1; }
have_claude=0
{ [ -n "$(env_get CLAUDE_CODE_OAUTH_TOKEN)" ] || [ -n "$(env_get ANTHROPIC_API_KEY)" ]; } && have_claude=1
if [ -z "$IN_CLAUDE_OAUTH$IN_ANTHROPIC_KEY" ] && { [ "$have_claude" -eq 0 ] || [ "$ROTATE" -eq 1 ]; }; then
  ask_secret IN_CLAUDE_OAUTH "Claude token from \`claude setup-token\` (empty: enter an API key next)"
  [ -n "$IN_CLAUDE_OAUTH" ] || ask_secret IN_ANTHROPIC_KEY "ANTHROPIC_API_KEY (empty to skip)"
fi
ENV_CHANGED=0
if [ -n "$IN_CLAUDE_OAUTH$IN_ANTHROPIC_KEY" ]; then
  # Keep every other line of the file; replace only the keys given.
  new_env=""
  if [ -f "$ENV_FILE" ]; then
    new_env="$(grep -v -e '^CLAUDE_CODE_OAUTH_TOKEN=' -e '^ANTHROPIC_API_KEY=' "$ENV_FILE" || true)"
    [ -n "$new_env" ] && new_env+=$'\n'
  fi
  [ -n "$IN_CLAUDE_OAUTH" ] && new_env+="CLAUDE_CODE_OAUTH_TOKEN=$IN_CLAUDE_OAUTH"$'\n'
  [ -n "$IN_ANTHROPIC_KEY" ] && new_env+="ANTHROPIC_API_KEY=$IN_ANTHROPIC_KEY"$'\n'
  if [ ! -f "$ENV_FILE" ] || [ "$(cat "$ENV_FILE")"$'\n' != "$new_env" ]; then
    tmp_env="$(mktemp "$SH_HOME/.config/shephrd/.env.XXXXXX")"
    printf '%s' "$new_env" > "$tmp_env"
    chown "$SH_USER:$SH_USER" "$tmp_env"
    chmod 600 "$tmp_env"
    mv "$tmp_env" "$ENV_FILE"
    ENV_CHANGED=1
    did "wrote $ENV_FILE (0600): $(printf '%s\n' "$new_env" | sed -n 's/=.*//p' | paste -sd' ' -)"
  else
    ok "$ENV_FILE already holds that token"
  fi
  unset new_env
elif [ "$have_claude" -eq 1 ]; then
  ok "Claude token in $ENV_FILE (rotate: --secrets)"
else
  skip "no Claude token: the Workspace agent and herdr's agents can't sign in. Re-run with --secrets"
fi
IN_CLAUDE_OAUTH=""
IN_ANTHROPIC_KEY=""
if [ -f "$ENV_FILE" ]; then
  if [ "$(stat -c '%a %U' "$ENV_FILE")" != "600 $SH_USER" ]; then
    chown "$SH_USER:$SH_USER" "$ENV_FILE"
    chmod 600 "$ENV_FILE"
    did "fixed $ENV_FILE to 0600 $SH_USER"
  fi
fi

gh_authed() { as_user gh auth status --hostname github.com >/dev/null 2>&1; }
if ! gh_authed || [ "$ROTATE" -eq 1 ]; then
  if [ -z "$IN_GH_TOKEN" ]; then
    if [ -n "$SHEPHRD_SRC" ] && [ -z "$REPOS" ] && ! gh_authed; then
      ask_secret IN_GH_TOKEN "GitHub PAT (optional with SHEPHRD_SRC, empty to skip)"
    else
      ask_secret IN_GH_TOKEN "GitHub fine-grained PAT$(gh_authed && echo ' (empty: keep the current one)')"
    fi
  fi
  if [ -n "$IN_GH_TOKEN" ]; then
    printf '%s\n' "$IN_GH_TOKEN" | as_user gh auth login --hostname github.com --git-protocol https --with-token
    as_user gh auth setup-git --hostname github.com
    did "gh signed in as $(as_user gh api user --jq .login 2>/dev/null || echo '?') (git uses it too)"
  elif gh_authed; then
    ok "gh signed in (kept)"
  elif [ -n "$SHEPHRD_SRC" ] && [ -z "$REPOS" ]; then
    skip "gh not signed in (not needed with SHEPHRD_SRC and no REPOS)"
  else
    skip "gh not signed in: the private repo and REPOS can't be cloned. Re-run with GH_TOKEN (or on a terminal)"
  fi
else
  ok "gh signed in (rotate: --secrets)"
fi
IN_GH_TOKEN=""

# ---- 7. the Shephrd repo -----------------------------------------------------------------------------------------------
step "Shephrd at $REPO"
CODE_CHANGED=0
# A local SHEPHRD_SRC belongs to another user, so git's ownership check has to be waived for it.
git_u() { if [ -n "$SHEPHRD_SRC" ]; then as_user git -c safe.directory='*' "$@"; else as_user git "$@"; fi; }
if [ ! -d "$REPO/.git" ]; then
  if [ -n "$SHEPHRD_SRC" ]; then
    git_u clone --quiet "$SHEPHRD_SRC" "$REPO"
  elif gh_authed; then
    as_user gh repo clone "$SHEPHRD_REPO" "$REPO" -- --quiet
  else
    echo
    echo "Stopped before cloning $SHEPHRD_REPO: it's private and gh isn't signed in. To finish, SSH in and run:"
    echo "  sudo bash $(readlink -f "$0")        # asks for the GitHub PAT, the Claude token and the Tailscale key"
    exit 0
  fi
  git_u -C "$REPO" checkout --quiet "$SHEPHRD_REF"
  CODE_CHANGED=1
  did "cloned $([ -n "$SHEPHRD_SRC" ] && echo "$SHEPHRD_SRC" || echo "$SHEPHRD_REPO") @ $SHEPHRD_REF ($(git_u -C "$REPO" rev-parse --short HEAD))"
else
  before="$(git_u -C "$REPO" rev-parse HEAD)"
  git_u -C "$REPO" fetch --quiet origin
  if [ "$(git_u -C "$REPO" rev-parse --abbrev-ref HEAD)" != "$SHEPHRD_REF" ]; then
    git_u -C "$REPO" checkout --quiet "$SHEPHRD_REF"
  fi
  if [ "$(git_u -C "$REPO" rev-parse HEAD)" != "$(git_u -C "$REPO" rev-parse "origin/$SHEPHRD_REF")" ]; then
    git_u -C "$REPO" merge --quiet --ff-only "origin/$SHEPHRD_REF" ||
      die "$REPO has local commits or changes that block a fast-forward to origin/$SHEPHRD_REF: sort them out, then re-run"
  fi
  after="$(git_u -C "$REPO" rev-parse HEAD)"
  if [ "$before" != "$after" ]; then
    CODE_CHANGED=1
    did "updated $SHEPHRD_REF ${before:0:7} → ${after:0:7}"
  else
    ok "$SHEPHRD_REF at ${after:0:7}, up to date"
  fi
fi
lock_hash="$(sha256sum "$REPO/package-lock.json" | cut -d' ' -f1)"
if [ ! -d "$REPO/node_modules" ] || [ "$(cat "$STATE_DIR/npm-ci.sha256" 2>/dev/null)" != "$lock_hash" ]; then
  as_user bash -c "cd '$REPO' && npm ci --no-audit --no-fund --loglevel=error" >/dev/null
  as_user bash -c "printf '%s\n' '$lock_hash' > '$STATE_DIR/npm-ci.sha256'"
  CODE_CHANGED=1
  did "npm ci"
else
  ok "dependencies match package-lock.json"
fi

# ---- 8. units: herdr and shephrd ---------------------------------------------------------------------------------------
step "systemd user units"
uctl() { as_user systemctl --user "$@"; }
HERDR_UNIT="$SH_HOME/.config/systemd/user/herdr.service"
if ! cmp -s "$REPO/deploy/vps/herdr.service" "$HERDR_UNIT"; then
  as_user install -m 644 "$REPO/deploy/vps/herdr.service" "$HERDR_UNIT"
  uctl daemon-reload
  did "wrote herdr.service"
  if uctl is-active --quiet herdr.service; then
    warn "herdr.service changed but keeps running the old unit: restarting it ends every pane, so do it when you choose (systemctl --user restart herdr)"
  fi
fi
uctl is-enabled --quiet herdr.service || { uctl enable --quiet herdr.service; did "enabled herdr.service"; }
herdr_answers() { pgrep -u "$SH_USER" -f "herdr server$" >/dev/null; }
if ! uctl is-active --quiet herdr.service && herdr_answers; then
  ok "herdr already running outside herdr.service (started by hand): using it; the unit takes over after a reboot"
elif ! uctl is-active --quiet herdr.service; then
  uctl start herdr.service
  did "started herdr.service"
elif [ "$ENV_CHANGED" -eq 1 ]; then
  warn "herdr.service reads the new token only after a restart, which ends every pane: systemctl --user restart herdr"
else
  ok "herdr.service active"
fi
for _ in $(seq 1 50); do [ -S "$SH_HOME/.config/herdr/herdr.sock" ] && break; sleep 0.2; done
[ -S "$SH_HOME/.config/herdr/herdr.sock" ] || die "herdr didn't open its socket: journalctl --user -u herdr (as $SH_USER)"

systemd_env=(SHEPHRD_LAN=1)
if [ -n "$SHEPHRD_REMOTE_HOST" ]; then
  systemd_env+=(SHEPHRD_REMOTE_HOST="$SHEPHRD_REMOTE_HOST")
else
  warn "no Tailscale address and no SHEPHRD_REMOTE_HOST: the :$LAN_PORT listener stays off until Tailscale is up (re-run then)"
fi
[ "$TS_UP" -eq 1 ] && systemd_env+=(SHEPHRD_REMOTE=1)
[ -n "$TS_DNS" ] && systemd_env+=(SHEPHRD_REMOTE_HOSTNAMES="$TS_DNS")
restart_flag=(--if-changed)
if [ "$CODE_CHANGED" -eq 1 ] || [ "$ENV_CHANGED" -eq 1 ]; then restart_flag=(); fi
systemd_out="$(as_user env "${systemd_env[@]}" "$REPO/scripts/install-systemd.sh" "${restart_flag[@]}")"
case "$systemd_out" in
  *unchanged*) ok "${systemd_out#✓ }" ;;
  *) did "${systemd_out#✓ }" ;;
esac

# ---- 9. plugins --------------------------------------------------------------------------------------------------------
step "Plugins"
# Never `cmd | grep -q` here: with pipefail, grep quitting early SIGPIPEs cmd and the check fails at random.
has() { grep -q -- "$1" <<<"$2"; }
if has 'shephrd' "$(as_user claude plugin marketplace list 2>/dev/null)"; then
  ok "Claude Code marketplace 'shephrd'"
else
  as_user claude plugin marketplace add "$REPO" >/dev/null
  did "Claude Code marketplace 'shephrd' added"
fi
if has 'shephrd@shephrd' "$(as_user claude plugin list 2>/dev/null)"; then
  ok "Claude Code plugin shephrd@shephrd"
else
  as_user claude plugin install shephrd@shephrd >/dev/null
  did "Claude Code plugin shephrd@shephrd installed"
fi
if has "local:$REPO/plugins/herdr" "$(as_user herdr plugin list 2>/dev/null)"; then
  ok "herdr plugin linked"
else
  as_user herdr plugin link "$REPO/plugins/herdr" >/dev/null
  did "herdr plugin linked ($REPO/plugins/herdr)"
fi
if [ -x "$REPO/scripts/shephrd" ] && [ "$(readlink "$SH_HOME/.local/bin/shephrd" 2>/dev/null)" != "$REPO/scripts/shephrd" ]; then
  as_user ln -sfn "$REPO/scripts/shephrd" "$SH_HOME/.local/bin/shephrd"
  did "linked the shephrd CLI into ~/.local/bin"
fi
# The codex plugin wiring (MCP server, skills, AGENTS.md section) is what lets spawned Sessions report and ask:
# without it a codex Session on this box has no supervisor tools. Idempotent, backs up what it touches.
if [ -x "$SH_HOME/.local/bin/codex" ] && [ -f "$REPO/plugins/codex/install.sh" ]; then
  if [ -f "$SH_HOME/.codex/config.toml" ] && grep -q 'mcp_servers.shephrd' "$SH_HOME/.codex/config.toml" 2>/dev/null; then
    ok "Codex shephrd MCP wired"
  else
    as_user bash "$REPO/plugins/codex/install.sh" >/dev/null
    did "Codex shephrd MCP wired (skills, AGENTS.md, config.toml)"
  fi
fi

# ---- 10. firewall ------------------------------------------------------------------------------------------------------
step "Firewall (ufw)"
ufw_before="$(ufw status verbose 2>/dev/null || true)"
# Every change below is guarded, so a re-run doesn't even reload the rules.
ufw_has() { grep -qE -- "$1" <<<"$(ufw status)"; }
ufw_allow() { # ufw_allow <status regex> <ufw allow args...>
  local pattern="$1"
  shift
  ufw_has "$pattern" || ufw allow "$@" >/dev/null
}
ufw_drop() { ufw_has "$1" && ufw delete allow "$2" >/dev/null; return 0; }
grep -q '^Default: deny (incoming), allow (outgoing)' <<<"$ufw_before" || {
  ufw default deny incoming >/dev/null
  ufw default allow outgoing >/dev/null
}
if [ "$TS_UP" -eq 1 ]; then
  ufw_allow "^$LAN_PORT/tcp on tailscale0 " in on tailscale0 to any port "$LAN_PORT" proto tcp
  ufw_allow "^22/tcp on tailscale0 " in on tailscale0 to any port 22 proto tcp
  if [ -n "$SHEPHRD_KEEP_PUBLIC_SSH" ]; then
    ufw_allow "^22/tcp +ALLOW" 22/tcp
    warn "port 22 stays open on every interface (SHEPHRD_KEEP_PUBLIC_SSH=1)"
  else
    ufw_drop "^22/tcp +ALLOW" 22/tcp
    ufw_drop "^OpenSSH +ALLOW" OpenSSH
    ok "SSH only over Tailscale now: ssh $SH_USER@${TS_DNS:-$SHEPHRD_REMOTE_HOST} (your current session stays open)"
  fi
else
  ufw_allow "^22/tcp +ALLOW" 22/tcp
  warn "port 22 stays open to the internet until Tailscale is up; re-run after it is to close it"
  if [ -n "$SHEPHRD_REMOTE_HOST" ]; then
    lan_if="$(ip -o -4 addr show | awk -v ip="$SHEPHRD_REMOTE_HOST" '{split($4, a, "/"); if (a[1] == ip) print $2}' | head -1)"
    if [ -n "$lan_if" ]; then
      ufw_allow "^$LAN_PORT/tcp on $lan_if " in on "$lan_if" to any port "$LAN_PORT" proto tcp
      warn "test mode: :$LAN_PORT is open on $lan_if ($SHEPHRD_REMOTE_HOST), not on a tailnet"
    fi
  fi
fi
ufw_has '^Status: active' || ufw --force enable >/dev/null
if [ "$(ufw status verbose)" != "$ufw_before" ]; then
  did "ufw: deny incoming; allowed: $(ufw status | awk 'NR>4 && $0 != "" && $2 != "(v6)" {print $1 ($2 == "on" ? " on " $3 : "")}' | sort -u | paste -sd, - | sed 's/,/, /g')"
else
  ok "ufw rules unchanged"
fi

# ---- 11. your repos ----------------------------------------------------------------------------------------------------
if [ -n "$REPOS" ]; then
  step "Repos into $SH_HOME/code"
  for full in $REPOS; do
    name="${full##*/}"
    if [ -d "$SH_HOME/code/$name/.git" ]; then
      ok "$full"
    elif gh_authed; then
      as_user gh repo clone "$full" "$SH_HOME/code/$name" -- --quiet
      did "cloned $full"
    else
      skip "$full not cloned: gh isn't signed in"
    fi
  done
fi

# ---- 12. smoke check and pairing ---------------------------------------------------------------------------------------
step "Smoke check"
up=0
for _ in $(seq 1 60); do
  if curl -fsS -o /dev/null "http://127.0.0.1:$API_PORT/api/state" 2>/dev/null; then up=1; break; fi
  sleep 1
done
VERIFY_OK=0
if [ "$up" -eq 0 ]; then
  warn "the server didn't answer on 127.0.0.1:$API_PORT within 60 s: journalctl --user -u shephrd (as $SH_USER)"
elif as_user bash -c "cd '$REPO' && npm run --silent verify"; then
  VERIFY_OK=1
else
  warn "npm run verify failed (output above)"
fi

step "Pair your Mac"
# A pairing code is new server state, so a plain re-run doesn't open one: only the first full install and --pair do.
pair_cmd="shephrd pair --scope full"
if grep -q '"pair"' "$REPO/package.json"; then
  if [ "$up" -eq 1 ] && { [ "$PAIR" -eq 1 ] || [ ! -e "$STATE_DIR/paired-once" ]; }; then
    if as_user bash -c "cd '$REPO' && npm run --silent pair -- --scope full"; then
      [ -e "$STATE_DIR/paired-once" ] || as_user touch "$STATE_DIR/paired-once"
    else
      warn "pairing failed (output above); try again: $pair_cmd"
    fi
  else
    echo "  For a new pairing code and link for your Mac: $pair_cmd   (or re-run this with --pair)"
  fi
else
  echo "  This Shephrd version has no \`npm run pair\` yet. Once it does (after a re-run picks it up), run:"
  echo "    $pair_cmd"
fi

echo
if [ "${#SKIPPED[@]}" -gt 0 ]; then
  echo "Skipped (re-run to finish):"
  printf '  - %s\n' "${SKIPPED[@]}"
fi
if [ "$CHANGES" -eq 0 ]; then
  echo "✓ Nothing to change: this box is up to date."
else
  echo "✓ Done: $CHANGES change(s)."
fi
[ "$VERIFY_OK" -eq 1 ] || exit 1
