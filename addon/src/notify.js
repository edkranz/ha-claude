// Phone notifications, and their buttons.
import { newId } from './store.js';

const PREFIX = 'HA_CLAUDE_';
const plain = (text) => text.replace(/[*_`#>]/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\s+/g, ' ').trim();
const clip = (text, length) => (text.length > length ? `${text.slice(0, length - 1)}…` : text);

export class Notifier {
  /**
   * @param {object} options
   * @param {string|null} options.phone such as notify.mobile_app_my_phone
   * @param {(chat: string) => boolean} options.watching whether that chat is open on a screen now
   */
  constructor({ ha, store, phone, slug, log = () => {} }) {
    Object.assign(this, { ha, store, log });
    // Not the sidebar's own /local_claude: the iPhone app opens every path that starts with /local in the browser.
    this.page = `/app/${slug}`;
    this.service = phone?.replace(/^notify\./, '') || null;
    this.watching = () => false;
    this.answer = async () => false;
  }

  listen() {
    this.ha.on('mobile_app_notification_action', ({ data }) => this.tapped(data.action));
  }

  async tapped(code) {
    if (!code?.startsWith(PREFIX)) return false;
    const codes = this.store.get('codes', {});
    const match = codes[code];
    if (!match) return false;
    this.forget(match.request);
    return this.answer(match.request, match.action);
  }

  /** Every button on this request stops working. */
  forget(request) {
    this.store.set('codes', Object.fromEntries(Object.entries(this.store.get('codes', {})).filter(([, c]) => c.request !== request)));
  }

  async send(chat, title, message, extra = {}) {
    if (!this.service || this.watching(chat.id)) return;
    this.store.set('openNext', chat.id);
    this.store.updateChat(chat.id, { unseen: true });
    try {
      await this.ha.callService('notify', this.service, { title, message, data: { tag: `ha-claude-${chat.id}`, url: this.page, group: 'ha-claude', ...extra } });
    } catch (error) {
      this.log(`Notification: ${error.message}`);
    }
  }

  finished(chat, text) {
    return this.send(chat, clip(chat.title, 60), clip(plain(text), 200));
  }

  needsYou(chat, { id, kind, show }) {
    const code = (action) => {
      const value = `${PREFIX}${action.toUpperCase()}_${newId(24)}`;
      this.store.set('codes', { ...this.store.get('codes', {}), [value]: { request: id, action } });
      return value;
    };
    const button = (action, title) => ({ action: code(action), title, authenticationRequired: true });
    const [message, actions] = {
      deploy: () => [show.restart ? `Restart Home Assistant? ${show.summary}` : `Approve this change? ${show.summary}`, [button('approve', show.restart ? 'Restart now' : 'Approve'), button('discard', show.redo ? 'Leave it out' : show.undoes ? 'Keep it' : 'Discard')]],
      restart: () => [`Restart Home Assistant? ${show.summary}`, [button('approve', 'Restart now'), button('discard', 'Not now')]],
      service: () => [`${show.summary} (${show.name})`, [button('approve', 'Allow once'), button('discard', "Don't allow")]],
      question: () => [show.questions[0].question, []],
    }[kind]();
    return this.send(chat, clip(chat.title, 60), clip(plain(message), 200), actions.length ? { actions } : {});
  }

  clear(id) {
    const chat = this.store.chat(id);
    if (!this.service || !chat?.unseen) return;
    this.store.updateChat(id, { unseen: false });
    this.ha.callService('notify', this.service, { message: 'clear_notification', data: { tag: `ha-claude-${id}` } }).catch(() => {});
  }

  /** Warns before a login from `claude setup-token` runs out after a year. API keys do not. */
  async remindLogin(now = Date.now()) {
    const { tokenSavedAt = '', apiKey = false } = this.store.get('mac') ?? {};
    const saved = Date.parse(tokenSavedAt ?? '');
    if (apiKey || !saved || now - saved < 335 * 86_400_000 || now - this.store.get('reminded', 0) < 7 * 86_400_000 || !this.service) return false;
    this.store.set('reminded', now);
    await this.ha.callService('notify', this.service, {
      title: "Claude's login runs out soon",
      message: 'Run install.sh --login on your computer to save a new one.',
      data: { tag: 'ha-claude-login', url: this.page },
    });
    return true;
  }
}
