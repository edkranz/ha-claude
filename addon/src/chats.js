// Runs the chats: one Claude at a time, everyone else waits their turn.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Blocked } from './deployer.js';
import { SplitError } from './git.js';
import { prompt } from './prompt.js';
import { LauncherError, Unreachable } from './remote.js';
import { newId } from './store.js';

const PHOTO = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };

export class Chats {
  /**
   * @param {object} options
   * @param {(options: object) => import('./claude.js').ClaudeSession} options.newSession
   * @param {(chat: string) => object} options.newServer the `home` tools for a chat
   */
  constructor({ store, mac, repo, deployer, notify, newSession, newServer, version, attachments, idleMinutes = 10, log = () => {} }) {
    Object.assign(this, { store, mac, repo, deployer, notify, newSession, newServer, version, attachments, idleMinutes, log });
    this.queue = store.get('queue', []);
    this.turn = null;
    this.session = null;
    this.macLatest = undefined;
    this.syncing = Promise.resolve();
    this.onDraft = () => {};
    /** Set by main.js, because the two need each other. */
    this.requests = null;
  }

  /** After a start: say what was cut short, and carry on with what was waiting. */
  resume() {
    for (const item of this.queue.filter((i) => i.stopped)) this.stopped(item.chat, item);
    this.queue = this.queue.filter((i) => !i.stopped);
    for (const chat of this.store.chats()) {
      if (chat.status !== 'working') continue;
      const item = this.queue.find((i) => i.chat === chat.id && i.started);
      if (item && !item.delivered) {
        // Claude never saw it, so it simply goes again.
        item.started = false;
        this.store.updateChat(chat.id, { status: 'queued' });
        continue;
      }
      this.queue = this.queue.filter((i) => i !== item);
      this.store.add(chat.id, 'error', { text: 'This was interrupted.', action: 'continue' });
      this.store.updateChat(chat.id, { status: 'interrupted', cut: item ? { text: item.text, photos: item.photos } : null });
    }
    this.saveQueue();
    this.pump();
  }

  saveQueue() {
    this.store.set('queue', this.queue);
  }

  // --- messages ---

  create() {
    return this.store.addChat({ title: 'New chat', status: 'idle', allowed: [], model: this.store.get('model') });
  }

  async savePhoto(chat, type, data) {
    if (!this.store.chat(chat) || !PHOTO[type]) return null;
    const name = `${newId()}.${PHOTO[type]}`;
    await mkdir(path.join(this.attachments, chat), { recursive: true });
    await writeFile(path.join(this.attachments, chat, name), data);
    return name;
  }

  /** @param {string} [key] made by the page, so that sending the same message again does nothing */
  send(id, text, photos = [], key = null) {
    const chat = this.store.chat(id);
    if (!chat || (!text.trim() && !photos.length)) return false;
    if (key && this.store.events(id).some((e) => e.type === 'user' && e.key === key && e.text === text && e.photos.join() === photos.join())) return true;
    this.requests.withdraw(id, 'You sent a message instead');
    this.store.add(id, 'user', { text, photos, ...(key ? { key } : {}) });
    if (chat.title === 'New chat' && text.trim()) this.store.updateChat(id, { title: text.trim().split('\n')[0].slice(0, 60) });
    this.enqueue({ chat: id, text, photos, from: 'user' });
    return true;
  }

  /** The gatekeeper reports something that Claude should act on now. */
  tell(chat, text) {
    if (this.store.chat(chat)) this.enqueue({ chat, text: `[Gatekeeper] ${text}`, from: 'gatekeeper' });
  }

  /** The gatekeeper reports something that can wait for the next message. */
  mention(chat, text) {
    const { mentions = [] } = this.store.chat(chat) ?? {};
    this.store.updateChat(chat, { mentions: [...mentions, text] });
  }

  /** After an interruption, or when the Mac could not be reached. */
  proceed(id) {
    const chat = this.store.chat(id);
    if (!chat || !['interrupted', 'unsent'].includes(chat.status)) return false;
    if (chat.unsent) {
      this.store.updateChat(id, { unsent: null });
      this.enqueue(chat.unsent);
    } else {
      const { text = '', photos = [] } = chat.cut ?? {};
      this.enqueue({ chat: id, text: `[Gatekeeper] You were interrupted. Check what is already done, then carry on.${text ? ` You were working on this message:\n\n${text}` : ''}`, photos, from: 'gatekeeper' });
    }
    return true;
  }

