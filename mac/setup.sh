#!/bin/bash
# Sets up the host Mac so the Home Assistant add-on can run Claude on it.
# install.sh copies this over and runs it with sudo. Safe to run again.
#
#   setup.sh --key "ssh-ed25519 ..." --from 192.0.2.10 --claude ./claude
#   setup.sh --save-login          ask for the API key or login, or read it from standard input
#   setup.sh --check               say what is set up; changes nothing
#   setup.sh --uninstall           remove everything this script added
#   add --dry-run to print the changes without making them
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
ROOT="${HA_CLAUDE_PREFIX:-}"           # tests only: put every file under here
ACCOUNT=claude
HOME_DIR="/Users/$ACCOUNT"
LIB=/usr/local/lib/ha-claude
ETC=/usr/local/etc/ha-claude
SSHD=/etc/ssh/sshd_config.d/900-ha-claude.conf
MANAGED="/Library/Application Support/ClaudeCode/managed-settings.json"
SSH_GROUP=com.apple.access_ssh
LOGIN_LENGTH=100                       # a whole one has 108 characters

key="" from="" claude="" mode=install dry=no
while [ $# -gt 0 ]; do
  case "$1" in
    --key) key="$2"; shift 2 ;;
    --from) from="$2"; shift 2 ;;
    --claude) claude="$2"; shift 2 ;;
    --save-login) mode=login; shift ;;
    --check) mode=check; shift ;;
    --uninstall) mode=uninstall; shift ;;
    --dry-run) dry=yes; shift ;;
    *) sed -n '2,10p' "$0"; exit 2 ;;
  esac
done

say() { printf '==> %s\n' "$*"; }
die() { printf 'FAILED: %s\n' "$*" >&2; exit 1; }
run() {
  if [ "$dry" = yes ]; then printf '    would run:'; printf ' %q' "$@"; printf '\n'; else "$@"; fi
}
# put <path> <mode>: write standard input to a root-owned file
put() {
  if [ "$dry" = yes ]; then printf '    would write: %s (%s)\n' "$1" "$2"; cat >/dev/null; return; fi
  mkdir -p "$ROOT$(dirname "$1")"
  local tmp; tmp="$(mktemp "$ROOT$1.XXXXXX")"
  cat > "$tmp"; chmod "$2" "$tmp"
  [ -n "$ROOT" ] || chown root:wheel "$tmp"
  mv -f "$tmp" "$ROOT$1"
}
exists() { dscl . -read "/Users/$ACCOUNT" UniqueID >/dev/null 2>&1; }
need_root() { [ "$dry" = yes ] || [ -n "$ROOT" ] || [ "$(id -u)" = 0 ] || die "run this with sudo"; }

sshd_block() {
  cat <<CONF
# Added by ha-claude. The Home Assistant add-on may only run the launcher.
Match User $ACCOUNT
    AuthenticationMethods publickey
    PasswordAuthentication no
    KbdInteractiveAuthentication no
    AuthorizedKeysFile $ETC/authorized_keys
    DisableForwarding yes
    PermitTTY no
    PermitUserRC no
    ClientAliveInterval 15
    ClientAliveCountMax 2
    ForceCommand /usr/bin/python3 -I $LIB/launcher.py
Match all
CONF
}

free_id() {  # free_id <Users|Groups> <attribute>
  local used id=550
  used="$(dscl . -list "/$1" "$2" | awk '{print $2}')"
  while grep -qx "$id" <<<"$used"; do id=$((id + 1)); done
  echo "$id"
}

make_account() {
  if exists; then say "The $ACCOUNT account is already there"; return; fi
  say "Creating the $ACCOUNT account (hidden, not an admin, no password)"
  local gid uid
  if ! dscl . -read "/Groups/$ACCOUNT" PrimaryGroupID >/dev/null 2>&1; then
    gid="$(free_id Groups PrimaryGroupID)"
    run dscl . -create "/Groups/$ACCOUNT"
    run dscl . -create "/Groups/$ACCOUNT" PrimaryGroupID "$gid"
  else
    gid="$(dscl . -read "/Groups/$ACCOUNT" PrimaryGroupID | awk '{print $2}')"
  fi
  uid="$(free_id Users UniqueID)"
  run dscl . -create "/Users/$ACCOUNT"
  run dscl . -create "/Users/$ACCOUNT" UniqueID "$uid"
  run dscl . -create "/Users/$ACCOUNT" PrimaryGroupID "$gid"
  run dscl . -create "/Users/$ACCOUNT" RealName "Claude for Home Assistant"
  run dscl . -create "/Users/$ACCOUNT" NFSHomeDirectory "$HOME_DIR"
  run dscl . -create "/Users/$ACCOUNT" UserShell /bin/zsh
  run dscl . -create "/Users/$ACCOUNT" Password '*'
  run dscl . -create "/Users/$ACCOUNT" IsHidden 1
}

