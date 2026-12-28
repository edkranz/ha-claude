// Puts a change live, checks it, and goes back if it does not work.
import { classify } from './classify.js';
import { InTheWay, Offline, PushRefused } from './git.js';
import { Locked } from './lock.js';

export class Blocked extends Error {}

export class Deployer {
  constructor({ repo, ha, store, lock, restarter, log = () => {} }) {
    Object.assign(this, { repo, ha, store, lock, restarter, log });
    this.queue = Promise.resolve();
    /**
     * Reports how a deploy or restart ended, and forgets the plan in the same step, so that a
     * stop at any moment neither loses the report nor makes it twice.
     * @type {(plan: {new?: string, about: object}, result: object, recovered?: boolean) => Promise<string>}
     */
    this.onEnd = async () => '';
  }

  /** One deploy or restart at a time inside the add-on; the lock covers deploy.sh. */
  exclusive(work) {
    const run = this.queue.then(work);
    this.queue = run.catch(() => {});
    return run;
  }

  async fetchMain() {
    try {
      await this.repo.fetchMain();
      return true;
    } catch (error) {
      if (!(error instanceof Offline)) throw error;
      this.log(error.message);
      return false;
    }
  }

  /** The version new work starts from. Waits for a running deploy, which may yet go back. */
  latest() {
    return this.exclusive(() => this.newest());
  }

  /** Throws Blocked if a person has to sort it out. */
  async newest() {
    await this.fetchMain();
    const live = await this.repo.takeInLive();
    const main = await this.repo.main();
    const ours = this.store.get('ours');
    const known = main === null || (await this.repo.contains(main, live)) || (ours && (await this.repo.has(ours)) && (await this.repo.contains(ours, live)));
    if (!known) throw new Blocked('The server has changes that are not on GitHub and that I did not make. Sort that out from the Mac first.');
    return this.repo.latest();
  }

  /** @returns {Promise<{moved: true} | {commit: string, from: string, changes: object[], diff: string, plan: object, alsoFromMain: string[]}>} */
  async prepare(commit) {
    await this.latest();
    const from = await this.repo.liveHead();
    const main = await this.repo.main();
    if (!(await this.upToDate(commit, from, main))) return { moved: true };
    const changes = await this.repo.changes(from, commit);
    const configDiff = await this.repo.diff(from, commit, ['configuration.yaml']);
    const same = new Set();
    if (main) {
      const differs = new Set((await this.repo.changes(main, commit)).map((c) => c.path));
      for (const { path } of changes) if (!differs.has(path)) same.add(path);
    }
    const plan = classify(changes, { configDiff, onMain: (file) => same.has(file) });
    const alsoFromMain = main && !(await this.repo.contains(from, main)) ? await this.repo.subjects(from, main) : [];
    const untested = plan.restart.length ? await this.restarter.untested(from) : [];
    return { commit, from, changes, diff: await this.repo.diff(from, commit), plan, alsoFromMain, untested };
  }

  async upToDate(commit, live, main) {
    return (await this.repo.contains(commit, live)) && (!main || (await this.repo.contains(commit, main)));
  }

  /** A prepared deploy that reverses `sha` and keeps everything after it. */
  async prepareUndo(sha, message) {
    return this.prepare(await this.repo.revert(sha, await this.latest(), message));
  }

  /** Runs `work` while holding the lock shared with deploy.sh. */
  async locked(work) {
    try {
      await this.lock.take();
    } catch (error) {
      if (error instanceof Locked) return { ok: false, state: 'busy', message: error.message };
      throw error;
    }
    try {
      return await work();
    } catch (error) {
      const plan = this.store.get('plan');
      if (!plan) throw error;
      this.log(`Unexpected: ${error.stack}`);
      return await this.pickUp(plan);
    } finally {
      await this.lock.release();
    }
  }

  async close(plan, result, recovered = false) {
    const text = await this.onEnd(plan, result, recovered);
    this.store.set('plan', null);
    if (result.ok) await this.restarter.noteGoodStart().catch((error) => this.log(error.message));
    return { ...result, text };
  }

  /**
   * @param {object} about what `onEnd` needs to report it
   * @returns {Promise<{ok: boolean, state: 'live'|'unsaved'|'failed'|'moved'|'busy', message: string, text: string, wentBackTo?: string, stuck?: boolean}>}
   */
  run(prepared, about = {}) {
    return this.exclusive(async () => {
      await this.unfinished();
      return this.close({ new: prepared.commit, about }, await this.locked(() => this.steps(prepared, about)));
    });
  }

  save = (change) => this.store.set('plan', { ...this.store.get('plan'), ...change });

