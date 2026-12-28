// A real, throwaway Home Assistant running a copy of the real config.
//   node test/e2e/home.js reload     changes that need no restart
//   node test/e2e/home.js restart    restarts, and going back by itself
// Needs Docker. HA_CONFIG points at a checkout of your configuration.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { buildApp } from '../../addon/src/app.js';
import { Repo } from '../../addon/src/git.js';
import { HomeAssistant } from '../../addon/src/ha.js';
import { Mac } from '../../addon/src/remote.js';
import { Store } from '../../addon/src/store.js';
import { buildTools } from '../../addon/src/tools.js';
import { until } from '../../addon/test/app-setup.js';

const group = process.argv[2];
const IMAGE = 'ghcr.io/home-assistant/home-assistant:2026.12.3';
const name = `ha-claude-e2e-${group}`;
const port = { reload: 18123, restart: 18124 }[group];
const source = process.env.HA_CONFIG;
if (!source) throw new Error('Set HA_CONFIG to a checkout of a Home Assistant configuration.');
const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ha-claude-e2e-')));
const at = (n) => path.join(dir, n);
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (where, ...args) => execFileSync('git', args, { cwd: at(where), env, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const docker = (...args) => execFileSync('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const started = Date.now();
const say = (text) => console.log(`[${group}] ${((Date.now() - started) / 1000).toFixed(0).padStart(4)}s  ${text}`);

let code = 0;
let ha;
try {
  execFileSync('git', ['clone', '-q', '--bare', source, at('github')], { env });
  execFileSync('git', ['--git-dir', at('github'), 'update-ref', 'refs/heads/main', execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source }).toString().trim()]);
  execFileSync('git', ['--git-dir', at('github'), 'symbolic-ref', 'HEAD', 'refs/heads/main']);
  for (const copy of ['live', 'mac']) execFileSync('git', ['clone', '-q', '-b', 'main', at('github'), at(copy)], { env });
  try {
    docker('rm', '-f', name);
  } catch {}
  docker('run', '-d', '--name', name, '-p', `127.0.0.1:${port}:8123`, '-v', `${at('live')}:/config`, IMAGE);
  const web = `http://127.0.0.1:${port}`;
  const post = async (where, body, type = 'application/json') => {
    const response = await fetch(`${web}${where}`, { method: 'POST', headers: { 'Content-Type': type }, body: type.includes('json') ? JSON.stringify(body) : new URLSearchParams(body).toString() });
    if (!response.ok) throw new Error(`${where}: ${response.status}`);
    return response.json();
  };
  const user = { client_id: `${web}/`, name: 'Test', username: 'test', password: 'throwaway-only', language: 'en' };
  const { auth_code } = await until(() => post('/api/onboarding/users', user).catch(() => null), 'Home Assistant', 120_000);
  const { access_token: token } = await post('/auth/token', { grant_type: 'authorization_code', code: auth_code, client_id: user.client_id }, 'application/x-www-form-urlencoded');
  ha = new HomeAssistant({ api: `${web}/api`, socket: `ws://127.0.0.1:${port}/api/websocket`, supervisor: 'http://127.0.0.1:1', token, log: say });
  ha.restart = async () => void spawn('docker', ['restart', '-t', '30', name], { stdio: 'ignore' });
  // Docker on a Mac shows file changes to the container a moment late.
  const check = ha.checkConfig.bind(ha);
  ha.checkConfig = async () => {
    await new Promise((r) => setTimeout(r, 2000));
    return check();
  };
  ha.coreLog = async () => docker('logs', '--tail', '200', name);
  await until(async () => (await ha.config().catch(() => null))?.state === 'RUNNING', 'Home Assistant to finish starting', 120_000);
  say('Home Assistant is running with the real config');

  const store = new Store();
  const logs = [];
  const repo = new Repo({ bare: at('gate.git'), live: at('live'), remote: at('github') });
  await repo.init();
  writeFileSync(at('claude'), '#!/bin/sh\necho 1.0.0\n');
  chmodSync(at('claude'), 0o755);
  mkdirSync(at('mac-home'));
  writeFileSync(at('mac-home/token'), 'x');
  const mac = new Mac({ start: (command) => spawn('/usr/bin/python3', ['-I', new URL('../../mac/launcher.py', import.meta.url).pathname], { env: { PATH: process.env.PATH, HOME: dir, HA_CLAUDE_ROOT: at('mac-home'), HA_CLAUDE_BIN: at('claude'), SSH_ORIGINAL_COMMAND: command } }) });
  const app = buildApp({
    config: { data: at('data'), live: at('live'), proxy: '-', phone: 'notify.mobile_app_test', idleMinutes: 10 },
    store, ha, repo, mac, panel: '/x', owner: () => null, log: (l) => logs.push(l),
    restart: { limit: 25, poll: 1, needed: ['frontend'] },
    newSession: () => ({ ended: false, turn: async () => ({ ok: true }), interrupt: async () => {}, close: () => {} }),
    version: '1.0.0',
  });
  app.notify.listen();
  await app.restarter.noteGoodStart();
  assert.equal(store.get('lastGood')?.sha, git('live', 'rev-parse', 'HEAD'), 'knows which version it started with');

  const chat = app.chats.create().id;
  const tools = Object.fromEntries(buildTools(app.toolContext(chat)).map((x) => [x.name, async (input = {}) => (await x.handler(input, {})).content[0].text]));
  const folder = (await app.chats.sync(chat)).path;
  const edit = (file, change) => writeFileSync(`${folder}/${file}`, change(execFileSync('cat', [`${folder}/${file}`]).toString()));
  const append = (file, text) => edit(file, (old) => `${old.trimEnd()}\n${text}`);
  const last = (type) => store.events(chat).findLast((e) => e.type === type);
  const live = () => git('live', 'rev-parse', 'HEAD');
  const approve = async () => {
    const ok = await app.requests.answer(last('card').request, 'approve');
    assert.equal(ok, true);
    return last('deploy');
  };
  const stateOf = async (id) => (await ha.ws('get_states')).find((s) => s.entity_id === id)?.state;
  const clean = async () => {
    await mac.call(`reset ${chat}`).catch(() => {});
    await app.chats.sync(chat);
  };

  if (group === 'reload') {
    const good = live();
    append('automations.yaml', '- id: "e2e_test"\n  alias: "E2E test"\n  triggers: []\n  actions: []\n');
    assert.match(await tools.deploy({ summary: 'Add a test automation' }), /^It is live/);
    assert.equal(await stateOf('automation.e2e_test'), 'on');
    assert.equal(git('github', 'rev-parse', 'main'), live());
    say('automation is live and on, without a restart');

    append('automations.yaml', '- id: "bad\n   : : [\n');
    const broken = await tools.deploy({ summary: 'Break the YAML' });
    assert.match(broken, /not live: The config check failed/);
    assert.equal(await stateOf('automation.e2e_test'), 'on');
    say(`broken YAML went back: ${broken.replace(/\s+/g, ' ').slice(0, 150)}`);
    await clean();

    append('ui-lovelace.yaml', 'views: [ {\n');
    const dash = await tools.deploy({ summary: 'Break the dashboard' });
    assert.match(dash, /The dashboard did not load/);
    say(`broken dashboard went back: ${dash.replace(/\s+/g, ' ').slice(0, 150)}`);
    await clean();

    edit('ui-lovelace.yaml', (t) => t.replace(/^title:.*$/m, 'title: "E2E"'));
    edit('configuration.yaml', (t) => t.replace(/(\/local\/\S+\?v=)(\d+)/, (_, a, v) => `${a}${Number(v) + 1}`));
    assert.match(await tools.deploy({ summary: 'New card version' }), /^It is live/, 'a ?v= bump asks nothing');
    say('a new card version went live with no restart');

    const { commit } = store.events(chat).find((e) => e.type === 'deploy');
    assert.equal(await app.requests.undo(chat, commit), true);
    await until(async () => (await stateOf('automation.e2e_test')) !== 'on', 'the automation to go');
    assert.match(git('live', 'show', 'HEAD:ui-lovelace.yaml'), /E2E/, 'later changes stay');
    say('undo removed the automation and kept the later change');

    assert.match(await tools.states({ search: 'morning alarm' }), /input_boolean\.morning_alarm_enabled/);
    assert.equal(await tools.template({ template: '{{ 6 * 7 }}' }), '42');
    assert.match(await tools.services({}), /^automation: /m);
    assert.match(await tools.registry({ kind: 'entity', search: 'fan' }), /fan\.pedestal_fan|Nothing matches/);
    assert.match(await tools.history({ entity_ids: ['sun.sun'], hours: 1 }), /sun\.sun\n20/);
    await tools.call_service({ domain: 'input_boolean', service: 'toggle', target: { entity_id: 'input_boolean.morning_alarm_enabled' }, why: 'Test' });
    const was = await stateOf('input_boolean.morning_alarm_enabled');
    const button = Object.entries(store.get('codes')).find(([, c]) => c.action === 'approve')[0];
    await ha.rest('POST', '/events/mobile_app_notification_action', { action: button });
    await until(async () => (await stateOf('input_boolean.morning_alarm_enabled')) !== was, 'the notification button to work');
    say('reading tools work, and a notification button ran a service');
    assert.notEqual(live(), good);
  } else {
    append('configuration.yaml', '\ninput_text:\n  e2e_note:\n    name: E2E\n');
    assert.match(await tools.deploy({ summary: 'Add a text helper' }), /needs a restart/);
    let t0 = Date.now();
    assert.equal((await approve()).state, 'live');
    assert.notEqual(await stateOf('input_text.e2e_note'), undefined);
    assert.equal(store.get('lastGood').sha, live());
    assert.equal(git('github', 'rev-parse', 'main'), live());
    say(`a good restart took ${Math.round((Date.now() - t0) / 1000)}s, and the helper exists`);
    const good = live();

    // Passes the config check, then stops Home Assistant while it starts.
    const crash = (root) => {
      mkdirSync(`${root}/custom_components/e2e_crash`, { recursive: true });
      writeFileSync(`${root}/custom_components/e2e_crash/manifest.json`, JSON.stringify({ domain: 'e2e_crash', name: 'Crash', version: '1.0.0', codeowners: [], documentation: 'https://example.com', iot_class: 'calculated', requirements: [] }));
      writeFileSync(`${root}/custom_components/e2e_crash/__init__.py`, 'import os\ndef setup(hass, config):\n    os._exit(1)\n');
      appendFileSync(`${root}/configuration.yaml`, '\ne2e_crash:\n');
    };
    await app.chats.sync(chat);
    crash(folder);
    assert.match(await tools.deploy({ summary: 'Add a bad integration' }), /needs a restart/);
    t0 = Date.now();
    const bad = await approve();
    assert.deepEqual([bad.state, bad.wentBackTo, bad.stuck], ['failed', good, false]);
    assert.equal((await ha.config()).state, 'RUNNING');
    assert.equal(git('github', 'rev-parse', 'main'), good, 'never pushed');
    say(`a Home Assistant that crashes on start went back by itself in ${Math.round((Date.now() - t0) / 1000)}s: ${bad.message}`);

    // The same change, left on the server by deploy.sh for "a restart later".
    git('mac', 'pull', '-q');
    crash(at('mac'));
    git('mac', 'add', '-A');
    git('mac', 'commit', '-qm', 'left by the Mac');
    git('mac', 'push', '-q');
    git('live', 'pull', '-q', '--ff-only');
    await tools.restart({ reason: 'Test' });
    assert.ok(last('card').untested.includes('configuration.yaml'), 'the card warns about it');
    t0 = Date.now();
    await app.requests.answer(last('card').request, 'approve');
    assert.equal(last('card_update').wentBackTo, good);
    assert.equal(live(), good);
    assert.equal((await ha.config()).state, 'RUNNING');
    say(`an untested change from the Mac was backed out in ${Math.round((Date.now() - t0) / 1000)}s`);
  }
  say('ALL PASSED');
} catch (error) {
  code = 1;
  console.error(error);
  try {
    console.error(docker('logs', '--tail', '15', name));
  } catch {}
}
ha?.close();
if (!process.env.KEEP) {
  try {
    docker('rm', '-f', name);
  } catch {}
  rmSync(dir, { recursive: true, force: true });
}
process.exit(code);
