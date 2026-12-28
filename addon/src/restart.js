// Restarts Home Assistant, decides whether it came back properly, and goes
// back to a version that worked if it did not.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { classify } from './classify.js';

const LIMIT = 5 * 60; // seconds
const OUTSIDE_LIMIT = 90;
// The Supervisor refuses a restart while it still waits for the last one, up to 15 minutes.
const PATIENCE = 20 * 60;
// Answers whenever the internet works.
const INTERNET = 'https://api.github.com/zen';
// Without these the chat itself is unreachable.
const NEEDED = ['frontend', 'hassio', 'mobile_app'];

export class Restarter {
  /**
   * @param {object} options
   * @param {number} [options.poll] seconds between checks
   * @param {number} [options.retry] seconds between asking again for a refused restart
   * @param {string[]} [options.needed] parts that must be loaded
   * @param {(url: string) => Promise<number>} [options.visit] HTTP status, or 0
   */
  constructor({ ha, repo, store, log = () => {}, poll = 3, limit = LIMIT, retry = 15, patience = PATIENCE, needed = NEEDED, visit = visitUrl }) {
    Object.assign(this, { ha, repo, store, log, poll, limit, retry, patience, needed, visit });
  }

  /** When Home Assistant last started, from its own marker file. */
  async startedAt() {
    try {
      return JSON.parse(await readFile(path.join(this.repo.live, '.ha_run.lock'), 'utf8')).start_ts ?? 0;
    } catch {
      return 0;
    }
  }

  async state() {
    try {
      const { state, recovery_mode: recovery = false, components = [], external_url: outside = null } = await this.ha.config();
      return { state, recovery, components, outside, started: await this.startedAt() };
    } catch {
      return null;
    }
  }

  fault(now) {
    if (!now) return 'Home Assistant is not answering';
    if (now.recovery) return 'Home Assistant started in recovery mode';
    if (now.state !== 'RUNNING') return 'Home Assistant is still starting';
    const missing = this.needed.filter((part) => !now.components.includes(part));
    return missing.length ? `Home Assistant started without ${missing.join(', ')}` : null;
  }

  /** What works now, to compare with after the restart. */
  async snapshot() {
    const now = await this.state();
    const outside = now?.outside;
    return {
      parts: now ? now.components.filter((c) => !c.includes('.')) : [],
      outside: outside && (await this.visit(outside)) === 200 ? outside : null,
    };
  }

  /** False only if the address stopped working while the internet did not. */
  async worksOutside(address) {
    return (await this.visit(address)) === 200 || !(await this.visit(INTERNET));
  }

  /** Records which version Home Assistant started properly with, whoever restarted it. */
  async noteGoodStart() {
    const now = await this.state();
    const known = this.store.get('lastGood');
    if (!now || this.fault(now) || !now.started || now.started === known?.started) return known;
    const sha = await this.repo.headAt(now.started);
    if (!sha) return known;
    if (now.outside && known?.outside && !(await this.worksOutside(now.outside))) return known;
    await this.repo.takeInLive();
    if (!(await this.repo.has(sha))) return known;
    this.log(`Home Assistant started properly with ${sha.slice(0, 7)}`);
    this.store.set('lastGood', { sha, started: now.started, outside: Boolean(now.outside) && (await this.visit(now.outside)) === 200 });
    return this.store.get('lastGood');
  }

  /** Files at `sha` that have never been through a restart. */
  async untested(sha) {
    const good = this.store.get('lastGood');
    if (!good || good.sha === sha) return [];
    const changes = await this.repo.changes(good.sha, sha);
    const configDiff = await this.repo.diff(good.sha, sha, ['configuration.yaml']);
    return classify(changes, { configDiff }).restart;
  }

  /** Where to go if a restart fails: just before, unless that is untested too. */
  async fallback(old) {
    return (await this.untested(old)).length ? this.store.get('lastGood').sha : old;
  }

  /** Everything to know before a restart: what works now, and where to go if it fails. */
  async ready(old) {
    await this.noteGoodStart().catch((error) => this.log(error.message));
    return { before: await this.snapshot(), target: await this.fallback(old) };
  }

