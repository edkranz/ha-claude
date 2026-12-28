// Starts the gatekeeper.
import path from 'node:path';
import { buildApp } from './app.js';
import { ensureKeys, githubSsh, loadConfig, pinMac } from './config.js';
import { Repo } from './git.js';
import { HomeAssistant } from './ha.js';
import { Mac } from './remote.js';
import { Store } from './store.js';

const log = (text) => console.log(`${new Date().toISOString().slice(0, 19).replace('T', ' ')} ${text}`);
const wait = (seconds) => new Promise((r) => setTimeout(r, seconds * 1000));

/** Keeps trying, because Home Assistant may still be starting. */
async function until(what, work) {
  for (let pause = 2; ; pause = Math.min(pause * 2, 60)) {
    try {
      return await work();
    } catch (error) {
      log(`${what}: ${error.message}. Trying again in ${pause} seconds.`);
      await wait(pause);
    }
  }
}

process.umask(0o077);
const config = loadConfig();
const keys = ensureKeys(config.data);
log(`GitHub key:   ${keys.publicKeys.github}`);
log(`Mac key:      ${keys.publicKeys.mac}`);
const missing = ['mac', 'repo'].filter((name) => !config[name]);
if (missing.length) {
  log('Set mac_address and repository in the options, then start the add-on again. install.sh does this for you.');
  await new Promise(() => setInterval(() => {}, 1 << 30));
}

pinMac(config, keys);
const store = new Store(path.join(config.data, 'chats.sqlite'));
const ha = new HomeAssistant({ ...config, log });
const repo = new Repo({ bare: path.join(config.data, 'repo.git'), live: config.live, remote: config.repo, sshCommand: githubSsh(keys) });
const mac = new Mac({ address: config.mac, key: keys.mac, knownHosts: keys.knownHosts, log });

let owner = null;
async function findOwner() {
  const people = (await ha.ws('config/auth/list')).filter((u) => !u.system_generated && u.is_active);
  const found = config.user ? people.find((u) => [u.id, u.username, u.name].includes(config.user)) : people.find((u) => u.is_owner);
  if (!found) throw new Error(`There is no Home Assistant user "${config.user ?? 'owner'}"`);
  store.set('owner', found.id);
  owner = found.id;
}

const { data } = await until('Supervisor', () => ha.rest('GET', '/addons/self/info', undefined, { base: config.supervisor }));
const app = buildApp({ config, store, ha, repo, mac, panel: `/${data.slug}`, owner: () => owner, log });
await repo.init();

// An unfinished deploy comes first: Home Assistant itself may be down because of it.
// Chats may start meanwhile, but they wait for it before they touch anything.
const recovered = app.requests.recover().catch((error) => log(`Recovery failed: ${error.stack}`));
app.chats.resume();
app.server.listen(config.port, '0.0.0.0', () => log('Ready'));
await until('Finding your user', findOwner);
app.notify.listen();
await recovered;

const every = (seconds, work) => {
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    await work().catch((error) => log(error.message));
    busy = false;
  }, seconds * 1000);
};
await app.deployer.noteGoodStart().catch((error) => log(error.message));
every(60, () => app.deployer.noteGoodStart());
every(120, () => app.requests.savePending());
every(6 * 3600, () => app.notify.remindLogin());

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    app.chats.closeSession();
    process.exit(0);
  });
}
