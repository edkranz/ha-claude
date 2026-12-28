// The add-on's real image and start-up, as Supervisor runs it: Home Assistant behind a
// pretend Supervisor, and a stand-in Mac reached over real SSH with the files setup.sh makes.
// Only Claude itself is scripted.     node test/e2e/package.js
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WebSocket } from '../../addon/node_modules/ws/wrapper.mjs';
import { until } from '../../addon/test/app-setup.js';

const root = new URL('../../', import.meta.url).pathname;
const source = process.env.HA_CONFIG;
if (!source) throw new Error('Set HA_CONFIG to a checkout of a Home Assistant configuration.');
const N = 'ha-claude-pkg';
const PORT = 18130;
const IP = { supervisor: '172.30.32.2', ha: '172.30.32.1', addon: '172.30.33.7', mac: '172.30.33.8', github: '172.30.33.9' };
const { claudeCodeVersion: version } = JSON.parse(readFileSync(`${root}addon/node_modules/@anthropic-ai/claude-agent-sdk/package.json`, 'utf8'));
const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ha-claude-pkg-')));
const at = (n) => path.join(dir, n);
const run = (cmd, args, options) => execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options }).toString().trim();
const docker = (...args) => run('docker', args);
const quiet = (...args) => {
  try {
    docker(...args);
  } catch {}
};
const started = Date.now();
const say = (text) => console.log(`[package] ${((Date.now() - started) / 1000).toFixed(0).padStart(3)}s  ${text}`);
const clean = () => {
  quiet('rm', '-f', ...['ha', 'supervisor', 'mac', 'addon'].map((n) => `${N}-${n}`));
  quiet('volume', 'rm', '-f', `${N}-live`, `${N}-github`, `${N}-data`);
  quiet('network', 'rm', N);
};

const SUPERVISOR = `
import http from 'node:http';
const user = process.env.OWNER;
const route = (url) => url.startsWith('/core/api/') ? ['${IP.ha}', 8123, url.slice(5)]
  : url === '/core/websocket' ? ['${IP.ha}', 8123, '/api/websocket']
  : url.startsWith('/panel') ? ['${IP.addon}', 8099, url.slice(6) || '/', { 'x-remote-user-id': url.includes('stranger') ? 'someone' : user }] : null;
const s = http.createServer((q, r) => {
  if (q.url === '/addons/self/info') return r.end(JSON.stringify({ result: 'ok', data: { slug: 'local_claude' } }));
  const to = route(q.url);
  if (!to) return r.writeHead(404).end('{}');
  q.pipe(http.request({ host: to[0], port: to[1], path: to[2], method: q.method, headers: { ...q.headers, ...to[3] } }, (a) => { r.writeHead(a.statusCode, a.headers); a.pipe(r); }).on('error', () => r.writeHead(502).end()));
});
s.on('upgrade', (q, socket) => {
  const to = route(q.url);
  http.request({ host: to[0], port: to[1], path: to[2], headers: { ...q.headers, ...to[3] } }).on('upgrade', (a, other, head) => {
    socket.write('HTTP/1.1 101 Switching Protocols\\r\\n' + Object.entries(a.headers).map(([k, v]) => k + ': ' + v).join('\\r\\n') + '\\r\\n\\r\\n');
    socket.write(head); socket.pipe(other).pipe(socket);
    for (const x of [socket, other]) x.on('error', () => {});
  }).on('response', (a) => socket.end('HTTP/1.1 ' + a.statusCode + ' No\\r\\n\\r\\n')).on('error', () => socket.destroy()).end();
});
s.listen(80);
`;

// Speaks Claude Code's own protocol: edits a file, then calls the deploy tool.
const CLAUDE = `#!/usr/bin/python3 -I
import json, sys
if "--version" in sys.argv:
    print("${version} (Claude Code)"); sys.exit()
def say(**m): print(json.dumps(m), flush=True)
def ask(message):
    say(type="control_request", request_id="r%s" % message["id"], request={"subtype": "mcp_message", "server_name": "home", "message": message})
S = "11111111-1111-4111-8111-111111111111"
for line in sys.stdin:
    m = json.loads(line)
    if m["type"] == "control_request":
        say(type="control_response", response={"subtype": "success", "request_id": m["request_id"], "response": {"commands": [], "models": [], "account": {}, "settings_applied": True}})
    elif m["type"] == "user":
        say(type="system", subtype="init", session_id=S, uuid=S, tools=[], mcp_servers=[], model="x")
        text = open("ui-lovelace.yaml").read()
        open("ui-lovelace.yaml", "w").write("# made in the test\\n" + text)
        ask({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "deploy", "arguments": {"summary": "Add a comment"}}})
    elif m["type"] == "control_response":
        words = json.dumps(m)
        say(type="assistant", session_id=S, uuid=S, parent_tool_use_id=None, message={"role": "assistant", "content": [{"type": "text", "text": "Tool said: " + words[:600]}]})
        say(type="result", subtype="success", is_error=False, result="ok", session_id=S, uuid=S, usage={}, modelUsage={}, total_cost_usd=0)
`;

