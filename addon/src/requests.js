// Cards that wait for an answer, and what happens once they are answered.
// Claude can only file a request. The work itself is done here.
import { RevertConflict } from './git.js';

const DIFF_LIMIT = 60_000;
const SERVICE = /^[a-z0-9_]+$/;

/** Services with their own tool, or that Claude may not use at all. */
export function refusedService(domain, service) {
  if (!SERVICE.test(domain) || !SERVICE.test(service)) return 'That is not a service name.';
  if (domain === 'hassio' || domain === 'update') return 'Updates, add-ons and the machine itself are for the user to manage in Home Assistant.';
  if (domain === 'homeassistant' && ['restart', 'stop'].includes(service)) return 'Use the restart tool instead.';
  return null;
}

/** A diff for the page. It says so when it is not all there. */
const shorten = (diff) => (diff.length > DIFF_LIMIT ? `${diff.slice(0, DIFF_LIMIT)}\n … The rest is too long to show here. The list above has every file.` : diff);
const files = (changes) => changes.map(({ path, status, added, removed }) => ({ path, status, added, removed }));

export class Requests {
  /**
   * @param {object} options
   * @param {(chat: string, text: string) => void} options.tell sends Claude a message, starting a turn
   * @param {(chat: string, text: string) => void} options.mention adds a line to Claude's next message
   * @param {(chat: string) => Promise<string|null>} options.drop drops the chat's changes; returns the patch file
   */
  constructor({ store, deployer, ha, notify, tell, mention, drop, log = () => {} }) {
    Object.assign(this, { store, deployer, ha, notify, tell, mention, drop, log });
    deployer.onEnd = (plan, result, recovered) => (plan.about.restartOnly ? this.restarted(plan.about, result) : this.deployed(plan, result, recovered));
  }

  // --- filing ---

  file(chat, kind, show, payload) {
    this.withdraw(chat, 'Replaced by a newer request');
    const request = this.store.addRequest(chat, kind, { show, payload });
    this.store.add(chat, 'card', { request: request.id, kind, ...show });
    this.store.updateChat(chat, { waiting: request.id });
    this.notify.needsYou(this.store.chat(chat), request);
    return request;
  }

  fileDeploy(chat, prepared, { summary, undoes = null, redo = false }) {
    const { plan, changes, diff, alsoFromMain, untested } = prepared;
    return this.file(
      chat,
      'deploy',
      { summary, restart: plan.restart.length > 0, tooling: plan.tooling, files: files(changes), diff: shorten(diff), alsoFromMain, untested, undoes, redo },
      { prepared: { ...prepared, diff: shorten(diff) }, summary, undoes, redo },
    );
  }

  /** @param {string} live the version the restart will load, which the card describes */
  async fileRestart(chat, reason, live) {
    const untested = await this.deployer.restarter.untested(live);
    return this.file(chat, 'restart', { summary: reason, untested }, { reason, live });
  }

  // --- answering ---

  /** The first answer wins; later ones do nothing. @returns {Promise<boolean>} whether this one counted */
  async answer(id, action, { answers } = {}) {
    const request = this.store.request(id);
    if (!request) return false;
    const { chat, kind, payload } = request;
    const allowed = { deploy: ['approve', 'discard'], restart: ['approve', 'discard'], service: ['approve', 'always', 'discard'], question: ['answer'] }[kind];
    if (!allowed.includes(action)) return false;
    if (!this.store.moveRequest(id, 'open', action === 'discard' ? 'discarded' : 'running')) return false;
    this.store.updateChat(chat, { waiting: null });
    this.notify.clear(chat);
    this.notify.forget(id);
    this.update(request, action === 'discard' ? 'discarded' : 'running', answers ? { answers } : {});
    try {
      await this[kind](request, action, payload, answers);
    } catch (error) {
      this.log(`Request ${id}: ${error.stack}`);
      this.store.moveRequest(id, 'running', 'failed');
      this.update(request, 'failed', { message: error.message });
      this.tell(chat, `The request failed: ${error.message}`);
    }
    return true;
  }