  /** Waits until Home Assistant has started again and works. */
  async wait(before, asked) {
    const start = Date.now();
    const seconds = () => (Date.now() - start) / 1000;
    let fault = 'Home Assistant never restarted';
    let runningSince = null;
    while (seconds() < this.limit) {
      const now = await this.state();
      const restarted = now ? now.started >= asked : (await this.startedAt()) >= asked;
      if (restarted) {
        fault = this.fault(now);
        if (now?.recovery) return { ok: false, message: fault };
        if (!fault) {
          runningSince ??= seconds();
          const notes = [];
          const lost = before.parts.filter((part) => !now.components.includes(part));
          if (lost.length) notes.push(`These did not come back: ${lost.join(', ')}.`);
          if (!before.outside || (await this.visit(before.outside)) === 200) return { ok: true, message: notes.join(' ') };
          if (!(await this.visit(INTERNET))) {
            notes.push('The internet is down, so access from outside was not checked.');
            return { ok: true, message: notes.join(' ') };
          }
          fault = `Home Assistant runs, but ${before.outside} no longer works`;
          if (seconds() - runningSince > Math.min(OUTSIDE_LIMIT, this.limit / 2)) return { ok: false, message: fault };
        }
      }
      await new Promise((r) => setTimeout(r, this.poll * 1000));
    }
    return { ok: false, message: `${fault} after ${Math.round(this.limit / 60)} minutes` };
  }

  /**
   * Restarts with the files already in place. `plan` holds what `ready` returned; `save` adds
   * progress to it, so that `resume` can carry on if the add-on itself is restarted.
   * @returns {Promise<{ok: boolean, message: string, refused?: boolean, wentBackTo?: string, stuck?: boolean}>}
   */
  async restart(plan, save) {
    const asked = Date.now() / 1000;
    save({ step: 'restarting', asked });
    const refused = await this.ha.restart();
    if (refused) {
      // A crash while starting is reported as an error too, so look before believing it.
      const now = await this.state();
      if (now && !this.fault(now) && now.started < asked) return { ok: false, refused: true, message: `Home Assistant would not restart just now: ${refused}` };
    }
    return this.finish({ ...plan, asked }, save);
  }

  /** Waits for a restart that was asked for, and goes back if it does not work out. */
  async finish(plan, save) {
    const first = await this.wait(plan.before, plan.asked);
    if (first.ok) return first;
    this.log(`Restart failed: ${first.message}`);
    return this.back(plan, first.message, save);
  }

  async back(plan, why, save) {
    // Once under way, a file that is not there may be git's doing.
    const missing = plan.step === 'goingBack' ? plan.missing : [...new Set([...(plan.missing ?? []), ...(await this.repo.deleted(plan.target))])];
    const change = { step: 'goingBack', asked: Date.now() / 1000, why, missing };
    save(change);
    return this.goBack({ ...plan, ...change }, save);
  }

  async goBack({ target, before, asked, why: fault, missing }, save) {
    const note = await this.repo.resetLive(target, missing);
    const why = note ? `${fault}\n${note}\n` : fault;
    if (note) save({ why });
    const end = Date.now() + this.patience * 1000;
    while ((await this.ha.restart()) && (await this.startedAt()) < asked && Date.now() < end) await new Promise((r) => setTimeout(r, this.retry * 1000));
    const second = await this.wait(before, asked);
    if (second.ok) return { ok: false, message: why, wentBackTo: target };
    return { ok: false, message: `${why}. Going back to ${target.slice(0, 7)} did not fix it: ${second.message}`, wentBackTo: target, stuck: true };
  }

  /** Carries on after the add-on was restarted in the middle. */
  async resume(plan, save) {
    if (plan.step === 'goingBack') {
      const done = (await this.repo.liveHead()) === plan.target && (await this.startedAt()) >= plan.asked;
      if (!done) return this.back(plan, plan.why, save);
      const second = await this.wait(plan.before, plan.asked);
      return { ok: false, message: plan.why, wentBackTo: plan.target, ...(second.ok ? {} : { stuck: true }) };
    }
    const running = await this.state();
    if (running && !this.fault(running) && running.started < plan.asked) return this.restart(plan, save);
    return this.finish(plan, save);
  }
}

async function visitUrl(url) {
  try {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000), headers: { 'User-Agent': 'curl/8' } });
    await response.body?.cancel();
    return response.status;
  } catch {
    return 0;
  }
}
