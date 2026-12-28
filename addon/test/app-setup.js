import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { buildApp } from '../src/app.js';
import { Mac } from '../src/remote.js';
import { Store } from '../src/store.js';
import { buildTools } from '../src/tools.js';
import { FakeHA } from './fake-ha.js';
import { world } from './helpers.js';

const LAUNCHER = new URL('../../mac/launcher.py', import.meta.url).pathname;
export const until = async (check, what = 'it', limit = 25_000) => {
  const end = Date.now() + limit;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Gave up waiting for ${what}`);
};

class HomeHA extends FakeHA {
  handlers = {};
  sent = [];
  states = [
    { entity_id: 'light.lamp', state: 'on', attributes: { friendly_name: 'Lamp', access_token: 'hush' } },
    { entity_id: 'sensor.wifi', state: 'hunter2-secret', attributes: { friendly_name: 'Wi-Fi password' } },
  ];
  async ws(type) {
    if (type === 'get_states') return this.states;
    if (type === 'get_services') return { light: { turn_on: {}, turn_off: {} }, weather: { get: { response: { optional: true } } }, homeassistant: { restart: {} }, notify: { phone: {} } };
    return [];
  }
  async callService(domain, service, data, target) {
    if (domain === 'notify') return this.sent.push(data);
    return super.callService(domain, service, data, target);
  }
  on(event, handler) {
    this.handlers[event] = handler;
  }
  async coreLog() {
    return 'line one\nbad password hunter2-secret here\n';
  }
}

/** The whole gatekeeper with the real launcher, a pretend Home Assistant, and a scripted Claude. */
export async function home(t, { script = async () => {}, store = new Store(), from = null, version = '2.1.358', on = {} } = {}) {
  const w = from ?? (await world(t));
  const root = w.at('mac-home');
  if (!from) {
    mkdirSync(root);
    mkdirSync(w.at('data'));
    writeFileSync(w.at('claude'), '#!/bin/sh\necho 2.1.358\n');
    chmodSync(w.at('claude'), 0o755);
    writeFileSync(`${root}/token`, 'x');
    writeFileSync(`${w.at('live')}/secrets.yaml`, '# wifi\nwifi_password: "hunter2-secret"\nport: 80\n');
  }
  const ha = from?.ha ?? new HomeHA(w.at('live'), Date.now() / 1000);
  const link = { down: false };
  const mac = new Mac({
    start: (command) =>
      link.down
        ? spawn('sh', ['-c', 'echo "ssh: connect to host x port 22: No route to host" >&2; exit 255'])
        : spawn('/usr/bin/python3', ['-I', LAUNCHER], { env: { PATH: process.env.PATH, HOME: w.dir, HA_CLAUDE_ROOT: root, HA_CLAUDE_BIN: w.at('claude'), SSH_ORIGINAL_COMMAND: command } }),
  });
  const sessions = [];
  const newSession = (options) => {
    const session = {
      options,
      ended: false,
      turns: [],
      async turn(content) {
        const text = content.map((c) => c.text ?? `<${c.type}>`).join('');
        this.turns.push(text);
        options.on.session('session-1');
        let stop;
        const stopped = new Promise((resolve) => (stop = () => resolve({ ok: false, error: 'stopped' })));
        this.stopTurn = stop;
        const result = await Promise.race([stopped, script({ text, on: options.on, folder: options.folder, ...session })]);
        return result ?? { ok: true };
      },
      async interrupt() {
        this.stopTurn?.();
      },
      close() {
        this.ended = true;
        this.stopTurn?.();
      },
    };
    sessions.push(session);
    return session;
  };
  const logs = [];
  const config = { data: w.at('data'), live: w.at('live'), proxy: '127.0.0.1', phone: 'notify.phone', idleMinutes: 10 };
  const app = buildApp({ config, store, ha, repo: w.repo, mac, panel: '/local_claude', owner: () => 'owner-id', log: (l) => logs.push(l), restart: { poll: 0.02, limit: 0.4, retry: 0.02, patience: 1, visit: ha.visit }, newSession, version, ...on });
  const tools = (chat) => Object.fromEntries(buildTools(app.toolContext(chat)).map((tool) => [tool.name, async (input = {}) => {
    const { content, isError } = await tool.handler(input, {});
    return (isError ? 'ERROR ' : '') + content[0].text;
  }]));
  await app.restarter.noteGoodStart();
  const events = (chat, type) => store.events(chat).filter((e) => !type || e.type === type);
  const idle = (chat) => until(() => !['working', 'queued'].includes(store.chat(chat)?.status) && !app.chats.turn, `chat ${chat} to finish (${logs.slice(-1)})`);
  return { ...w, ha, store, link, app, sessions, tools, events, idle, logs, root };
}