  update(request, status, extra = {}) {
    this.store.add(request.chat, 'card_update', { request: request.id, status, ...extra });
  }

  finish(request, ok, extra) {
    this.store.moveRequest(request.id, 'running', ok ? 'done' : 'failed');
    this.update(request, ok ? 'done' : 'failed', extra);
  }

  withdraw(chat, why) {
    const request = this.store.openRequest(chat);
    if (!request || !this.store.moveRequest(request.id, 'open', 'withdrawn')) return false;
    this.store.updateChat(chat, { waiting: null });
    this.notify.clear(chat);
    this.notify.forget(request.id);
    this.update(request, 'withdrawn', { message: why });
    return true;
  }

  async deploy(request, action, { prepared, summary, undoes, redo }) {
    const { chat } = request;
    if (action === 'approve') return void (await this.goLive(chat, prepared, { summary, undoes, redo, request: request.id }));
    if (undoes) return;
    const patch = await this.drop(chat);
    this.mention(chat, `The user discarded the change "${summary}". Your folder is back to the latest version.${patch ? ` The dropped change is saved in ${patch}.` : ''}`);
  }

  async restart(request, action, { reason, live }) {
    if (action === 'discard') return this.mention(request.chat, 'The user decided not to restart Home Assistant.');
    const result = await this.deployer.restartOnly({ restartOnly: true, chat: request.chat, request: request.id }, live);
    // The card did not say what is there now, so ask again with one that does.
    if (result.state === 'moved') await this.fileRestart(request.chat, reason, await this.deployer.repo.takeInLive());
  }

  restarted({ chat, request }, result) {
    const { ok, state, message, wentBackTo, stuck } = result;
    this.store.together(() => {
      this.store.set('plan', null);
      const card = this.store.request(request);
      if (card) this.finish(card, ok, { state, message: state === 'moved' ? 'Something else went live first, so here is a new card.' : message, wentBackTo });
      if (state !== 'moved') this.tell(chat, ok ? `Home Assistant restarted and is healthy. ${message}` : `The restart failed: ${message}.${wentBackTo && !stuck ? ' I went back to the last version that worked, and Home Assistant is running.' : ''}`);
    });
    return '';
  }

  async service(request, action, payload) {
    const { chat } = request;
    const name = `${payload.domain}.${payload.service}`;
    if (action === 'discard') return this.mention(chat, `The user did not allow ${name}.`);
    if (action === 'always') {
      const { allowed = [] } = this.store.chat(chat);
      this.store.updateChat(chat, { allowed: [...new Set([...allowed, name])] });
    }
    const answer = await this.call(payload);
    this.finish(request, true);
    this.tell(chat, `The user allowed ${name}${action === 'always' ? ' for the rest of this chat' : ''}. ${answer}`);
  }

  async question(request, _action, { questions }, answers) {
    const lines = questions.map(({ question }, i) => `${question} → ${[answers?.[i] ?? 'no answer'].flat().join(', ')}`);
    this.finish(request, true);
    this.tell(request.chat, `The user answered:\n${lines.join('\n')}`);
  }

  // --- the work ---

  /** Runs a service. @returns {Promise<string>} what to tell Claude */
  async call({ domain, service, data, target }) {
    const services = await this.ha.ws('get_services');
    const known = services[domain]?.[service];
    if (!known) throw new Error(`There is no service ${domain}.${service}.`);
    const result = await this.ha.callService(domain, service, data ?? {}, target, Boolean(known.response));
    return result?.response ? `It returned: ${JSON.stringify(result.response).slice(0, 8000)}` : 'It worked.';
  }

  /** Puts a prepared change live and adds its card. @returns {Promise<string>} what to tell Claude */
  async goLive(chat, prepared, { summary, undoes = null, redo = false, request = null }) {
    const restart = prepared.plan.restart.length > 0;
    this.store.add(chat, 'status', { text: restart ? 'Restarting Home Assistant' : 'Checking and going live' });
    return (await this.deployer.run(prepared, { chat, request, summary, undoes, redo, restart, files: files(prepared.changes), diff: shorten(prepared.diff) })).text;
  }

