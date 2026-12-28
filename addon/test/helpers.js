import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Repo } from '../src/git.js';

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null' };

const temp = () => realpathSync(mkdtempSync(path.join(tmpdir(), 'ha-claude-test-')));
let template;

/** GitHub, the server's live folder, the user's computer and the gatekeeper's repo, all in a temp folder. */
export async function world(t) {
  // Building the repos takes many git commands, so build once and copy.
  template ??= (async () => {
    const dir = temp();
    process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
    await fill(dir);
    return dir;
  })();
  const from = await template;
  const dir = temp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(from, dir, { recursive: true });
  const config = path.join(dir, 'live', '.git', 'config');
  writeFileSync(config, readFileSync(config, 'utf8').replaceAll(from, dir));
  return open(dir);
}

async function fill(dir) {
  const w = open(dir);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', w.at('github')], { env });
  execFileSync('git', ['init', '-q', '-b', 'main', w.at('mac')], { env });
  for (const [file, text] of Object.entries({
    'ui-lovelace.yaml': 'title: Home\nviews: []\n',
    'automations.yaml': '- id: one\n',
    'scripts.yaml': '{}\n',
    'configuration.yaml': 'default_config:\nresources:\n    - url: /local/card.js?v=1\n',
    'CLAUDE.md': '# Rules\n',
    '.gitignore': 'secrets.yaml\n.storage/\n',
  })) w.write('mac', file, text);
  w.commit('first');
  w.git('mac', 'push', '-q', w.at('github'), 'main');
  execFileSync('git', ['clone', '-q', w.at('github'), w.at('live')], { env });
  await w.repo.init();
  await w.repo.fetchMain();
}

function open(dir) {
  const at = (name) => path.join(dir, name);
  const git = (where, ...args) => execFileSync('git', args, { cwd: at(where), env, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  const write = (where, file, text) => {
    mkdirSync(path.dirname(path.join(at(where), file)), { recursive: true });
    writeFileSync(path.join(at(where), file), text);
  };
  const read = (where, file) => readFileSync(path.join(at(where), file), 'utf8');
  const has = (where, file) => existsSync(path.join(at(where), file));
  const commit = (message = 'change', where = 'mac') => {
    git(where, 'add', '-A');
    git(where, 'commit', '-qm', message);
    return git(where, 'rev-parse', 'HEAD');
  };
  const repo = new Repo({ bare: at('gate.git'), live: at('live'), remote: at('github') });

  /** What the launcher would hand over: one commit on the latest version. */
  const change = async (files, message = 'from the sidebar') => {
    const latest = await repo.latest();
    git('mac', 'fetch', '-q', at('gate.git'), '+refs/ha/*:refs/gate/*', '+refs/heads/main:refs/gate/main');
    const back = git('mac', 'symbolic-ref', '--short', 'HEAD');
    git('mac', 'checkout', '-q', '--detach', latest);
    for (const [file, text] of Object.entries(files)) {
      if (text === null) git('mac', 'rm', '-q', file);
      else write('mac', file, text);
    }
    const sha = commit(message);
    git('mac', 'update-ref', 'refs/ha/out/abc123abc123', sha);
    const bundle = execFileSync('git', ['bundle', 'create', '-q', '-', 'refs/ha/out/abc123abc123', `^${latest}`], { cwd: at('mac'), env });
    git('mac', 'checkout', '-q', back);
    return repo.importBundle(bundle, sha, latest);
  };
  /** the user's computer pushes to GitHub; `pull` says whether the server gets it too. */
  const macPushes = (files, { pull = true, message = 'from the Mac' } = {}) => {
    git('mac', 'fetch', '-q', at('github'), 'main');
    git('mac', 'reset', '-q', '--hard', 'FETCH_HEAD');
    for (const [file, text] of Object.entries(files)) write('mac', file, text);
    const sha = commit(message);
    git('mac', 'push', '-q', at('github'), 'HEAD:main');
    if (pull) git('live', 'pull', '-q', '--ff-only');
    return sha;
  };
  let first;
  const firstCommit = () => (first ??= git('github', 'rev-list', '--max-parents=0', 'main'));
  return { dir, at, git, write, read, has, commit, get first() { return firstCommit(); }, repo, change, macPushes, github: () => git('github', 'rev-parse', 'main'), live: () => git('live', 'rev-parse', 'HEAD') };
}
