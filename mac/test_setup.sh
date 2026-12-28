#!/bin/bash
# Tests for setup.sh. Makes no change to this Mac: files go under a temp folder.
set -uo pipefail
cd "$(dirname "$0")"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
fails=0
ok() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
printf '#!/bin/sh\necho 2.1.358\n' > "$tmp/claude"; chmod +x "$tmp/claude"
ssh-keygen -q -t ed25519 -N "" -C addon -f "$tmp/key"
ssh-keygen -q -t ed25519 -N "" -f "$tmp/host"
key="$(cat "$tmp/key.pub")"
export HA_CLAUDE_PREFIX="$tmp/root"
setup() { ./setup.sh "$@" > "$tmp/out" 2>&1; }

ok "dry run succeeds" 'HA_CLAUDE_PREFIX= setup --dry-run --key "$key" --from 192.0.2.10 --claude "$tmp/claude"'
ok "dry run shows the account and files" 'grep -q "/Users/claude" "$tmp/out" && grep -q "900-ha-claude.conf" "$tmp/out"'
ok "dry run writes nothing" '[ ! -e "$tmp/root" ] && ! ls /etc/ssh/sshd_config.d/900-ha-claude.conf 2>/dev/null'
ok "refuses a bad key" '! setup --key "ssh-ed25519 AAAA\" evil" --from 192.0.2.10 --claude "$tmp/claude"'
ok "refuses a bad address" '! setup --key "$key" --from "*" --claude "$tmp/claude"'
ok "installs" 'setup --key "$key" --from 192.0.2.10 --claude "$tmp/claude"'
ok "installs again" 'setup --key "$key" --from 192.0.2.10 --claude "$tmp/claude"'

managed="$tmp/root/Library/Application Support/ClaudeCode/managed-settings.json"
want='d=json.load(open(sys.argv[1])); s=d["sandbox"]; n=s["network"]
assert s["enabled"] and s["failIfUnavailable"] and s["allowUnsandboxedCommands"] is False
assert n["allowManagedDomainsOnly"] and "*" not in n["allowedDomains"]
assert d["allowManagedHooksOnly"] and d["allowManagedMcpServersOnly"] and d["allowedMcpServers"] == []'
ok "sandbox settings" 'python3 -c "import json,sys; $want" "$managed"'
ok "key is limited to one address" 'grep -q "^from=\"192.0.2.10\",restrict ssh-ed25519 " "$tmp/root/usr/local/etc/ha-claude/authorized_keys"'

# Ask the real sshd what these settings mean, without starting it.
{ echo "HostKey $tmp/host"; echo "UsePAM yes"; echo "Include $tmp/root/etc/ssh/sshd_config.d/*"; echo "PasswordAuthentication yes"; } > "$tmp/sshd_config"
means() { /usr/sbin/sshd -T -f "$tmp/sshd_config" -C "user=$1,host=x,addr=192.0.2.10" > "$tmp/means.$1" 2>&1; }
ok "sshd accepts the settings" 'means claude && means someone'
ok "claude can only run the launcher" 'grep -qi "^forcecommand /usr/bin/python3 -I /usr/local/lib/ha-claude/launcher.py" "$tmp/means.claude"'
ok "claude cannot use a password" 'grep -qi "^passwordauthentication no" "$tmp/means.claude" && grep -qi "^kbdinteractiveauthentication no" "$tmp/means.claude"'
ok "claude gets no forwarding or terminal" 'grep -qi "^disableforwarding yes" "$tmp/means.claude" && grep -qi "^permittty no" "$tmp/means.claude"'
ok "claude uses the locked key file" 'grep -qi "^authorizedkeysfile /usr/local/etc/ha-claude/authorized_keys" "$tmp/means.claude"'
ok "other accounts are untouched" 'grep -qi "^forcecommand none" "$tmp/means.someone" && grep -qi "^passwordauthentication yes" "$tmp/means.someone" && grep -qi "^disableforwarding no" "$tmp/means.someone"'

ok "uninstalls" 'setup --uninstall </dev/null'
ok "nothing left behind" '[ -z "$(find "$tmp/root" -type f)" ]'
mkdir -p "$(dirname "$managed")"; echo '{"other": true}' > "$managed"
ok "will not replace someone else's settings" '! setup --key "$key" --from 192.0.2.10 --claude "$tmp/claude" && grep -q other "$managed"'
ok "uninstall keeps someone else's settings" 'setup --uninstall </dev/null && grep -q other "$managed"'
echo; [ $fails = 0 ] && echo "All passed" || { echo "$fails failed"; exit 1; }