  async steps({ commit, from, plan: { reloads, restart, refuse } }, about) {
    if (refuse.length) return { ok: false, state: 'failed', message: refuse.join('; ') };
    await this.fetchMain();
    const live = await this.repo.liveHead();
    if (live !== from || !(await this.upToDate(commit, live, await this.repo.main()))) return { ok: false, state: 'moved', message: 'Something else changed in the meantime.' };
    const running = await this.ha.config().catch(() => null);
    if (running?.state !== 'RUNNING') return { ok: false, state: 'busy', message: 'Home Assistant is not ready. Try again in a minute.' };

    const plan = { old: from, new: commit, step: 'files', restart: restart.length > 0, reloads, about, ...(await this.repo.marks(from, commit)), ...(restart.length ? await this.restarter.ready(from) : {}) };
    this.store.set('plan', plan);
    try {
      await this.repo.forwardLive(commit);
    } catch (error) {
      if ((await this.repo.liveHead()) === commit) return this.goBack(plan, error.message);
      await this.repo.tidy(commit, plan.dirty, { leave: true });
      return { ok: false, state: 'failed', message: error instanceof InTheWay ? `A file on the server that is not in git is in the way: ${error.message}` : error.message };
    }
    const warnings = [];
    let fault = await this.check(warnings);
    if (!fault) {
      this.save({ step: 'checked' });
      if (plan.restart) {
        const result = await this.restarter.restart(plan, this.save);
        return this.afterRestart(plan, { ...result, message: [result.message, ...warnings].filter(Boolean).join(' ') });
      }
      fault = await this.reload(reloads);
    }
    if (fault) return this.goBack(plan, fault);
    return this.settle(commit, { ok: true, message: warnings.join(' ') });
  }

  /** @returns {Promise<string|null>} what is wrong, if anything */
  async check(warnings = []) {
    try {
      const config = await this.ha.checkConfig();
      if (!config.ok) return `The config check failed: ${config.message}`;
      if (config.warnings) warnings.push(`Config warnings: ${config.warnings.slice(0, 1500)}`);
      const dashboard = await this.ha.loadDashboard();
      if (!dashboard.ok) return `The dashboard did not load: ${dashboard.message}`;
      return null;
    } catch (error) {
      return `The check did not run: ${error.message}`;
    }
  }

  async reload(services) {
    for (const service of services) {
      try {
        await this.ha.callService(...service.split('.'));
      } catch (error) {
        return `${service} failed: ${error.message}`;
      }
    }
    return null;
  }

  /** Puts the old files back when Home Assistant has not started with the new ones. */
  async goBack({ old, reloads, step, missing: before = [] }, why) {
    try {
      const missing = step === 'filesBack' ? before : [...new Set([...before, ...(await this.repo.deleted(old))])];
      this.save({ step: 'filesBack', why, missing });
      const note = await this.repo.resetLive(old, missing);
      if (note) this.save({ why: (why = `${why}\n${note}`) });
    } catch (error) {
      return this.ended({ ok: false, state: 'failed', stuck: true, message: `${why}\nGoing back also failed: ${error.message}. Do not restart Home Assistant until this is fixed.` });
    }
    const again = (await this.check()) ?? (await this.reload(reloads));
    return this.ended({ ok: false, state: 'failed', message: again ? `${why}\nThe old files are back, but: ${again}` : why, wentBackTo: old });
  }

  /** From here only the report is left. */
  ended(result) {
    this.save({ step: 'ended', result });
    return result;
  }

  async settle(commit, result) {
    if (!result.ok) return this.ended({ state: 'failed', ...result });
    this.save({ step: 'passed' });
    this.store.set('ours', commit);
    const saved = await this.pushLive(commit);
    return this.ended({ ok: true, state: saved ? 'live' : 'unsaved', message: result.message });
  }

  async afterRestart(plan, result) {
    if (plan.only) return this.ended({ state: result.ok ? 'live' : result.refused ? 'busy' : 'failed', ...result });
    if (result.refused) return this.goBack(plan, result.message);
    return this.settle(plan.new, result);
  }

  async pushLive(commit) {
    try {
      await this.repo.push(commit);
      return true;
    } catch (error) {
      if (!(error instanceof Offline) && !(error instanceof PushRefused)) throw error;
      this.log(error.message);
      return false;
    }
  }

  /** Tries again to save the live version to GitHub. True when nothing is left to save. */
  savePending() {
    return this.exclusive(async () => {
      const live = await this.repo.takeInLive();
      const main = await this.repo.main();
      if (main && (await this.repo.contains(main, live))) return true;
      if (this.store.get('ours') !== live || !(await this.fetchMain())) return false;
      const now = await this.repo.main();
      if (await this.repo.contains(now, live)) return true;
      return (await this.repo.contains(live, now)) ? this.pushLive(live) : false;
    });
  }

