// Git for the gatekeeper: its own bare repo, and the live config folder.
import { execFile } from 'node:child_process';
import { access, cp, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const MAX_BUNDLE = 20 * 1024 * 1024;
const LATEST = 'refs/ha/latest';
const SHA = /^[0-9a-f]{40}$/;

export class GitError extends Error {}
/** GitHub could not be reached, or said no for a reason other than history. */
export class Offline extends GitError {}
/** `main` has commits the pushed version lacks. */
export class PushRefused extends GitError {}
/** The server and `main` have clashing changes. */
export class SplitError extends GitError {}
/** An uncommitted file on the server blocks the change. */
export class InTheWay extends GitError {}
/** Later changes overlap the one being undone. */
export class RevertConflict extends GitError {}

export class Repo {
  /**
   * @param {{bare: string, live: string, remote: string, sshCommand?: string}} options
   */
  constructor({ bare, live, remote, sshCommand }) {
    Object.assign(this, { bare, live, remote, sshCommand });
  }

  /** Runs git; returns {code, stdout: Buffer, stderr: string}. Never uses a shell. */
  exec(dir, args, { input, timeout = 60_000, date } = {}) {
    const fixed = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'safe.directory=*', '-c', 'gc.auto=0', '-c', 'core.quotePath=false'];
    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME ?? '/root',
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Claude (sidebar)',
      GIT_AUTHOR_EMAIL: 'claude@ha-claude.local',
      GIT_COMMITTER_NAME: 'Claude (sidebar)',
      GIT_COMMITTER_EMAIL: 'claude@ha-claude.local',
      ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}),
      ...(this.sshCommand ? { GIT_SSH_COMMAND: this.sshCommand } : {}),
    };
    return new Promise((resolve) => {
      const child = execFile('git', [...fixed, ...args], { cwd: dir, env, timeout, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 }, (error, stdout, stderr) =>
        resolve({ code: error ? (typeof error.code === 'number' ? error.code : 255) : 0, stdout, stderr: stderr.toString() || (error ? error.message : '') }),
      );
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    });
  }

  async git(dir, args, options) {
    const run = await this.exec(dir, args, options);
    if (run.code) throw new GitError(`git ${args[0]}: ${run.stderr.trim().slice(-600)}`);
    return run.stdout;
  }

  async line(dir, args, options) {
    return (await this.git(dir, args, options)).toString().trim();
  }

  async init() {
    try {
      await access(path.join(this.bare, 'HEAD'));
    } catch {
      await this.git('/', ['init', '-q', '--bare', '-b', 'main', this.bare]);
    }
    await this.takeInLive();
  }

  /** Copies the live version's commits into the bare repo. */
  async takeInLive() {
    const head = await this.liveHead();
    if (!(await this.has(head))) await this.git(this.bare, ['fetch', '-q', '--no-tags', this.live, '+HEAD:refs/ha/live']);
    return head;
  }

  async has(sha) {
    return (await this.exec(this.bare, ['cat-file', '-e', `${sha}^{commit}`])).code === 0;
  }

  async fetchMain() {
    const run = await this.exec(this.bare, ['fetch', '-q', '--no-tags', this.remote, '+refs/heads/main:refs/heads/main'], { timeout: 45_000 });
    if (run.code) throw new Offline(`GitHub could not be reached: ${run.stderr.trim().slice(-300)}`);
    return this.main();
  }

  /** The last known `main`, or null before the first fetch. */
  async main() {
    const run = await this.exec(this.bare, ['rev-parse', '-q', '--verify', 'refs/heads/main']);
    return run.stdout.toString().trim() || null;
  }

  liveHead() {
    return this.line(this.live, ['rev-parse', 'HEAD']);
  }

  async contains(commit, ancestor) {
    return (await this.exec(this.bare, ['merge-base', '--is-ancestor', ancestor, commit])).code === 0;
  }

  /** The live version and `main` combined: what new work starts from. */
  async latest() {
    const live = await this.takeInLive();
    const main = await this.main();
    if (!main || (await this.contains(live, main))) return live;
    if (await this.contains(main, live)) return main;
    const known = await this.exec(this.bare, ['rev-list', '--parents', '-n', '1', 'refs/ha/combined']);
    const [sha0, ...parents] = known.stdout.toString().trim().split(' ');
    if (parents.join() === [live, main].join()) return sha0;
    const merge = await this.exec(this.bare, ['merge-tree', '--write-tree', live, main]);
    if (merge.code) throw new SplitError('The server and GitHub have changes that clash.');
    const tree = merge.stdout.toString().split('\n')[0];
    // The same two versions always make the same commit, because work may already be based on it.
    const date = await this.line(this.bare, ['log', '-1', '--format=%cI', main]);
    const sha = await this.line(this.bare, ['commit-tree', tree, '-p', live, '-p', main, '-m', 'Combine the live version with main'], { date });
    await this.git(this.bare, ['update-ref', 'refs/ha/combined', sha]);
    return sha;
  }

  /** What the Mac needs to go from `have` to `sha`; null if it is up to date. */
  async bundle(sha, have) {
    if (have === sha) return null;
    await this.git(this.bare, ['update-ref', LATEST, sha]);
    const skip = have && SHA.test(have) && (await this.has(have)) && (await this.contains(sha, have)) ? [`^${have}`] : [];
    return this.git(this.bare, ['bundle', 'create', '-q', '-', LATEST, ...skip]);
  }

  /** Takes in one commit made on the Mac. The bundle is not trusted. */
  async importBundle(buffer, commit, parent) {
    if (!SHA.test(commit)) throw new GitError('That is not a commit ID.');
    if (buffer.length > MAX_BUNDLE) throw new GitError('The change is too big (over 20 MB).');
    const dir = await mkdtemp(path.join(tmpdir(), 'ha-claude-'));
    try {
      const file = path.join(dir, 'bundle');
      await writeFile(file, buffer);
      await this.git(this.bare, ['-c', 'fetch.fsckObjects=true', 'fetch', '-q', '--no-tags', file, '+refs/ha/out/*:refs/ha/in/*']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    const line = await this.line(this.bare, ['rev-list', '--parents', '-n', '1', commit]);
    if (line !== `${commit} ${parent}`) throw new GitError('The change is not based on the latest version.');
    return commit;
  }

  /** @returns {Promise<{path: string, status: string, mode: string, added: number, removed: number}[]>} */
  async changes(from, to) {
    const raw = (await this.git(this.bare, ['diff', '--raw', '-z', '--no-renames', '--no-abbrev', from, to])).toString().split('\0');
    const stat = (await this.git(this.bare, ['diff', '--numstat', '-z', '--no-renames', from, to])).toString().split('\0');
    const counts = new Map();
    for (const entry of stat.filter(Boolean)) {
      const [added, removed, ...name] = entry.split('\t');
      counts.set(name.join('\t'), [Number(added) || 0, Number(removed) || 0]);
    }
    const list = [];
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const [, mode, , , status] = raw[i].split(' ');
      const [added, removed] = counts.get(raw[i + 1]) ?? [0, 0];
      list.push({ path: raw[i + 1], status: status[0], mode, added, removed });
    }
    return list;
  }

  async diff(from, to, only = []) {
    return (await this.git(this.bare, ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', from, to, '--', ...only])).toString();
  }

  async subjects(from, to) {
    return (await this.git(this.bare, ['log', '--format=%s', '--no-merges', `${from}..${to}`])).toString().split('\n').filter(Boolean);
  }

  async show(sha, file) {
    const run = await this.exec(this.bare, ['show', `${sha}:${file}`]);
    return run.code ? null : run.stdout.toString();
  }

  /** Moves the live folder forward. Uncommitted files stay as they are. */
  async forwardLive(sha) {
    if ((await this.line(this.live, ['symbolic-ref', '-q', 'HEAD']).catch(() => '')) !== 'refs/heads/main') throw new GitError('The live folder is not on main.');
    await this.git(this.bare, ['update-ref', 'refs/ha/deploy', sha]);
    await this.git(this.live, ['fetch', '-q', '--no-tags', this.bare, '+refs/ha/deploy:refs/ha/deploy']);
    const run = await this.exec(this.live, ['merge', '-q', '--ff-only', sha]);
    if (run.code) throw new InTheWay(run.stderr.trim().slice(-600));
  }

  /**
   * Goes to `sha`, also when git was cut off while doing that before. `missing` are files that
   * somebody had deleted on the server: they stay deleted.
   * @returns {Promise<string>} what to tell the user about edits that were in the way, or ''
   */
  async resetLive(sha, missing = []) {
    const run = await this.exec(this.live, ['cat-file', '-e', `${sha}^{commit}`]);
    if (run.code) {
      await this.git(this.bare, ['update-ref', 'refs/ha/deploy', sha]);
      await this.git(this.live, ['fetch', '-q', '--no-tags', this.bare, '+refs/ha/deploy:refs/ha/deploy']);
    }
    const note = await this.tidy(sha, missing);
    await this.git(this.live, ['reset', '-q', '--keep', sha]);
    for (const file of missing) await rm(path.join(this.live, file), { force: true });
    return note;
  }

  /** Files that going to `sha` would touch, and that somebody deleted on the server. */
  async deleted(sha) {
    const found = [];
    for (const { path: file, status } of await this.changes(await this.takeInLive(), sha)) if (status !== 'A' && !(await this.exists(file))) found.push(file);
    return found;
  }

  exists(file) {
    return lstat(path.join(this.live, file)).then(() => true, () => false);
  }

  /** Which of these files on the server are not as they are in `head`. `changes` start from `head`. */
  async differing(head, changes) {
    const names = (await this.git(this.live, ['diff', '--name-only', '--no-renames', '--no-ext-diff', '-z', head])).toString();
    const edited = new Set(names.split('\0'));
    const found = [];
    for (const { path: file, status } of changes) if (status === 'A' ? await this.exists(file) : edited.has(file)) found.push(file);
    return found;
  }

  /** What a deploy must know about the server's files beforehand, to put them back exactly. */
  async marks(from, to) {
    const changes = await this.changes(from, to);
    const missing = [];
    for (const { path: file, status } of changes) if (status !== 'A' && !(await this.exists(file))) missing.push(file);
    return { dirty: await this.differing(from, changes), missing };
  }

  /** Clears locks that git leaves when it is cut off. */
  async unlock() {
    const dir = await this.line(this.live, ['rev-parse', '--absolute-git-dir']);
    for (const name of ['index.lock', 'HEAD.lock', 'refs/heads/main.lock']) await rm(path.join(dir, name), { force: true });
  }

  /** Whether a file on the server holds something that is in none of these versions, not even in part. */
  async handMade(file, versions) {
    const full = path.join(this.live, file);
    const info = await lstat(full).catch(() => null);
    if (!info) return false;
    if (!info.isFile()) return true;
    const now = await readFile(full);
    for (const version of versions) {
      const { code, stdout } = await this.exec(this.bare, ['show', `${version}:${file}`]);
      if (!code && stdout.subarray(0, now.length).equals(now)) return false;
    }
    return true;
  }

  /**
   * Git moves files first and its own idea of the version last. So if it was cut off on the way
   * to `to`, or cannot go there, this makes every file that differs between the two as it is in
   * the version git says is live. Edits made by hand are never lost: they are copied into
   * .git/claude-saved first, or left where they are with `leave`.
   * @param {string[]} keep files that already were different, so stay as they are
   * @returns {Promise<string>} what to tell the user, or ''
   */
  async tidy(to, keep = [], { leave = false } = {}) {
    const head = await this.takeInLive();
    if (head === to) return '';
    const skip = new Set(keep);
    const changes = (await this.changes(head, to)).filter((c) => !skip.has(c.path));
    const added = new Set(changes.filter((c) => c.status === 'A').map((c) => c.path));
    const edits = [];
    let wrong = await this.differing(head, changes);
    for (const file of wrong) if (await this.handMade(file, [head, to])) edits.push(file);
    if (leave) wrong = wrong.filter((file) => !edits.includes(file));
    const folder = `.git/claude-saved/${new Date().toISOString().slice(0, 19).replaceAll(':', '-')}`;
    if (!leave) {
      for (const file of edits) {
        const copy = path.join(this.live, folder, file);
        await mkdir(path.dirname(copy), { recursive: true });
        await cp(path.join(this.live, file), copy, { recursive: true, verbatimSymlinks: true });
      }
    }
    const each = async (files, ...args) => {
      for (let i = 0; i < files.length; i += 200) await this.git(this.live, ['--literal-pathspecs', ...args, '--', ...files.slice(i, i + 200)]);
    };
    // Git may already have noted new files that are not there.
    await each([...added], 'reset', '-q', head);
    for (const file of wrong.filter((f) => added.has(f))) await rm(path.join(this.live, file), { recursive: true, force: true });
    await each(wrong.filter((f) => !added.has(f)), 'checkout', '-q', head);
    if (leave || !edits.length) return '';
    return `Edits made on the server in the meantime were in the way, so I saved them in ${folder}: ${edits.slice(0, 10).join(', ')}${edits.length > 10 ? ` and ${edits.length - 10} more` : ''}.`;
  }

  async push(sha) {
    const run = await this.exec(this.bare, ['push', '--porcelain', this.remote, `${sha}:refs/heads/main`], { timeout: 45_000 });
    if (run.code) {
      const text = `${run.stdout}${run.stderr}`;
      if (/non-fast-forward|fetch first|\(stale info\)/.test(text)) throw new PushRefused('GitHub has newer changes.');
      throw new Offline(`GitHub did not take the change: ${text.trim().slice(-300)}`);
    }
    await this.git(this.bare, ['update-ref', 'refs/heads/main', sha]);
  }

  /** A new commit on `onto` that reverses `sha` and nothing else. */
  async revert(sha, onto, message) {
    const run = await this.exec(this.bare, ['merge-tree', '--write-tree', `--merge-base=${sha}`, onto, `${sha}^1`]);
    if (run.code === 1) throw new RevertConflict('Later changes overlap this one.');
    if (run.code) throw new GitError(run.stderr.trim());
    return this.line(this.bare, ['commit-tree', run.stdout.toString().split('\n')[0], '-p', onto, '-F', '-'], { input: message });
  }

  /** The version the live folder was on at a moment in time, from git's own log. */
  async headAt(unixTime) {
    const dir = await this.line(this.live, ['rev-parse', '--absolute-git-dir']);
    let log;
    try {
      log = await readFile(path.join(dir, 'logs', 'HEAD'), 'utf8');
    } catch {
      return null;
    }
    let found = null;
    for (const line of log.split('\n')) {
      const match = /^([0-9a-f]{40}) ([0-9a-f]{40}) .*> (\d+) [+-]\d{4}/.exec(line);
      if (!match) continue;
      if (Number(match[3]) <= unixTime) found = match[2];
      else return found ?? (/^0+$/.test(match[1]) ? null : match[1]);
    }
    return found;
  }
}