  enqueue(item) {
    this.queue.push(item);
    this.saveQueue();
    if (this.turn?.chat !== item.chat) this.store.updateChat(item.chat, { status: 'queued' }, true);
    this.pump();
  }

  pump() {
    if (this.turn || !this.queue.length) return;
    const item = (this.turn = this.queue[0]);
    item.started = true;
    this.saveQueue();
    clearTimeout(this.idle);
    this.work = this.run(item)
      .catch((error) => {
        this.log(error.stack);
        this.undelivered(item, `Something went wrong: ${error.message}`);
      })
      .then(() => {
        this.queue = this.queue.filter((other) => other !== item);
        this.saveQueue();
        this.turn = null;
        this.onDraft(item.chat, '');
        if (this.queue.length) return this.pump();
        this.idle = setTimeout(() => this.closeSession(), this.idleMinutes * 60_000);
        this.idle.unref();
      });
  }

  fail(item, text, status, action) {
    if (!this.store.chat(item.chat)) return;
    this.store.add(item.chat, 'error', { text, action });
    this.store.updateChat(item.chat, { status });
    this.notify.finished(this.store.chat(item.chat), text);
  }

  /** A message that failed: it is kept if Claude never got it. */
  undelivered(item, why) {
    if (item.delivered) return this.interrupted(item, why);
    this.store.updateChat(item.chat, { unsent: { chat: item.chat, text: item.text, photos: item.photos ?? [], from: item.from } });
    this.fail(item, why, 'unsent', 'retry');
  }

  interrupted(item, why) {
    this.store.updateChat(item.chat, { cut: { text: item.text, photos: item.photos } });
    this.fail(item, why, 'interrupted', 'continue');
  }

  async run(item) {
    const id = item.chat;
    const { unsent } = this.store.chat(id) ?? {};
    if (!this.store.chat(id)) return;
    if (unsent) {
      // Earlier messages that never arrived go along, in order.
      item.earlier = unsent;
      item.text = [unsent.text, item.text].filter(Boolean).join('\n\n');
      item.photos = [...(unsent.photos ?? []), ...(item.photos ?? [])];
      this.store.together(() => {
        this.saveQueue();
        this.store.updateChat(id, { unsent: null });
      });
    }
    this.store.updateChat(id, { status: 'working' }, true);
    if (item.from === 'user') this.requests.withdraw(id, 'You sent a message instead');
    let result;
    let retried = false;
    try {
      for (;;) {
        const { conflicts, path: folder, blocked } = await this.prepare(id);
        if (item.stopped) return this.stopped(id, item);
        const fresh = await this.open(id, folder);
        const { content, noted } = await this.compose(item, { conflicts, blocked, retell: fresh && retried });
        item.noted = noted;
        if (item.stopped) return this.stopped(id, item);
        item.delivered = true;
        this.saveQueue();
        result = await this.session.claude.turn(content);
        if (!result.noSession || retried) break;
        // Claude's memory of this chat is gone from the Mac: start again from our copy.
        retried = true;
        this.closeSession();
        this.store.updateChat(id, { session: null });
      }
    } catch (error) {
      if (error instanceof Unreachable) return this.undelivered(item, error.message);
      throw error;
    }
    const chat = this.store.chat(id);
    if (!chat) return;
    // Notes that came in during the turn are for the next one. If the connection broke, Claude
    // may not have the others either, and hearing them twice does no harm.
    if (!result.lost) this.store.updateChat(id, { mentions: (chat.mentions ?? []).slice(item.noted) });
    if (item.stopped) return this.stopped(id, item);
    if (result.lost) {
      this.closeSession();
      if (result.detail) this.log(`Lost Claude: ${result.detail}`);
    }
    if (!result.ok) return this.interrupted(item, result.error);
    this.store.updateChat(id, { status: 'idle', cut: null });
    this.store.add(id, 'done');
    if (!chat.waiting) this.notify.finished(this.store.chat(id), this.lastText(id));
  }

