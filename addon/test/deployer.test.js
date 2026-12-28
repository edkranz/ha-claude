import assert from 'node:assert/strict';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { Blocked } from '../src/deployer.js';
import { setup } from './setup.js';

const AUTO = { 'automations.yaml': '- id: two\n' };
const CONF = { 'configuration.yaml': 'default_config:\nnew: 1\n' };

describe('deploying', { concurrency: 6 }, () => {
test('a good change goes live, reloads, and is pushed last', async (t) => {
  const s = await setup(t);
  const push = s.repo.push.bind(s.repo);
  s.repo.push = async (sha) => {
    assert.deepEqual(s.ha.calls, ['automation.reload'], 'reloaded before the push');
    return push(sha);
  };
  const result = await s.deploy(AUTO);
  assert.deepEqual([result.ok, result.state], [true, 'live']);
  assert.equal(s.github(), s.live());
  s.settled();
});

test('files somebody deleted on the server stay deleted, and do not get in the way', async (t) => {
  const s = await setup(t);
  assert.equal((await s.deploy({ 'custom_components/old/a.py': 'x = 1\n', ...CONF })).state, 'live');
  rmSync(`${s.at('live')}/custom_components`, { recursive: true });
  assert.equal((await s.deploy(AUTO)).state, 'live');
  assert.equal(existsSync(`${s.at('live')}/custom_components`), false);
  assert.equal((await s.deploy({ 'automations.yaml': 'BAD_CHECK\n' })).state, 'failed');
  assert.equal(existsSync(`${s.at('live')}/custom_components`), false);
  assert.equal(s.github(), s.live());
});

test('config warnings are passed on', async (t) => {
  const s = await setup(t);
  assert.match((await s.deploy({ 'automations.yaml': 'ODD\n' })).message, /odd trigger/);
  assert.match((await s.deploy({ 'automations.yaml': 'ODD\n', ...CONF })).message, /odd trigger/);
});

for (const [name, files, setupFault, expected] of [
  ['config check', { 'automations.yaml': 'BAD_CHECK\n' }, null, /config check failed: line 3/],
  ['dashboard', { 'ui-lovelace.yaml': 'BAD_DASH\n' }, null, /dashboard did not load: cannot parse/],
  ['reload', { 'automations.yaml': 'BAD_RELOAD\n' }, (ha) => (ha.failService = 'automation.reload'), /automation.reload failed: boom/],
]) {
  test(`a failed ${name} goes back and is not pushed`, async (t) => {
    const s = await setup(t);
    setupFault?.(s.ha);
    const result = await s.deploy(files);
    assert.equal(result.state, 'failed');
    assert.match(result.message, expected);
    assert.equal(s.live(), s.first);
    assert.equal(s.github(), s.first);
    s.settled();
  });
}

test('GitHub down: live but unsaved, later deploys work, then saved', async (t) => {
  const s = await setup(t);
  const change = await s.deployer.prepare(await s.change(AUTO));
  renameSync(s.at('github'), s.at('gone'));
  assert.equal((await s.deployer.run(change)).state, 'unsaved');
  assert.equal(await s.deployer.savePending(), false);
  assert.equal((await s.deploy({ 'scripts.yaml': 'a: 1\n' })).state, 'unsaved');
  renameSync(s.at('gone'), s.at('github'));
  assert.equal(await s.deployer.savePending(), true);
  assert.equal(s.github(), s.live());
  assert.equal(await s.deployer.savePending(), true);
});

test('main moves before the push: combined and saved with the next change', async (t) => {
  const s = await setup(t);
  const push = s.repo.push.bind(s.repo);
  s.repo.push = async (sha) => {
    s.repo.push = push;
    s.macPushes({ 'scripts.yaml': 'mac: 1\n' }, { pull: false });
    return push(sha);
  };
  assert.equal((await s.deploy(AUTO)).state, 'unsaved');
  assert.equal(await s.deployer.savePending(), false);
  assert.equal((await s.deploy({ 'ui-lovelace.yaml': 'title: x\n' })).state, 'live');
  assert.equal(s.read('live', 'scripts.yaml'), 'mac: 1\n');
  assert.equal(s.read('live', 'automations.yaml'), '- id: two\n');
  assert.equal(s.github(), s.live());
});

test('undo works with GitHub down, and keeps later changes', async (t) => {
  const s = await setup(t);
  await s.deploy(AUTO);
  const sha = s.live();
  await s.deploy({ 'scripts.yaml': 'keep: 1\n' });
  renameSync(s.at('github'), s.at('gone'));
  const result = await s.deployer.run(await s.deployer.prepareUndo(sha, 'the change'));
  assert.equal(result.state, 'unsaved');
  assert.equal(s.read('live', 'automations.yaml'), '- id: one\n');
  assert.equal(s.read('live', 'scripts.yaml'), 'keep: 1\n');
  s.settled();
});

test('an uncommitted file in the way stops the change', async (t) => {
  const s = await setup(t);
  s.write('live', 'www/new.js', 'mine\n');
  const result = await s.deploy({ 'www/new.js': 'theirs\n' });
  assert.equal(result.state, 'failed');
  assert.match(result.message, /in the way/);
  assert.equal(s.read('live', 'www/new.js'), 'mine\n');
  s.settled();
});

test('unknown commits on the server stop everything', async (t) => {
  const s = await setup(t);
  s.write('live', 'scripts.yaml', 'by: hand\n');
  s.git('live', 'commit', '-qam', 'by hand');
  await assert.rejects(s.deployer.latest(), Blocked);
});

test('work left on main by the Mac is included, named and checked', async (t) => {
  const s = await setup(t);
  s.macPushes({ 'configuration.yaml': 'default_config:\nmac: 1\n' }, { pull: false, message: 'Mac change' });
  await s.deployer.latest();
  const prepared = await s.deployer.prepare(await s.change(AUTO));
  assert.deepEqual(prepared.alsoFromMain, ['Mac change']);
  assert.deepEqual(prepared.plan.restart, ['configuration.yaml']);
  assert.equal(prepared.plan.ask, true);
});

test('tooling already on main does not ask again', async (t) => {
  const s = await setup(t);
  s.macPushes({ 'CLAUDE.md': '# New rules\n' }, { pull: false });
  await s.deployer.latest();
  assert.equal((await s.deployer.prepare(await s.change(AUTO))).plan.ask, false);
  assert.equal((await s.deployer.prepare(await s.change({ 'CLAUDE.md': '# Mine\n' }))).plan.ask, true);
});

test('something else went live while the card waited', async (t) => {
  const s = await setup(t);
  const sha = await s.change(CONF);
  const prepared = await s.deployer.prepare(sha);
  s.macPushes({ 'scripts.yaml': 'mac: 1\n' });
  assert.equal((await s.deployer.run(prepared)).state, 'moved');
  assert.deepEqual(await s.deployer.prepare(sha), { moved: true });
  s.settled();
});

test('two changes in one chat are both listed', async (t) => {
  const s = await setup(t);
  await s.deployer.prepare(await s.change(CONF)); // its card was withdrawn by a message
  const second = await s.deployer.prepare(await s.change({ ...CONF, ...AUTO }));
  assert.deepEqual(second.changes.map((c) => c.path), ['automations.yaml', 'configuration.yaml']);
});

test('refused files are never put live', async (t) => {
  const s = await setup(t);
  const prepared = await s.deployer.prepare(await s.change({ 'secrets.yaml.txt': 'x', '.storage-x/a': 'y' }));
  assert.equal(prepared.plan.refuse.length, 0);
  prepared.plan.refuse = ['www/x is a link to another file'];
  assert.equal((await s.deployer.run(prepared)).state, 'failed');
  assert.equal(s.live(), s.first);
});

test('the lock: held, abandoned, half-made, and our own', async (t) => {
  const s = await setup(t);
  const hold = (text) => {
    mkdirSync(s.lockDir, { recursive: true });
    if (text) writeFileSync(`${s.lockDir}/owner`, text);
  };
  const now = Math.floor(Date.now() / 1000);
  hold(`${now - 60} My-Laptop\n`);
  const held = await s.deploy(AUTO);
  assert.equal(held.state, 'busy');
  assert.match(held.message, /My-Laptop is deploying/);
  assert.equal(existsSync(s.lockDir), true, 'their lock is left alone');
  for (const text of [`${now - 16 * 60} My-Laptop\n`, null, `${now} add-on\n`]) {
    hold(text);
    assert.equal((await s.deploy({ 'scripts.yaml': `n: ${Math.random()}\n` })).ok, true, String(text));
    s.settled();
  }
});

// --- restarts ---

test('a healthy restart is pushed and remembered', async (t) => {
  const s = await setup(t);
  const result = await s.deploy({ 'configuration.yaml': 'default_config:\nLOSES_HUE: 1\n' });
  assert.equal(result.state, 'live');
  assert.match(result.message, /did not come back: hue/);
  assert.equal(s.github(), s.live());
  assert.equal(s.store.get('lastGood').sha, s.live());
  s.settled();
});

for (const [word, expected] of [['WONT_START', /not answering/], ['RECOVERY', /recovery mode/], ['NO_OUTSIDE', /home\.test no longer works/]]) {
  test(`${word}: goes back by itself`, async (t) => {
    const s = await setup(t);
    const result = await s.deploy({ 'configuration.yaml': `default_config:\n${word}: 1\n` });
    assert.equal(result.state, 'failed');
    assert.match(result.message, expected);
    assert.equal(result.wentBackTo, s.first);
    assert.equal(result.stuck, undefined);
    assert.equal(s.live(), s.first);
    assert.equal(s.github(), s.first);
    assert.deepEqual(s.ha.calls, ['restart', 'restart']);
    s.settled();
  });
}

test('internet down is not blamed on the change', async (t) => {
  const s = await setup(t);
  const start = s.ha.start.bind(s.ha);
  s.ha.start = () => {
    start();
    s.ha.internetDown = true;
  };
  const result = await s.deploy(CONF);
  assert.equal(result.ok, true);
  assert.match(result.message, /internet is down/);
});

test('a restart that never happens is noticed', async (t) => {
  const s = await setup(t);
  s.ha.ignoreRestart = true;
  const result = await s.deploy(CONF);
  assert.match(result.message, /never restarted/);
  assert.equal(result.stuck, true);
});

test('an untested change from the Mac is not where we go back to', async (t) => {
  const s = await setup(t);
  await new Promise((r) => setTimeout(r, 2100)); // git's log only has whole seconds
  s.macPushes({ 'configuration.yaml': 'default_config:\nWONT_START: 1\n' });
  assert.deepEqual(await s.deployer.restarter.untested(await s.repo.takeInLive()), ['configuration.yaml']);
  const result = await s.deploy({ 'packages/x.yaml': 'x: 1\n' });
  assert.equal(result.state, 'failed');
  assert.equal(result.stuck, undefined);
  assert.equal(s.live(), s.first);
  assert.equal(s.ha.up, true);
});

test('stops after the second failure', async (t) => {
  const s = await setup(t);
  const start = s.ha.start.bind(s.ha);
  s.ha.start = () => {
    start();
    s.ha.up = false;
  };
  const result = await s.deploy(CONF);
  assert.equal(result.stuck, true);
  assert.deepEqual(s.ha.calls, ['restart', 'restart']);
  assert.equal(s.live(), s.first);
});

test('a restart on its own is protected too', async (t) => {
  const s = await setup(t);
  assert.equal((await s.deployer.restartOnly()).ok, true);
  await new Promise((r) => setTimeout(r, 2100));
  s.macPushes({ 'configuration.yaml': 'default_config:\nWONT_START: 1\n' });
  const result = await s.deployer.restartOnly();
  assert.equal(result.wentBackTo, s.first);
  s.settled();
});

test('an add-on that returns after the Mac has deployed leaves it alone', async (t) => {
  const s = await setup(t);
  const sha = await s.change(AUTO);
  s.store.set('plan', { old: s.first, new: sha, step: 'files', restart: false, reloads: ['automation.reload'] });
  const mac = s.macPushes({ 'scripts.yaml': 'mac: 1\n' });
  await s.deployer.recover();
  assert.equal(s.live(), mac);
  s.settled();
});
});
