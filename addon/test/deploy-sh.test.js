// A deploy script of your own can share a lock with the add-on. Runs the real script
// with stand-ins for ssh and hass-cli.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { world } from './helpers.js';

const script = process.env.DEPLOY_SH ?? '';
const ready = existsSync(script) && readFileSync(script, 'utf8').includes('claude-deploy.lock');

async function mac(t) {
  const w = await world(t);
  copyFileSync(script, `${w.at('mac')}/deploy.sh`);
  w.commit('add deploy.sh');
  w.git('mac', 'remote', 'add', 'origin', w.at('github'));
  w.git('mac', 'push', '-q', 'origin', 'main');
  w.git('live', 'pull', '-q');
  mkdirSync(w.at('bin'));
  const tool = (name, body) => {
    writeFileSync(`${w.at('bin')}/${name}`, `#!/bin/bash\n${body}\n`);
    chmodSync(`${w.at('bin')}/${name}`, 0o755);
  };
  tool('ssh', 'exec bash -c "${@: -1}"');
  tool('hass-cli', `case "$*" in
    *"get /api/config"*) echo '{"state":"RUNNING"}' ;;
    *check_config*) [ ! -e "${w.at('slow')}" ] || sleep 30; [ -e "${w.at('bad')}" ] && echo '{"result":"invalid"}' || echo '{"result":"valid"}' ;;
    *lovelace*) echo '{"success":true}' ;;
  esac`);
  const start = () => {
    const child = spawn('bash', [`${w.at('mac')}/deploy.sh`], { env: { ...process.env, PATH: `${w.at('bin')}:${process.env.PATH}`, HASS_TOKEN: 'x', HA_DIR: w.at('live') }, detached: true });
    let out = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => (out += d));
    return { child, done: new Promise((resolve) => child.on('close', (code) => resolve({ code, out }))) };
  };
  return { ...w, start, lock: `${w.at('live')}/.git/claude-deploy.lock` };
}

describe('deploy.sh', { concurrency: 6, skip: !ready && 'no deploy.sh with the lock here' }, () => {
  test('deploys and lets go of the lock', async (t) => {
    const m = await mac(t);
    m.write('mac', 'scripts.yaml', 'a: 1\n');
    const sha = m.commit();
    const { code, out } = await m.start().done;
    assert.equal(code, 0, out);
    assert.equal(m.live(), sha);
    assert.equal(existsSync(m.lock), false);
  });

  test('stops before pushing when the add-on is deploying', async (t) => {
    const m = await mac(t);
    const before = m.github();
    m.write('mac', 'scripts.yaml', 'a: 1\n');
    m.commit();
    mkdirSync(m.lock);
    writeFileSync(`${m.lock}/owner`, `${Math.floor(Date.now() / 1000) - 60} add-on\n`);
    const { code, out } = await m.start().done;
    assert.equal(code, 1);
    assert.match(out, /add-on is deploying/);
    assert.equal(m.github(), before);
    assert.equal(existsSync(m.lock), true, 'the lock is not ours to remove');
  });

  test('takes over an abandoned lock', async (t) => {
    const m = await mac(t);
    m.write('mac', 'scripts.yaml', 'a: 1\n');
    m.commit();
    mkdirSync(m.lock);
    writeFileSync(`${m.lock}/owner`, `${Math.floor(Date.now() / 1000) - 16 * 60} add-on\n`);
    const { code, out } = await m.start().done;
    assert.equal(code, 0, out);
    assert.equal(existsSync(m.lock), false);
  });

  test('stops before pushing when the server has a commit this Mac lacks', async (t) => {
    const m = await mac(t);
    const before = m.github();
    m.write('live', 'automations.yaml', '- id: sidebar\n');
    m.git('live', 'commit', '-qam', 'from the sidebar, not on GitHub yet');
    m.write('mac', 'scripts.yaml', 'a: 1\n');
    m.commit();
    const { code, out } = await m.start().done;
    assert.equal(code, 1);
    assert.match(out, /the server has a change that is not on GitHub/);
    assert.equal(m.github(), before);
    assert.equal(existsSync(m.lock), false);
  });

  test('lets go of the lock after a failure and after Ctrl-C', async (t) => {
    const m = await mac(t);
    writeFileSync(m.at('bad'), '');
    m.write('mac', 'scripts.yaml', 'a: 1\n');
    m.commit();
    assert.equal((await m.start().done).code, 1);
    assert.equal(existsSync(m.lock), false);
    writeFileSync(m.at('slow'), '');
    m.write('mac', 'scripts.yaml', 'a: 2\n');
    m.commit();
    const run = m.start();
    while (!existsSync(`${m.lock}/owner`)) await new Promise((r) => setTimeout(r, 50));
    process.kill(-run.child.pid, 'SIGINT');
    await run.done;
    assert.equal(existsSync(m.lock), false);
  });
});