  /** Notes a good start, but never in the middle of a deploy, when it is not proven yet. */
  noteGoodStart() {
    return this.exclusive(() => this.restarter.noteGoodStart());
  }

  /**
   * A restart with nothing to deploy, protected the same way.
   * @param {string} [expected] the version the user was shown; nothing happens if it has changed
   */
  restartOnly(about = {}, expected = null) {
    return this.exclusive(async () => {
      await this.unfinished();
      const result = await this.locked(async () => {
        const live = await this.repo.takeInLive();
        if (expected && live !== expected) return { ok: false, state: 'moved', message: 'Something else changed in the meantime.' };
        const fault = await this.check();
        if (fault) return { ok: false, state: 'failed', message: `Not restarted. ${fault}` };
        const plan = { old: live, new: live, step: 'checked', restart: true, only: true, reloads: [], about, ...(await this.restarter.ready(live)) };
        this.store.set('plan', plan);
        return this.afterRestart(plan, await this.restarter.restart(plan, this.save));
      });
      return this.close({ about }, result);
    });
  }

  /** Finishes or reverses whatever was under way when the add-on stopped. */
  recover() {
    return this.exclusive(() => this.unfinished());
  }

  /** Nothing new may start before this, so a plan in the store always belongs to what is running now. */
  async unfinished() {
    let plan = this.store.get('plan');
    if (!plan) return null;
    this.log(`Picking up an unfinished deploy (${plan.step})`);
    while (plan.step !== 'ended') {
      await this.locked(() => this.pickUp(this.store.get('plan')));
      plan = this.store.get('plan');
      if (plan.step !== 'ended') await new Promise((r) => setTimeout(r, 5000)); // deploy.sh has the lock
    }
    try {
      return await this.close(plan, plan.result, true);
    } catch (error) {
      // One lost report is better than never deploying again.
      this.log(`Could not report how a deploy ended: ${error.stack}`);
      this.store.set('plan', null);
      return plan.result;
    }
  }

  /** Works out from the plan, git and Home Assistant what is left to do, and does it. */
  async pickUp(plan) {
    if (plan.step === 'ended') return plan.result;
    await this.repo.unlock();
    const live = await this.repo.takeInLive();
    // After a power cut, Home Assistant has started with whatever was in the folder.
    // Git's log has whole seconds, and a start is never within one second of a deploy.
    const loadedNew = plan.restart && !plan.only && (await this.repo.headAt((await this.restarter.startedAt()) - 1)) === plan.new;
    if (plan.step === 'goingBack' && [plan.target, plan.old, plan.new].includes(live)) return this.ended({ state: 'failed', ...(await this.restarter.resume(plan, this.save)) });
    if (plan.step === 'filesBack' && (live === plan.old || live === plan.new)) {
      if (loadedNew) return this.ended({ state: 'failed', ...(await this.restarter.back(plan, plan.why, this.save)) });
      return this.goBack(plan, plan.why);
    }
    if (live !== plan.new) {
      if ((await this.repo.contains(live, plan.new)) && (await this.onMain(plan.new))) return this.ended({ ok: true, state: 'live', message: '' });
      const note = plan.step === 'files' && live === plan.old ? await this.repo.tidy(plan.new, plan.dirty) : '';
      return this.ended({ ok: false, state: 'failed', message: ['It was interrupted before it went live.', note].filter(Boolean).join(' ') });
    }
    if (plan.step === 'restarting') return this.afterRestart(plan, await this.restarter.resume(plan, this.save));
    if (plan.step === 'passed' || (!plan.only && (await this.onMain(plan.new)))) return this.settle(plan.new, { ok: true, message: '' });
    if (plan.only) return this.ended({ ok: false, state: 'failed', message: 'It was interrupted before the restart.' });
    if (loadedNew) {
      const started = { ...plan, asked: await this.restarter.startedAt() };
      let result = await this.restarter.finish(started, this.save);
      // The check may not have run yet, and a start alone does not prove everything.
      const fault = result.ok && plan.step === 'files' ? await this.check() : null;
      if (fault) result = await this.restarter.back(started, fault, this.save);
      return this.afterRestart(plan, result);
    }
    return this.goBack(plan, 'It was interrupted before it was finished.');
  }

  async onMain(sha) {
    await this.fetchMain();
    const main = await this.repo.main();
    return Boolean(main) && this.repo.contains(main, sha);
  }
}