let code = 0;
const events = [];
clean();
try {
  // Keys first, so the Mac can be set up for them.
  mkdirSync(at('keys'));
  for (const k of ['github', 'mac', 'host']) run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', k, '-f', at(`keys/${k}`)]);
  writeFileSync(at('claude'), CLAUDE);
  chmodSync(at('claude'), 0o755);
  mkdirSync(at('mac'));
  run('bash', [`${root}mac/setup.sh`, '--key', readFileSync(at('keys/mac.pub'), 'utf8').trim(), '--from', IP.addon, '--claude', at('claude')], { env: { ...process.env, HA_CLAUDE_PREFIX: at('mac') } });
  for (const f of ['host', 'host.pub']) run('cp', [at(`keys/${f}`), at('mac')]);
  writeFileSync(at('mac/Dockerfile'), `FROM python:3.9-bookworm
RUN apt-get update -qq && apt-get install -y -qq openssh-server >/dev/null && mkdir -p /run/sshd && useradd -m -d /home/claude -s /bin/bash claude && usermod -p '*' claude && install -d -m 700 -o claude /home/claude/ha-claude
COPY usr /usr
COPY etc /etc
COPY host /etc/ssh/ssh_host_ed25519_key
COPY host.pub /etc/ssh/ssh_host_ed25519_key.pub
RUN chmod 600 /etc/ssh/ssh_host_ed25519_key
CMD ["/usr/sbin/sshd", "-D", "-e"]
`);
  docker('build', '-q', '-t', `${N}-mac`, at('mac'));
  docker('build', '-q', '-t', N, `${root}addon`);

  docker('network', 'create', '--subnet', '172.30.32.0/23', '--gateway', '172.30.33.254', N);
  for (const v of ['live', 'github', 'data']) docker('volume', 'create', `${N}-${v}`);
  run('git', ['clone', '-q', '--bare', source, at('src.git')]);
  const head = run('git', ['rev-parse', 'HEAD'], { cwd: source });
  run('git', ['--git-dir', at('src.git'), 'update-ref', 'refs/heads/main', head]);
  const options = { mac_address: IP.mac, mac_host_key: readFileSync(at('keys/host.pub'), 'utf8').trim(), repository: '/github', phone: '', user: '', idle_minutes: 10 };
  writeFileSync(at('options.json'), JSON.stringify(options));
  docker('run', '--rm', '--entrypoint', 'sh', '-v', `${dir}:/src:ro`, ...['live', 'github', 'data'].flatMap((v) => ['-v', `${N}-${v}:/${v}`]), N, '-c',
    `git config --global --add safe.directory '*'; git clone -q --bare -b main /src/src.git /github && git clone -q -b main /github /live && mkdir -m 700 /data/keys && cp /src/keys/github* /src/keys/mac* /data/keys/ && chmod 600 /data/keys/* && cp /src/options.json /data/`);

  const net = (name) => ['run', '-d', '--name', `${N}-${name}`, '--network', N, '--ip', IP[name]];
  docker(...net('ha'), '-p', `127.0.0.1:${PORT + 1}:8123`, '-v', `${N}-live:/config`, 'ghcr.io/home-assistant/home-assistant:2026.12.3');
  docker(...net('mac'), `${N}-mac`);
  const web = `http://127.0.0.1:${PORT + 1}`;
  const user = { client_id: `${web}/`, name: 'Test', username: 'test', password: 'throwaway-only', language: 'en' };
  const { auth_code } = await until(async () => {
    const r = await fetch(`${web}/api/onboarding/users`, { method: 'POST', body: JSON.stringify(user) }).catch(() => null);
    return r?.ok && r.json();
  }, 'Home Assistant', 120_000);
  const { access_token: token } = await (await fetch(`${web}/auth/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code: auth_code, client_id: user.client_id }) })).json();
  const owner = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT + 1}/api/websocket`);
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.type === 'auth_required') ws.send(JSON.stringify({ type: 'auth', access_token: token }));
      if (m.type === 'auth_ok') ws.send(JSON.stringify({ id: 1, type: 'auth/current_user' }));
      if (m.type === 'result') (ws.close(), resolve(m.result.id));
    });
  });
  docker(...net('supervisor'), '--network-alias', 'supervisor', '-p', `127.0.0.1:${PORT}:80`, '-e', `OWNER=${owner}`, N, 'node', '--input-type=module', '-e', SUPERVISOR);
  const addon = () => docker(...net('addon'), '--init', '-e', `SUPERVISOR_TOKEN=${token}`, '-v', `${N}-live:/homeassistant`, '-v', `${N}-github:/github`, '-v', `${N}-data:/data`, N);
  addon();
  const panel = `http://127.0.0.1:${PORT}/panel`;
  await until(async () => (await fetch(`${panel}/`).catch(() => null))?.status === 200, 'the panel', 60_000);
  say('the add-on starts by itself, finds the owner and shows its page');

  assert.equal((await fetch(`${panel}/?stranger`)).status, 403);
  const direct = docker('run', '--rm', '--network', N, N, 'node', '-e', `fetch('http://${IP.addon}:8099/', {headers:{'x-remote-user-id':'${owner}'}}).then(r=>console.log(r.status))`);
  assert.equal(direct, '403');
  say('another user, and another add-on, are turned away');

  const watch = (chat) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/panel/events`);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'watch', chat, visible: true })));
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.type === 'event') events.push(m.event);
    });
    return ws;
  };
  const post = async (action, body) => (await fetch(`${panel}/api/${action}`, { method: 'POST', headers: { 'X-HA-Claude': '1' }, body: JSON.stringify(body) })).json();
  const { chat } = await post('new', {});
  const ws = watch(chat);
  const inMac = (...args) => docker('exec', `${N}-mac`, ...args);
  const live = (file) => docker('exec', `${N}-addon`, 'cat', `/homeassistant/${file}`);
  const find = (type) => events.findLast((e) => e.type === type);

  await post('send', { chat, text: 'hello' });
  await until(() => find('error'), 'the missing login to be noticed', 40_000);
  assert.match(find('error').text, /install\.sh --login/);
  say('without a login it says what to do');

  inMac('sh', '-c', 'umask 077; echo sk-ant-oat-test > /home/claude/ha-claude/token; chown claude /home/claude/ha-claude/token');
  await post('proceed', { chat });
  await until(() => find('done'), 'the whole turn', 25_000);
  assert.equal(find('deploy')?.state, 'live', JSON.stringify(events.slice(-4)));
  assert.match(live('ui-lovelace.yaml'), /^# made in the test/);
  const sha = docker('exec', `${N}-addon`, 'git', '-C', '/homeassistant', 'rev-parse', 'HEAD');
  assert.equal(docker('exec', `${N}-addon`, 'git', '--git-dir', '/github', 'rev-parse', 'main'), sha);
  assert.match(inMac('stat', '-c', '%U', `/home/claude/ha-claude/chats/${chat}/ui-lovelace.yaml`), /^claude$/);
  say('a change went over SSH, through the tools, live, and to GitHub');

  const { commit } = find('deploy');
  await post('undo', { chat, commit });
  await until(() => find('deploy').undoes === commit && find('deploy').state === 'live', 'the undo', 40_000);
  assert.doesNotMatch(live('ui-lovelace.yaml'), /made in the test/);
  say('undo works in the real image');

  ws.close();
  docker('stop', '-t', '10', `${N}-addon`);
  const count = events.length;
  docker('rm', `${N}-addon`);
  addon();
  await until(async () => (await fetch(`${panel}/`).catch(() => null))?.status === 200, 'the panel again', 60_000);
  events.length = 0;
  const again = watch(chat);
  await until(() => events.length >= count, 'the history');
  again.close();
  say('after a restart of the add-on the chat is still there');
  say('ALL PASSED');
} catch (error) {
  code = 1;
  console.error(error);
  console.error(events.map((e) => JSON.stringify(e).slice(0, 400)).join('\n'));
  for (const n of ['addon', 'mac', 'supervisor']) {
    try {
      console.error(`--- ${n}\n${execFileSync('sh', ['-c', `docker logs --tail 12 ${N}-${n} 2>&1`])}`);
    } catch {}
  }
}
if (!process.env.KEEP) {
  clean();
  rmSync(dir, { recursive: true, force: true });
}
process.exit(code);
