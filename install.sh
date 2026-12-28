#!/bin/bash
# Installs Claude in Home Assistant, from your own computer. Safe to run again: it also updates.
#
#   ./install.sh             install or update everything
#   ./install.sh --check     say what is set up; changes nothing
#   ./install.sh --login     save a new API key or login on the Mac that runs Claude
#
# The first run asks a few questions and keeps the answers in install.conf.
# It asks for the Mac's admin password up to three times. Home Assistant does not restart.
set -euo pipefail
cd "$(dirname "$0")"

CONF="${HA_CLAUDE_CONF:-install.conf}"
HA="" MAC="" REPO="" PHONE=""
SLUG=local_claude
KEY_TITLE="Claude in Home Assistant"

say() { printf '\n==> %s\n' "$*"; }
die() { printf '\nFAILED: %s\n' "$*" >&2; exit 1; }
ha() { ssh -o BatchMode=yes -o ConnectTimeout=8 "$HA" "$@"; }
mac() { ssh -o BatchMode=yes -o ConnectTimeout=8 "$MAC" "$@"; }
info() { ha "ha apps info $SLUG --raw-json 2>/dev/null" | jq -r "$1" 2>/dev/null || true; }
lock() { jq -r ".packages[\"node_modules/$1\"].$2" addon/package-lock.json; }

question() { # question <variable> <text> <pattern>
  local answer
  while :; do
    read -rp "$2: " answer || exit 1
    [[ "$answer" =~ $3 ]] && break
    echo "  That does not look right. Try again."
  done
  printf -v "$1" '%s' "$answer"
}

settings() {
  if [ ! -f "$CONF" ]; then
    [ -t 0 ] || die "there is no $CONF. Copy install.conf.example to it and fill it in"
    say "A few questions. The answers are kept in $CONF, on this computer only."
    question HA "SSH address of Home Assistant, such as root@192.168.1.10" '^[A-Za-z0-9._-]+@[0-9]+([.][0-9]+){3}$'
    question MAC "SSH address of the Mac that will run Claude, such as me@192.168.1.20" '^[A-Za-z0-9._-]+@[0-9]+([.][0-9]+){3}$'
    question REPO "GitHub repository with your configuration, such as you/ha-config" '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$'
    question PHONE "Notify action of your phone, such as notify.mobile_app_my_phone (empty: no notifications)" '^(notify[.][a-z0-9_]+)?$'
    printf 'HA=%s\nMAC=%s\nREPO=%s\nPHONE=%s\n' "$HA" "$MAC" "$REPO" "$PHONE" > "$CONF"
  fi
  local name value
  while IFS='=' read -r name value; do
    case "$name" in HA | MAC | REPO | PHONE) printf -v "$name" '%s' "$value" ;; "" | "#"*) ;; *) die "$CONF has an unknown setting: $name" ;; esac
  done < "$CONF"
  [ -n "$HA" ] && [ -n "$MAC" ] && [ -n "$REPO" ] || die "$CONF needs HA, MAC and REPO"
}

reach() {
  settings
  for tool in jq gh npm openssl; do command -v "$tool" >/dev/null || die "$tool is not installed on this computer"; done
  ha true || die "cannot reach Home Assistant over SSH ($HA). Are you at home, and is your key in its SSH add-on?"
  mac true || die "cannot reach the Mac over SSH ($MAC). Are you at home, and is Remote Login on?"
}

# Everything this relies on, before anything changes.
suitable() {
  say "Checking that this can work here"
  ha 'command -v ha jq curl tar git >/dev/null && test -d /local_apps' || die "Home Assistant needs Home Assistant OS from late 2026, and the Terminal & SSH add-on"
  [ "$(ha 'git -C /homeassistant symbolic-ref -q --short HEAD' || true)" = main ] || die "the configuration folder on Home Assistant must be a git checkout, on the branch main"
  [ "$(mac 'uname -sm')" = "Darwin arm64" ] || die "the Mac must have Apple silicon"
}

save_login() {
  say "Saving how Claude signs in, on the Mac"
  echo "Make an API key at https://platform.claude.com/settings/keys and copy it."
  echo "(Your own login from 'claude setup-token' works too. Read \"Signing in\" in README.md first.)"
  echo "The Mac asks for its admin password, then for the key."
  ssh -t "$MAC" 'sudo ./ha-claude-setup/setup.sh --save-login'
}

check() {
  local bad=0 state title
  say "Home Assistant"
  state="$(info .data.state)"
  case "$state" in
    started) echo "ok   add-on $(info .data.version) is running" ;;
    "" | null) echo "NO   add-on is not installed"; bad=1 ;;
    *) echo "NO   add-on is $state"; bad=1 ;;
  esac
  say "GitHub"
  # The field's name depends on the version of gh.
  title="$(gh repo deploy-key list -R "$REPO" --json title,readOnly --jq ".[] | select(.title == \"$KEY_TITLE\" and ([.readOnly, .read_only] | any(. == false))) | .title" 2>/dev/null || true)"
  if [ -n "$title" ]; then echo "ok   the add-on may push to $REPO"; else echo "NO   the add-on may not push to $REPO"; bad=1; fi
  say "Mac"
  if mac 'test -x ha-claude-setup/setup.sh'; then mac './ha-claude-setup/setup.sh --check' || bad=1; else echo "NO   not set up"; bad=1; fi
  return $bad
}

case "${1:-}" in
  "") ;;
  --check) reach; check; exit ;;
  --login) reach; save_login; exit ;;
  *) sed -n '2,10p' "$0"; exit 2 ;;
esac

