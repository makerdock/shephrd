# Shared by linuxsim.sh and paron.sh (sourced, never run): finding and starting the one Instabox box each of them uses.
# The caller defines `say` and `die`.

# The box's state (running, suspended, stopped, …), or nothing when there is no such box. $1: box.
box_state() {
  instabox get "$1" --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{try{const j=JSON.parse(s);if(j.state)console.log(j.state)}catch{}})' 2>/dev/null
}

# Whether this account has a snapshot of that name. $1: snapshot.
has_snapshot() { instabox snapshot ls --json 2>/dev/null | grep -q "\"name\": *\"$1\""; }

# Make the box runnable: resume a paused one, start a stopped one, create one from the snapshot when there is none.
# $1: box, $2: snapshot. No credentials are attached: these boxes run third-party code.
ensure_box() {
  local st; st=$(box_state "$1")
  case "$st" in
    running) ;;
    suspended | paused) say "resuming $1"; instabox resume "$1" >/dev/null || die "could not resume $1" 75 ;;
    stopped) say "starting $1"; instabox start "$1" >/dev/null || die "could not start $1" 75 ;;
    '')
      say "creating $1 from snapshot $2 (no credentials attached)"
      instabox create --name "$1" --snapshot "$2" --no-vault --secrets none --auto-suspend 15m --meta "purpose=$1" >/dev/null || die "could not create $1 from $2" 75
      ;;
    *) die "$1 is $st; wait for it and run this again" 75 ;;
  esac
}
