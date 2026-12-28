// Settings, paths and keys.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const require_ = (file) => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));
/** The Claude Code version this SDK was made for. The Mac must have exactly this one. */
export const CLAUDE_VERSION = require_('../node_modules/@anthropic-ai/claude-agent-sdk/package.json').claudeCodeVersion;

const GITHUB_HOST = 'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n';

export function loadConfig(env = process.env) {
  const data = env.DATA_DIR ?? '/data';
  const optionsFile = path.join(data, 'options.json');
  const options = existsSync(optionsFile) ? JSON.parse(readFileSync(optionsFile, 'utf8')) : {};
  return {
    data,
    live: env.LIVE_DIR ?? '/homeassistant',
    port: Number(env.PORT ?? 8099),
    /** Home Assistant's own proxy. Nothing else may connect. */
    proxy: env.PROXY_ADDRESS ?? '172.30.32.2',
    api: env.HA_API ?? 'http://supervisor/core/api',
    socket: env.HA_SOCKET ?? 'ws://supervisor/core/websocket',
    supervisor: env.SUPERVISOR_URL ?? 'http://supervisor',
    token: env.SUPERVISOR_TOKEN ?? '',
    user: options.user || null,
    phone: options.phone || null,
    mac: options.mac_address || null,
    /** The Mac's own SSH key, put here by install.sh, so nothing else can pose as it. */
    macKey: options.mac_host_key || null,
    repo: options.repository || null,
    idleMinutes: options.idle_minutes ?? 10,
  };
}

/** Makes the two SSH keys on first start, and says where they are. */
export function ensureKeys(data) {
  const dir = path.join(data, 'keys');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const keys = { github: path.join(dir, 'github'), mac: path.join(dir, 'mac'), knownHosts: path.join(dir, 'known_hosts'), githubHosts: path.join(dir, 'github_hosts') };
  for (const name of ['github', 'mac']) {
    if (!existsSync(keys[name])) execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', `ha-claude-${name}`, '-f', keys[name]]);
  }
  writeFileSync(keys.githubHosts, GITHUB_HOST);
  const publicKey = (name) => readFileSync(`${keys[name]}.pub`, 'utf8').trim();
  return { ...keys, publicKeys: { github: publicKey('github'), mac: publicKey('mac') } };
}

/** Makes the Mac's identity the only one accepted. Without a key, the first contact decides. */
export function pinMac({ mac, macKey }, keys) {
  if (!macKey) return;
  const match = /^(ssh-ed25519) ([A-Za-z0-9+/=]+)/.exec(macKey.trim());
  if (!match) throw new Error('mac_host_key is not an ed25519 public key');
  writeFileSync(keys.knownHosts, `${mac} ${match[1]} ${match[2]}\n`);
}

export const githubSsh = (keys) => `ssh -i ${keys.github} -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=${keys.githubHosts} -o ConnectTimeout=15`;