  /** Shows how a deploy ended, closes its card and tells Claude, all in one step. */
  async deployed({ new: commit, about }, result, recovered) {
    const { chat, request, ...show } = about;
    const { ok, state, message, wentBackTo = null, stuck = false } = result;
    const { summary, undoes, redo } = show;
    let text;
    if (state === 'busy') text = `Not deployed: ${message}`;
    else if (state === 'moved') text = 'Not deployed: something else went live in the meantime. Call deploy again; your folder will be brought up to date.';
    else if (ok) text = `${redo ? `The user put "${summary}" back` : undoes ? `The user undid "${summary}"` : 'It is live'}${state === 'unsaved' ? ', but GitHub could not be reached. It will be saved there later' : ''}. ${message}`;
    else {
      text = `It did not work, and is not live: ${message}`;
      if (stuck) text += '\nHome Assistant could not be put right automatically. The user has to look at it.';
      else if (show.restart && wentBackTo && !undoes) {
        const patch = await this.drop(chat).catch(() => null);
        text += `\nHome Assistant is running on version ${wentBackTo.slice(0, 7)} again. Your folder is back to the latest version.${patch ? ` The failed change is saved in ${patch}.` : ''}`;
      }
    }
    this.store.together(() => {
      this.store.set('plan', null);
      this.store.add(chat, 'deploy', { commit, state, message, wentBackTo, stuck, ...show });
      if (state === 'unsaved') this.store.set('unsaved', [...this.store.get('unsaved', []), { chat, commit }]);
      const card = request && this.store.request(request);
      if (card) this.finish(card, ok, { shown: true });
      // Without a card, this text is the answer to Claude's own call, unless that call is long gone.
      if (undoes) this.mention(chat, text);
      else if (card || recovered) this.tell(chat, text);
    });
    return text;
  }

  /** Tries again to save the live version to GitHub, and says so when it worked. */
  async savePending() {
    if (!(await this.deployer.savePending())) return;
    for (const { chat, commit } of this.store.get('unsaved', [])) if (this.store.chat(chat)) this.store.add(chat, 'saved', { commit });
    this.store.set('unsaved', null);
  }

  /** Undo (or Redo) from a deploy card. Works without Claude and without GitHub. */
  async undo(chat, commit) {
    const deploy = this.store.events(chat).findLast((e) => e.type === 'deploy' && e.commit === commit && ['live', 'unsaved'].includes(e.state));
    if (!deploy) return false;
    const { summary } = deploy;
    const redo = Boolean(deploy.undoes) && !deploy.redo;
    let prepared;
    try {
      prepared = await this.deployer.prepareUndo(commit, `${redo ? 'Redo' : 'Undo'}: ${summary}`);
    } catch (error) {
      if (!(error instanceof RevertConflict)) throw error;
      const ask = redo ? `Put "${summary}" back, which was undone in ${commit.slice(0, 7)}, but keep the changes made after it.` : `Undo "${summary}" (${commit.slice(0, 7)}), but keep the changes made after it.`;
      this.store.add(chat, 'note', { text: `Later changes overlap this one, so I cannot simply ${redo ? 'put it back' : 'undo it'}.`, ask });
      return true;
    }
    if (!prepared.changes.length) this.store.add(chat, 'note', { text: redo ? 'Nothing to put back: this change is live.' : 'Nothing to undo: this change is no longer live.' });
    else if (prepared.plan.ask) this.fileDeploy(chat, prepared, { summary, undoes: commit, redo });
    else await this.goLive(chat, prepared, { summary, undoes: commit, redo });
    return true;
  }

  /** After the add-on was stopped halfway: finish, report, and close the card. */
  async recover() {
    // Only what was under way before the stop: new approvals may come in meanwhile.
    const cut = this.store.requestsWith('running').map((r) => r.id);
    await this.deployer.recover();
    for (const id of cut) {
      const left = this.store.request(id);
      if (left?.status !== 'running') continue;
      this.finish(left, false, { message: 'This was interrupted, and did not happen.' });
      this.mention(left.chat, 'The last request was interrupted before it was carried out.');
    }
  }
}