reach
suitable
[ "$(gh repo view "$REPO" --json viewerPermission --jq .viewerPermission)" = ADMIN ] || die "gh is not signed in as an owner of $REPO. Try: gh auth switch"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

pkg=@anthropic-ai/claude-agent-sdk-darwin-arm64
version="$(lock $pkg version)" want="$(lock $pkg integrity)"
have="$(mac 'cat ha-claude-setup/claude.version 2>/dev/null' || true)"
if [ "$have" != "$version" ]; then
  say "Downloading Claude Code for the Mac"
  (cd "$work" && npm pack --silent "$pkg@$version" >/dev/null)
  tgz="$(ls "$work"/*.tgz)"
  [ "sha512-$(openssl dgst -sha512 -binary "$tgz" | base64 | tr -d '\n')" = "$want" ] || die "the download does not match the lock file"
fi

say "Copying the add-on to Home Assistant"
ha 'rm -rf /local_apps/claude.new && mkdir -p /local_apps/claude.new'
COPYFILE_DISABLE=1 tar -C addon --exclude node_modules --exclude test -czf - . | ha 'tar -xzf - -C /local_apps/claude.new && rm -rf /local_apps/claude && mv /local_apps/claude.new /local_apps/claude'
for try in 1 2 3; do
  ha 'ha store reload >/dev/null' && break
  [ "$try" -lt 3 ] || die "Home Assistant did not reload its list of add-ons. Run this again in a minute."
  sleep 5
done
if [ -z "$(info '.data.version // empty')" ]; then
  say "Building the add-on (a few minutes the first time)"
  ha "ha apps install $SLUG"
elif [ "$(info .data.version)" != "$(info .data.version_latest)" ]; then
  say "Updating the add-on"
  ha "ha apps update $SLUG"
else
  say "Rebuilding the add-on"
  ha "ha apps rebuild $SLUG"
fi

say "Telling the add-on where everything is"
host_key="$(mac 'cat /etc/ssh/ssh_host_ed25519_key.pub' | awk '{print $1, $2}')"
# Keeps any option you changed yourself, except the two that describe the Mac.
info .data.options | jq --arg mac "${MAC#*@}" --arg key "$host_key" --arg repo "git@github.com:$REPO.git" --arg phone "$PHONE" \
  '{options: (. + {mac_address: $mac, mac_host_key: $key} | .repository = (if (.repository // "") == "" then $repo else .repository end) | .phone = (if (.phone // "") == "" then $phone else .phone end))}' > "$work/options.json"
ha "curl -fsS -X POST -H \"Authorization: Bearer \$SUPERVISOR_TOKEN\" -H 'Content-Type: application/json' -d @- http://supervisor/addons/$SLUG/options >/dev/null" < "$work/options.json"
# Shown in the sidebar, started again if it stops.
echo '{"ingress_panel": true, "watchdog": true, "boot": "auto"}' | ha "curl -fsS -X POST -H \"Authorization: Bearer \$SUPERVISOR_TOKEN\" -H 'Content-Type: application/json' -d @- http://supervisor/addons/$SLUG/options >/dev/null"
# The log may still hold the keys of an add-on that was removed, so only read what comes after this.
since="$(ha 'date -u "+%Y-%m-%d %H:%M:%S"')"
ha "ha apps restart $SLUG >/dev/null" || die "the add-on did not start. See its Log tab in Home Assistant."

key() {
  { ha "ha apps logs $SLUG" || true; } | awk -v since="$since" '{ i = match($0, /[0-9]+-[0-9]+-[0-9]+ [0-9]+:[0-9]+:[0-9]+ /); if (i && substr($0, i, 19) >= since) print }' \
    | sed -n "s/.*$1 key: *\(ssh-ed25519 [^ ]*\).*/\1/p" | tail -1
}
for _ in $(seq 20); do github_key="$(key GitHub)"; mac_key="$(key Mac)"; [ -n "$github_key" ] && [ -n "$mac_key" ] && break; sleep 2; done
[ -n "$github_key" ] && [ -n "$mac_key" ] || die "the add-on did not start. See its Log tab in Home Assistant."

if [[ "$(gh repo deploy-key list -R "$REPO" --json key --jq '.[].key')" == *"${github_key#* }"* ]]; then
  say "GitHub already lets the add-on push"
else
  say "Letting the add-on push to $REPO"
  echo "$github_key" > "$work/github.pub"
  gh repo deploy-key add "$work/github.pub" -R "$REPO" --title "$KEY_TITLE" --allow-write
  others="$(gh repo deploy-key list -R "$REPO" --json title --jq "[.[] | select(.title == \"$KEY_TITLE\")] | length")"
  [ "$others" = 1 ] || echo "There are $others keys called \"$KEY_TITLE\" on GitHub. Delete the older ones: they belong to an add-on you removed."
fi

say "Copying the setup to the Mac"
mac 'mkdir -p ha-claude-setup'
scp -q mac/setup.sh mac/launcher.py mac/managed-settings.json "$MAC:ha-claude-setup/"
if [ "$have" != "$version" ]; then
  scp "$tgz" "$MAC:ha-claude-setup/claude.tgz"
  mac "cd ha-claude-setup && tar -xzf claude.tgz --strip-components 1 package/claude && rm claude.tgz && echo $version > claude.version"
fi
say "Setting up the Mac. Type its admin password when it asks."
from="${HA#*@}"
ssh -t "$MAC" "sudo ./ha-claude-setup/setup.sh --key '$mac_key' --from '$from' --claude ./ha-claude-setup/claude"

ssh -t "$MAC" 'sudo test -f /Users/claude/ha-claude/token' || save_login

say "Checking"
check && say "Ready. Open Claude in the Home Assistant sidebar." || die "see the lines marked NO above"