  stopped(id, { delivered, earlier } = {}) {
    if (!this.store.chat(id)) return;
    this.store.add(id, 'note', { text: 'Stopped.' });
    if (delivered || !earlier) return void this.store.updateChat(id, { status: 'idle' });
    // Only this message was stopped, not the ones that were waiting for the Mac.
    this.store.add(id, 'error', { text: 'Your earlier message is still not sent.', action: 'retry' });
    this.store.updateChat(id, { status: 'unsent', unsent: earlier });
  }

  lastText(id) {
    return this.store.events(id).findLast((e) => e.type === 'text')?.text ?? 'Done.';
  }

  // --- the Mac ---

  async prepare(id) {
    try {
      return await this.sync(id);
    } catch (error) {
      if (!(error instanceof Blocked) && !(error instanceof SplitError)) throw error;
      // Still useful for questions, so carry on from what is live.
      this.store.add(id, 'note', { text: `Changes cannot go live for now. ${error.message}` });
      return { ...(await this.sync(id, await this.repo.takeInLive())), blocked: error.message };
    }
  }

  /** Brings the Mac and this chat's folder up to the latest version. */
  sync(id, version = null) {
    const work = async () => {
      const sha = version ?? (await this.deployer.latest());
      if (this.macLatest === undefined) await this.checkMac();
      if (this.macLatest !== sha) {
        const send = async (have) => this.mac.call(`receive ${sha}`, (await this.repo.bundle(sha, have)) ?? '');
        await send(this.macLatest).catch((error) => {
          if (error instanceof LauncherError && ['git', 'missing'].includes(error.code)) return send(null);
          throw error;
        });
        this.macLatest = sha;
      }
      const chat = this.store.chat(id);
      let { answer } = await this.mac.call(`sync ${id}`);
      if (chat?.dropLater) {
        await this.mac.call(`reset ${id}`);
        this.store.updateChat(id, { dropLater: false });
        ({ answer } = await this.mac.call(`sync ${id}`));
      }
      this.store.updateChat(id, { unsaved: answer.changed.length });
      return answer;
    };
    const run = this.syncing.then(work);
    this.syncing = run.catch((error) => {
      if (error instanceof Unreachable) this.macLatest = undefined;
    });
    return run;
  }

  async checkMac() {
    const { answer } = await this.mac.call('version');
    this.store.set('mac', { claude: answer.claude, tokenSavedAt: answer.tokenSavedAt, apiKey: Boolean(answer.apiKey) });
    if (!answer.claude) throw new Unreachable('Claude Code is not installed on the Mac. Run install.sh.');
    if (answer.claude !== this.version) throw new Unreachable(`The Mac has Claude Code ${answer.claude}, but this add-on needs ${this.version}. Run install.sh.`);
    if (!answer.tokenSavedAt) throw new Unreachable('Claude is not signed in on the Mac. Run install.sh --login.');
    this.macLatest = answer.latest;
    await this.deleteLater();
  }

  async deleteLater() {
    for (const id of this.store.get('deleteLater', [])) {
      await this.mac.call(`delete ${id}`);
      this.store.set('deleteLater', this.store.get('deleteLater', []).filter((other) => other !== id));
    }
  }

  /** Throws away the chat's changes. @returns {Promise<string|null>} the patch file that keeps them */
  async drop(id) {
    try {
      return (await this.mac.call(`reset ${id}`)).answer.patch;
    } catch (error) {
      if (!(error instanceof Unreachable)) throw error;
      this.store.updateChat(id, { dropLater: true });
      return null;
    }
  }

  // --- Claude ---

