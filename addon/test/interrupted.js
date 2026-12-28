import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Repo } from '../src/git.js';
import { setup } from './setup.js';

const AUTO = { 'automations.yaml': '- id: two\n' };
const CONF = { 'configuration.yaml': 'default_config:\nnew: 1\n' };

// --- the add-on stopping halfway ---

export const POINTS = {
  reload: ['plan', 'forwardLive', 'checkConfig', 'loadDashboard', 'callService', 'push'],
  restart: ['plan', 'forwardLive', 'checkConfig', 'restart', 'push'],
  brokenReload: ['plan', 'forwardLive', 'checkConfig', 'resetLive'],
  brokenRestart: ['plan', 'forwardLive', 'restart', 'resetLive'],
};
const FILES = { reload: AUTO, restart: { ...CONF, ...AUTO }, brokenReload: { 'automations.yaml': 'BAD_CHECK\n' }, brokenRestart: { ...AUTO, 'configuration.yaml': 'default_config:\nWONT_START: 1\n' } };

export const interrupt = (kind) => describe('the add-on stops halfway', { concurrency: 6 }, () => {
  for (const point of POINTS[kind]) {
    test(`the add-on stops during ${kind}, around ${point}`, async (t) => {
      let crashes = 0;
      for (let nth = 1; nth <= 8; nth++) {
        const earlier = crashes;
        for (const when of ['before', 'after']) {
          const s = await setup(t);
          const prepared = await s.deployer.prepare(await s.change(FILES[kind]));
          // "Stopping" is a step that never finishes, in an add-on that is then abandoned.
          let left = nth;
          let stop;
          const stopped = new Promise((resolve) => (stop = resolve));
          const never = () => {
            stop('stopped');
            return new Promise(() => {});
          };
          if (point === 'plan') {
            const set = s.store.set.bind(s.store);
            const dying = Object.create(s.store);
            dying.set = (key, value) => {
              if (key !== 'plan') return set(key, value);
              if (left < 1) throw new Error('already stopped');
              const last = --left === 0;
              if (!last || when === 'after') set(key, value);
              if (last) {
                stop('stopped');
                throw new Error('stopped');
              }
            };
            s.deployer.store = dying;
          } else {
            const target = ['forwardLive', 'resetLive', 'push'].includes(point) ? s.repo : s.ha;
            const real = target[point].bind(target);
            target[point] = async (...args) => {
              if (--left !== 0) return real(...args);
              if (when === 'before') return never();
              await real(...args);
              return never();
            };
          }
          s.deployer.lock.release = async () => {};
          const run = s.deployer.run(prepared).then(() => 'finished', () => 'stopped');
          const outcome = await Promise.race([run, stopped]);
          clearInterval(s.deployer.lock.timer);
          for (const name of ['checkConfig', 'loadDashboard', 'callService', 'restart']) delete s.ha[name];
          if (outcome === 'finished') continue;
          crashes++;
          const fresh = new Repo({ bare: s.repo.bare, live: s.repo.live, remote: s.repo.remote });
          const label = `${kind} ${point} #${nth} ${when}`;
          await s.build(fresh).recover();
          s.deployer.lock.release = () => {};
          if (s.store.get('plan')) assert.fail(`${label}: plan left over`);
          assert.equal(s.ha.loaded.automations, s.read('live', 'automations.yaml'), label);
          assert.equal(s.ha.loaded.config, s.read('live', 'configuration.yaml'), label);
          assert.equal(s.ha.up, true, label);
          if (kind.startsWith('broken')) assert.equal(s.live(), s.first, label);
          assert.equal(s.github(), s.live(), `${label}: GitHub matches what is live`);
        }
        if (crashes === earlier) break;
      }
      assert.ok(crashes > 0, 'this point was reached');
    });
  }
});
