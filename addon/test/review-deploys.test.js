// Failures that an independent review found. Each of these went wrong once.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { setup } from './setup.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const AUTO = { 'automations.yaml': '- id: two\n' };
const conf = (line) => ({ 'configuration.yaml': `default_config:\n${line}: 1\n` });
const reboot = (s) => s.ha.start(Date.now() / 1000 + 1.5);

describe('deploys, after the review', { concurrency: 6 }, () => {
  test('the once-a-minute check cannot make a bad restart the new fallback', async (t) => {
    const s = await setup(t);
    const prepared = await s.deployer.prepare(await s.change(conf('NO_OUTSIDE')));
    s.deployer.restarter.limit = 2;
    const timer = setInterval(() => s.deployer.noteGoodStart().catch(() => {}), 50);
    t.after(() => clearInterval(timer));
    const result = await s.deployer.run(prepared);
    assert.deepEqual([result.state, result.wentBackTo, result.stuck, s.live(), s.ha.outside], ['failed', s.first, undefined, s.first, true]);
    s.settled();
  });

  test('a start that cannot be reached from outside does not count as good', async (t) => {
    const s = await setup(t);
    s.macPushes(conf('NO_OUTSIDE'));
    s.ha.start(Date.now() / 1000 + 1.5);
    await s.deployer.noteGoodStart();
    assert.equal(s.store.get('lastGood').sha, s.first);
    s.ha.internetDown = true; // then it says nothing about Home Assistant
    await s.deployer.noteGoodStart();
    assert.equal(s.store.get('lastGood').sha, s.live());
  });

  test('going back keeps asking while the Supervisor is still busy with the last restart', async (t) => {
    const s = await setup(t);
    const restart = s.ha.restart.bind(s.ha);
    let asked = 0;
    s.ha.restart = async () => (++asked > 1 && asked < 8 ? 'Another job is running' : restart());
    const result = await s.deploy(conf('WONT_START'));
    assert.deepEqual([result.state, result.stuck, s.ha.up, asked], ['failed', undefined, true, 8]);
    s.settled();
  });

  test('a restart that is refused at once puts the files back and says so', async (t) => {
    const s = await setup(t);
    s.ha.restart = async () => 'System is not ready with state: freeze';
    const result = await s.deploy(conf('fine'));
    assert.equal(result.state, 'failed');
    assert.match(result.message, /would not restart just now: .*freeze/);
    assert.equal(s.live(), s.first);
    s.settled();
  });

  test('the server and GitHub combined give the same version every time', async (t) => {
    const s = await setup(t);
    const push = s.repo.push.bind(s.repo);
    s.repo.push = async (sha) => {
      s.repo.push = push;
      s.macPushes({ 'scripts.yaml': 'mac: 1\n' }, { pull: false });
      return push(sha);
    };
    assert.equal((await s.deploy(AUTO)).state, 'unsaved');
    const one = await s.deployer.latest();
    await sleep(1100);
    assert.equal(await s.deployer.latest(), one);
    s.git('gate.git', 'update-ref', '-d', 'refs/ha/combined');
    assert.equal(await s.deployer.latest(), one, 'even when made again');
  });

  for (const step of ['files', 'checked', 'filesBack']) {
    test(`a power cut at "${step}" that brings Home Assistant up broken`, async (t) => {
      const s = await setup(t);
      const { commit, from } = await s.deployer.prepare(await s.change(conf('WONT_START')));
      s.store.set('plan', { old: from, new: commit, step, why: 'x', restart: true, reloads: [], about: {}, ...(await s.repo.marks(from, commit)), ...(await s.deployer.restarter.ready(from)) });
      await s.repo.forwardLive(commit);
      reboot(s);
      await sleep(1600);
      if (step === 'filesBack') await s.repo.resetLive(from);
      const result = await s.deployer.recover();
      assert.deepEqual([result.state, result.stuck, s.ha.up, s.live()], ['failed', undefined, true, s.first]);
      s.settled();
    });
  }

  test('a power cut that brings Home Assistant up well keeps the approved change', async (t) => {
    const s = await setup(t);
    const { commit, from } = await s.deployer.prepare(await s.change(conf('fine')));
    s.store.set('plan', { old: from, new: commit, step: 'files', restart: true, reloads: [], about: {}, ...(await s.repo.marks(from, commit)), ...(await s.deployer.restarter.ready(from)) });
    await s.repo.forwardLive(commit);
    reboot(s);
    assert.equal((await s.deployer.recover()).state, 'live');
    assert.equal(s.github(), commit);
    s.settled();
  });

  test('git cut off halfway: no half-changed files, no leftover lock', async (t) => {
    const s = await setup(t);
    s.write('live', 'CLAUDE.md', 'edited by hand\n');
    const { commit, from } = await s.deployer.prepare(await s.change({ ...AUTO, ...conf('new'), 'www/new.js': '1\n', 'scripts.yaml': null }));
    s.store.set('plan', { old: from, new: commit, step: 'files', restart: true, reloads: ['automation.reload'], about: {}, ...(await s.repo.marks(from, commit)) });
    writeFileSync(`${s.at('live')}/automations.yaml`, '- id: two\n');
    s.write('live', 'www/new.js', '1\n');
    rmSync(`${s.at('live')}/scripts.yaml`);
    writeFileSync(`${s.at('live')}/.git/index.lock`, '');
    assert.equal((await s.deployer.recover()).state, 'failed');
    assert.equal(s.git('live', 'status', '--porcelain', '-uall').replace('?? .ha_run.lock', '').trim(), 'M CLAUDE.md');
    assert.equal(existsSync(`${s.at('live')}/www/new.js`), false);
    assert.equal((await s.deploy({ 'scripts.yaml': 'x: 1\n' })).state, 'live');
  });

  test('going back does not bring back files somebody deleted on the server', async (t) => {
    const s = await setup(t);
    assert.equal((await s.deploy({ 'custom_components/old/a.py': 'x\n', ...conf('fine') })).state, 'live');
    rmSync(`${s.at('live')}/custom_components`, { recursive: true });
    const result = await s.deploy({ 'custom_components/old/a.py': null, 'automations.yaml': 'BAD_CHECK\n' });
    assert.equal(result.state, 'failed');
    assert.equal(existsSync(`${s.at('live')}/custom_components/old/a.py`), false);
  });

  test('a finished change that something was built upon is reported as live', async (t) => {
    const s = await setup(t);
    const { commit, from } = await s.deployer.prepare(await s.change(AUTO));
    s.store.set('plan', { old: from, new: commit, step: 'passed', restart: false, reloads: [], about: {}, dirty: [] });
    await s.repo.forwardLive(commit);
    await s.repo.push(commit);
    s.macPushes({ 'scripts.yaml': 'later: 1\n' });
    assert.equal((await s.deployer.recover()).state, 'live');
  });

  // --- the second round ---

  /** Where the server's own edit was put, from the message. */
  const savedCopy = (s, message, file) => readFileSync(`${s.at('live')}/${/\.git\/claude-saved\/[^:]+/.exec(message)[0]}/${file}`, 'utf8');
  const planned = async (s, files, extra) => {
    const prepared = await s.deployer.prepare(await s.change(files));
    const { commit, from, plan } = prepared;
    s.store.set('plan', { old: from, new: commit, step: 'files', why: 'x', restart: plan.restart.length > 0, reloads: plan.reloads, about: {}, ...(await s.repo.marks(from, commit)), ...(await s.deployer.restarter.ready(from)), ...extra });
    return prepared;
  };

  test('going back further than the last deploy keeps a copy of a hand edit in the way', async (t) => {
    const s = await setup(t);
    await sleep(1100);
    s.macPushes({ 'packages/a.yaml': 'mac: 1\n' });
    s.write('live', 'packages/a.yaml', 'mac: 1\nhand: 1\n');
    const result = await s.deploy(conf('WONT_START'));
    assert.deepEqual([result.state, result.stuck, s.ha.up, s.live()], ['failed', undefined, true, s.first]);
    assert.equal(savedCopy(s, result.message, 'packages/a.yaml'), 'mac: 1\nhand: 1\n');
    s.settled();
  });

  test('an edit made while a restart fails is kept as a copy', async (t) => {
    const s = await setup(t);
    const restart = s.ha.restart.bind(s.ha);
    let once = true;
    s.ha.restart = async () => {
      if (once) s.write('live', 'automations.yaml', '- id: hand\n');
      once = false;
      return restart();
    };
    const result = await s.deploy({ ...AUTO, ...conf('WONT_START') });
    assert.deepEqual([result.state, result.stuck, s.live()], ['failed', undefined, s.first]);
    assert.equal(savedCopy(s, result.message, 'automations.yaml'), '- id: hand\n');
    s.settled();
  });

  test('an edit made while a reload fails is kept as a copy', async (t) => {
    const s = await setup(t);
    const check = s.ha.checkConfig.bind(s.ha);
    s.ha.checkConfig = async () => {
      const result = await check();
      if (!result.ok) s.write('live', 'automations.yaml', '- id: hand\n');
      return result;
    };
    const result = await s.deploy({ 'automations.yaml': 'BAD_CHECK\n' });
    assert.deepEqual([result.state, result.stuck, s.read('live', 'automations.yaml')], ['failed', undefined, '- id: one\n']);
    assert.equal(savedCopy(s, result.message, 'automations.yaml'), '- id: hand\n');
  });

  test('a stop of the add-on during a good restart leaves edits alone', async (t) => {
    const s = await setup(t);
    const { commit } = await planned(s, { ...AUTO, ...conf('fine') }, { step: 'restarting', asked: Date.now() / 1000 });
    await s.repo.forwardLive(commit);
    reboot(s);
    s.write('live', 'automations.yaml', '- id: two\n- id: hand\n');
    assert.equal((await s.deployer.recover()).state, 'live');
    assert.equal(s.read('live', 'automations.yaml'), '- id: two\n- id: hand\n');
  });

  test('a stop before a plain restart touches no files at all', async (t) => {
    const s = await setup(t);
    s.macPushes({ 'custom_components/old/a.py': 'v1\n', ...conf('old') });
    s.ha.start(Date.now() / 1000 + 1.5);
    await sleep(1600);
    await s.deployer.noteGoodStart();
    s.git('mac', 'rm', '-q', '-r', 'custom_components');
    s.write('mac', 'scripts.yaml', 'mac: 1\n');
    s.commit('stop tracking it');
    s.git('mac', 'push', '-q', s.at('github'), 'HEAD:main');
    s.git('live', 'pull', '-q', '--ff-only');
    s.write('live', 'custom_components/old/a.py', 'v2, not in git\n');
    s.write('live', 'scripts.yaml', 'by: hand\n');
    const live = await s.repo.takeInLive();
    s.store.set('plan', { old: live, new: live, step: 'checked', restart: true, only: true, reloads: [], about: {}, ...(await s.deployer.restarter.ready(live)) });
    assert.notEqual(s.store.get('plan').target, live);
    assert.equal((await s.deployer.recover()).state, 'failed');
    assert.deepEqual([s.read('live', 'custom_components/old/a.py'), s.read('live', 'scripts.yaml')], ['v2, not in git\n', 'by: hand\n']);
  });

  test('git refusing to go live leaves an edit made at that moment alone', async (t) => {
    const s = await setup(t);
    const forward = s.repo.forwardLive.bind(s.repo);
    s.repo.forwardLive = async (sha) => {
      s.write('live', 'automations.yaml', '- id: hand\n');
      return forward(sha);
    };
    assert.equal((await s.deploy(AUTO)).state, 'failed');
    assert.equal(s.read('live', 'automations.yaml'), '- id: hand\n');
  });

  for (const [what, files] of [['a failing check', { 'automations.yaml': 'BAD_CHECK\n' }], ['a broken dashboard', { 'ui-lovelace.yaml': 'BAD_DASH\n' }]]) {
    test(`a power cut before ${what} was noticed does not let it through`, async (t) => {
      const s = await setup(t);
      const { commit } = await planned(s, { ...conf('fine'), ...files });
      await s.repo.forwardLive(commit);
      reboot(s);
      await sleep(1600);
      const result = await s.deployer.recover();
      assert.deepEqual([result.state, result.stuck, s.live(), s.github(), await s.deployer.check()], ['failed', undefined, s.first, s.first, null]);
      s.settled();
    });
  }

  test('git cut off just before its last step', async (t) => {
    const s = await setup(t);
    const files = { ...conf('fine'), 'www/new.js': '1\n', 'scripts.yaml': null };
    const { commit, from } = await planned(s, files);
    await s.repo.forwardLive(commit);
    s.git('live', 'update-ref', 'HEAD', from);
    assert.equal((await s.deployer.recover()).state, 'failed');
    assert.equal(s.git('live', 'status', '--porcelain', '-uall').replace('?? .ha_run.lock', '').trim(), '');
    assert.equal((await s.deploy({ 'www/new.js': '2\n' })).state, 'live');
  });

  test('a finished deploy is reported as it ended, even while deploy.sh is busy', async (t) => {
    const s = await setup(t);
    const result = { ok: true, state: 'live', message: '' };
    const { commit } = await planned(s, AUTO, { step: 'ended', result });
    await s.repo.forwardLive(commit);
    mkdirSync(s.lockDir);
    writeFileSync(`${s.lockDir}/owner`, `${Math.floor(Date.now() / 1000)} My-Laptop\n`);
    let reported;
    s.deployer.onEnd = async (_plan, r) => ((reported = r), '');
    await s.deployer.recover();
    assert.deepEqual(reported, result);
  });

  test('a report that cannot be made does not block later deploys', async (t) => {
    const s = await setup(t);
    await planned(s, AUTO, { step: 'ended', result: { ok: true, state: 'live', message: '' }, about: { old: true } });
    const reports = [];
    s.deployer.onEnd = async ({ about }, { state }) => {
      if (about.old) throw new Error('no such chat');
      reports.push([about, state]);
      return '';
    };
    const prepared = await s.deployer.prepare(await s.change(AUTO));
    assert.equal((await s.deployer.run(prepared, { mine: true })).state, 'live');
    assert.deepEqual(reports, [[{ mine: true }, 'live']]);
  });

  test('one missed visit from outside is not called an internet failure', async (t) => {
    const s = await setup(t);
    const restart = s.ha.restart.bind(s.ha);
    let missed = false;
    s.ha.restart = async () => {
      const { visit } = s.deployer.restarter;
      s.deployer.restarter.visit = async (url) => (missed ? visit(url) : ((missed = true), 0));
      return restart();
    };
    const result = await s.deploy(conf('fine'));
    assert.deepEqual([result.state, missed], ['live', true]);
    assert.doesNotMatch(result.message, /internet/);
  });
});