  /** True if a new process was started. */
  async open(id, folder) {
    const chat = this.store.chat(id);
    if (this.session?.chat === id && !this.session.claude.ended && this.session.model === (chat.model ?? null)) return false;
    this.closeSession();
    await this.checkMac();
    const rules = await this.repo.show(this.macLatest, 'CLAUDE.md');
    const add = (type) => (data) => this.store.chat(id) && this.store.add(id, type, data);
    const claude = this.newSession({
      start: (spawn) => this.mac.claude(id, spawn),
      folder,
      server: this.newServer(id),
      systemPrompt: prompt(rules),
      model: chat.model ?? undefined,
      resume: chat.session ?? undefined,
      on: {
        session: (session) => this.store.updateChat(id, { session }),
        model: (running) => this.store.updateChat(id, { running }),
        draft: (text) => this.onDraft(id, text),
        text: (text) => {
          this.onDraft(id, '');
          add('text')({ text });
        },
        tool: add('tool'),
        toolDone: add('tool_done'),
        status: (text) => add('status')({ text }),
        limit: (info) => this.limit(id, info),
      },
    });
    this.session = { chat: id, claude, model: chat.model ?? null };
    claude.models?.().then((models) => this.store.set('models', models)).catch(() => {});
    return true;
  }

  limit(id, { status, resetsAt }) {
    if (status !== 'rejected') return;
    this.store.add(id, 'note', { text: 'Your Claude plan has reached its limit.', resetsAt: resetsAt ? resetsAt * 1000 : null });
  }

  async compose(item, { conflicts, blocked, retell }) {
    const chat = this.store.chat(item.chat);
    const notes = [...(chat.mentions ?? [])];
    const noted = notes.length;
    if (conflicts.length) notes.push(`Newer changes clash with your unfinished ones. These files have conflict markers to fix: ${conflicts.join(', ')}.`);
    if (blocked) notes.push(`Deploys are blocked for now: ${blocked}`);
    if (retell) notes.push(`Your memory of this chat was lost. Here is what was said:\n${this.transcript(item.chat)}`);
    const text = [...notes.map((n) => `[Gatekeeper] ${n}`), item.text].filter(Boolean).join('\n\n');
    const content = [{ type: 'text', text: text || 'See the attached photo.' }];
    for (const name of item.photos ?? []) {
      const type = Object.keys(PHOTO).find((t) => PHOTO[t] === name.split('.').pop());
      const data = await readFile(path.join(this.attachments, item.chat, path.basename(name))).catch(() => null);
      if (data && type) content.push({ type: 'image', source: { type: 'base64', media_type: type, data: data.toString('base64') } });
    }
    return { content, noted };
  }

  transcript(id) {
    const lines = this.store.events(id).filter((e) => ['user', 'text', 'deploy'].includes(e.type)).map((e) => (e.type === 'user' ? `User: ${e.text}` : e.type === 'text' ? `You: ${e.text}` : `(Deploy "${e.summary}": ${e.state})`));
    return lines.slice(0, -1).join('\n').slice(-12_000);
  }

  closeSession() {
    this.session?.claude.close();
    this.session = null;
  }

  // --- buttons ---

  async stop(id) {
    if (this.turn?.chat === id) {
      this.turn.stopped = true;
      this.saveQueue();
      if (this.session?.chat === id) await this.session.claude.interrupt();
      return true;
    }
    const before = this.queue.length;
    this.queue = this.queue.filter((item) => item.chat !== id);
    this.saveQueue();
    if (this.queue.length === before) return false;
    this.stopped(id);
    return true;
  }

  setModel(id, model) {
    const known = this.store.get('models', []).some((m) => m.value === model);
    if (model && !known) return false;
    this.store.set('model', model || null);
    this.store.updateChat(id, { model: model || null });
    return true;
  }

  async remove(id) {
    if (!this.store.chat(id)) return false;
    if (this.store.requestsWith('running').some((r) => r.chat === id) || this.store.get('plan')?.about?.chat === id) return false;
    this.requests.withdraw(id, 'Chat deleted');
    this.queue = this.queue.filter((item) => item.chat !== id || item === this.turn);
    if (this.turn?.chat === id) {
      await this.stop(id);
      await this.work;
    }
    if (this.session?.chat === id) this.closeSession();
    this.store.removeChat(id);
    await rm(path.join(this.attachments, id), { recursive: true, force: true });
    this.store.set('deleteLater', [...this.store.get('deleteLater', []), id]);
    this.deleteLater().catch((error) => this.log(`Will delete the Mac's half later: ${error.message}`));
    return true;
  }
}