install_all() {
  [ -n "$key" ] && [ -n "$from" ] && [ -n "$claude" ] || die "--key, --from and --claude are all needed"
  [[ "$key" =~ ^ssh-ed25519\ [A-Za-z0-9+/=]+(\ [A-Za-z0-9@._-]+)?$ ]] || die "that does not look like an ed25519 public key"
  [[ "$from" =~ ^[0-9]+(\.[0-9]+){3}$ ]] || die "--from must be an IP address"
  [ -f "$claude" ] || die "$claude is not there"
  if [ -f "$ROOT$MANAGED" ] && ! cmp -s "$ROOT$MANAGED" "$here/managed-settings.json" \
     && ! [ -f "$ROOT$LIB/managed-settings.ours" ]; then
    die "Claude Code already has managed settings on this Mac, not made by ha-claude: $MANAGED"
  fi

  [ -n "$ROOT" ] || make_account
  if [ -z "$ROOT" ]; then
    run mkdir -p "$HOME_DIR/ha-claude"
    run chown -R "$ACCOUNT:$ACCOUNT" "$HOME_DIR"
    run chmod 700 "$HOME_DIR" "$HOME_DIR/ha-claude"
    if dscl . -read "/Groups/$SSH_GROUP" >/dev/null 2>&1; then
      run dseditgroup -o edit -a "$ACCOUNT" -t user "$SSH_GROUP"
    fi
  fi

  say "Installing the launcher and Claude Code"
  put "$LIB/launcher.py" 644 < "$here/launcher.py"
  put "$LIB/claude" 755 < "$claude"

  say "Switching on the sandbox for Claude Code on this Mac"
  put "$MANAGED" 644 < "$here/managed-settings.json"
  put "$LIB/managed-settings.ours" 644 </dev/null

  say "Letting the add-on in over SSH, from $from only"
  put "$ETC/authorized_keys" 644 <<<"from=\"$from\",restrict $key"
  sshd_block | put "$SSHD" 644
  if [ "$dry" = no ] && [ -z "$ROOT" ]; then
    if ! /usr/sbin/sshd -t; then rm -f "$SSHD"; die "the SSH settings were not accepted, so they were removed"; fi
  fi
  say "Done"
}

save_login() {
  exists || die "run the setup first"
  local token="" part screen=""
  if [ -t 0 ]; then
    # Hidden for the whole paste, not only while a line is being read.
    screen="$(stty -g)"
    trap 'stty '"$screen" EXIT
    stty -echo
    printf 'Paste the API key or login here (it will not show), then press Return: ' >&2
  fi
  # A terminal prints a login over two lines, so a copy of it can hold a line break.
  while [ "${#token}" -lt "$LOGIN_LENGTH" ] && { IFS= read -r part || [ -n "$part" ]; }; do
    part="$(tr -d '[:space:]' <<<"$part")"
    [ -n "$part" ] || break
    token="$token$part"
  done
  if [ -n "$screen" ]; then stty "$screen"; trap - EXIT; printf '\n' >&2; fi
  [[ "$token" =~ ^sk-ant-(api|oat)[A-Za-z0-9_-]+$ ]] || die "that is not an Anthropic API key, or a login from 'claude setup-token'"
  [ "${#token}" -ge "$LOGIN_LENGTH" ] || die "that is cut short. If it was printed over two lines, copy both"
  local file="$HOME_DIR/ha-claude/token"
  (umask 077; printf '%s\n' "$token" > "$file.new")
  chown "$ACCOUNT:$ACCOUNT" "$file.new"; chmod 600 "$file.new"; mv -f "$file.new" "$file"
  say "Saved, readable only by the $ACCOUNT account"
}

check() {
  local ok=0
  line() { printf '%-4s %s\n' "$1" "$2"; [ "$1" = ok ] || ok=1; }
  exists && line ok "account" || line NO "account"
  [ -f "$ROOT$LIB/launcher.py" ] && line ok "launcher" || line NO "launcher"
  if [ -x "$ROOT$LIB/claude" ]; then line ok "Claude Code $("$ROOT$LIB/claude" --version 2>/dev/null)"; else line NO "Claude Code"; fi
  cmp -s "$ROOT$MANAGED" "$here/managed-settings.json" && line ok "sandbox settings" || line NO "sandbox settings"
  [ -f "$ROOT$SSHD" ] && line ok "SSH rule" || line NO "SSH rule"
  [ -n "$ROOT" ] || /usr/bin/nc -z 127.0.0.1 22 2>/dev/null && line ok "Remote Login" || line NO "Remote Login is off"
  for owner in /Users/*/; do
    owner="${owner%/}"
    [ "$owner" = /Users/Shared ] || [ "$owner" = "$HOME_DIR" ] && continue
    # Open to its group is fine, unless the claude account is in that group.
    case "$(stat -f %Sp "$owner")" in
      d???------*) line ok "$owner is closed to Claude" ;;
      d??????---*)
        if [[ " $(id -Gn "$ACCOUNT" 2>/dev/null) " == *" $(stat -f %Sg "$owner") "* ]]; then line NO "$owner can be opened by Claude"
        else line ok "$owner is closed to Claude"; fi ;;
      *) line NO "$owner can be opened by Claude" ;;
    esac
  done
  return $ok
}

uninstall() {
  say "Removing the SSH rule, launcher and Claude Code"
  run rm -f "$ROOT$SSHD"
  [ -f "$ROOT$LIB/managed-settings.ours" ] && run rm -f "$ROOT$MANAGED"
  run rm -rf "$ROOT$LIB" "$ROOT$ETC"
  [ -z "$ROOT" ] && exists || return 0
  printf 'Also delete the %s account and %s, with all its chats? This cannot be undone. [y/N] ' "$ACCOUNT" "$HOME_DIR"
  local answer; read -r answer || true
  [ "$answer" = y ] || { say "Kept the account"; return 0; }
  run dseditgroup -o edit -d "$ACCOUNT" -t user "$SSH_GROUP" || true
  run dscl . -delete "/Users/$ACCOUNT"
  run dscl . -delete "/Groups/$ACCOUNT" || true
  run rm -rf "$HOME_DIR"
}

[ "$mode" = check ] || need_root
case "$mode" in
  install) install_all ;;
  login) save_login ;;
  check) check ;;
  uninstall) uninstall ;;
esac
