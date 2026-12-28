import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { Deployer } from '../src/deployer.js';
import { DeployLock } from '../src/lock.js';
import { Restarter } from '../src/restart.js';
import { Store } from '../src/store.js';
import { FakeHA } from './fake-ha.js';
import { world } from './helpers.js';

/** The gatekeeper's deploy half, working on a temporary world. */
export async function setup(t) {
  const w = await world(t);
  const ha = new FakeHA(w.at('live'), Date.now() / 1000);
  const store = new Store();
  const build = (repo = w.repo) => {
    const lock = new DeployLock(w.at('live'));
    const restarter = new Restarter({ ha, repo, store, poll: 0.02, limit: 0.4, retry: 0.02, patience: 1, visit: ha.visit });
    return new Deployer({ repo, ha, store, lock, restarter });
  };
  const deployer = build();
  await deployer.noteGoodStart();
  const deploy = async (files, message) => deployer.run(await deployer.prepare(await w.change(files, message)));
  const lockDir = `${w.at('live')}/.git/claude-deploy.lock`;
  /** What Home Assistant has loaded must match the files on the server. */
  const settled = () => {
    assert.equal(store.get('plan'), null);
    assert.equal(existsSync(lockDir), false);
    assert.equal(ha.loaded.automations, w.read('live', 'automations.yaml'));
    assert.equal(ha.loaded.config, w.read('live', 'configuration.yaml'));
  };
  return { ...w, ha, store, deployer, deploy, build, settled, lockDir };
}
