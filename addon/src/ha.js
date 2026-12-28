// Talks to Home Assistant (through the Supervisor's proxy) and the Supervisor.
import WebSocket from 'ws';

export class HomeAssistant {
  /**
   * @param {{api: string, socket: string, supervisor: string, token: string, log?: (text: string) => void}} options
   *   api: base of the REST API, such as http://supervisor/core/api
   */
  constructor({ api, socket, supervisor, token, log = () => {} }) {
    Object.assign(this, { api, socket, supervisor, token, log });
    this.next = 1;
    this.waiting = new Map();
    this.subscriptions = [];
    this.connection = null;
    this.stopped = false;
  }

  async rest(method, path, body, { timeout = 60_000, text = false, base = this.api } = {}) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
    const answer = await response.text();
    if (!response.ok) throw Object.assign(new Error(`Home Assistant answered ${response.status}: ${answer.slice(0, 600)}`), { status: response.status, answer });
    return text ? answer : JSON.parse(answer);
  }

  /** One connection, opened when first needed and shared. */
  connect() {
    if (this.connection) return this.connection;
    this.connection = new Promise((resolve, reject) => {
      const ws = new WebSocket(this.socket, { maxPayload: 64 * 1024 * 1024, handshakeTimeout: 10_000 });
      let ready = false;
      let ping;
      let failed = false;
      const fail = (error) => {
        if (failed) return; // an error is followed by a close
        failed = true;
        clearInterval(ping);
        this.connection = null;
        reject(error);
        for (const { reject: no } of this.waiting.values()) no(new Error('The connection to Home Assistant was lost.'));
        this.waiting.clear();
        ws.terminate();
        if (ready && this.subscriptions.length && !this.stopped) this.keepListening();
      };
      ws.on('error', fail);
      ws.on('close', () => fail(new Error('Home Assistant closed the connection.')));
      ws.on('message', (raw) => {
        const message = JSON.parse(raw);
        if (message.type === 'auth_required') ws.send(JSON.stringify({ type: 'auth', access_token: this.token }));
        else if (message.type === 'auth_invalid') fail(new Error(`Home Assistant refused the login: ${message.message}`));
        else if (message.type === 'auth_ok') {
          ready = true;
          let alive = true;
          ws.on('pong', () => (alive = true));
          ping = setInterval(() => {
            if (!alive) return fail(new Error('Home Assistant stopped answering.'));
            alive = false;
            ws.ping();
          }, 30_000);
          ping.unref();
          resolve(ws);
          for (const s of this.subscriptions) this.subscribeOn(ws, s);
        } else if (message.type === 'event') this.subscriptions.find((s) => s.id === message.id)?.listener(message.event);
        else if (message.type === 'result') {
          const waiter = this.waiting.get(message.id);
          this.waiting.delete(message.id);
          if (message.success) waiter?.resolve(message.result);
          else waiter?.reject(new Error(message.error?.message ?? 'Home Assistant reported an error.'));
        }
      });
    });
    return this.connection;
  }

  subscribeOn(ws, subscription) {
    subscription.id = this.next++;
    ws.send(JSON.stringify({ id: subscription.id, type: 'subscribe_events', event_type: subscription.event }));
  }

  keepListening() {
    this.connect().catch(() => {
      if (!this.stopped) setTimeout(() => this.keepListening(), 5000).unref();
    });
  }

  /** Listens for an event type, and keeps listening across restarts. */
  on(event, listener) {
    const subscription = { event, listener };
    this.subscriptions.push(subscription);
    if (this.connection) this.connection.then((ws) => subscription.id || this.subscribeOn(ws, subscription)).catch(() => {});
    else this.keepListening();
  }

  async ws(type, data = {}, timeout = 60_000) {
    const ws = await this.connect();
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`Home Assistant did not answer ${type} in time.`));
      }, timeout);
      const done = (then) => (value) => {
        clearTimeout(timer);
        then(value);
      };
      this.waiting.set(id, { resolve: done(resolve), reject: done(reject) });
      ws.send(JSON.stringify({ ...data, id, type }));
    });
  }

  close() {
    this.stopped = true;
    this.connection?.then((ws) => ws.terminate()).catch(() => {});
  }

  config() {
    return this.rest('GET', '/config', undefined, { timeout: 10_000 });
  }

  callService(domain, service, data = {}, target = undefined, wantResponse = false) {
    return this.ws('call_service', { domain, service, service_data: data, ...(target ? { target } : {}), ...(wantResponse ? { return_response: true } : {}) });
  }

  async checkConfig() {
    const { result, errors, warnings } = await this.rest('POST', '/config/core/check_config', {}, { timeout: 180_000 });
    return { ok: result === 'valid', message: errors ?? '', warnings: warnings ?? '' };
  }

  /** check_config does not read dashboard files, so ask Home Assistant to load each one. */
  async loadDashboard() {
    let file = '';
    try {
      // Dashboards made in the UI are not files, so they cannot be broken from here.
      for (const { mode, filename, url_path } of await this.ws('lovelace/dashboards/list')) {
        if (mode !== 'yaml') continue;
        file = `${filename}: `;
        await this.ws('lovelace/config', { url_path, force: true });
      }
      return { ok: true, message: '' };
    } catch (error) {
      return { ok: false, message: `${file}${error.message}` };
    }
  }

  /**
   * Asks for a restart. The answer is often lost, so callers watch the state as well.
   * @returns {Promise<string|null>} why it was refused, or null
   */
  async restart() {
    try {
      await this.rest('POST', '/core/restart', {}, { base: this.supervisor, timeout: 20_000, text: true });
    } catch (error) {
      this.log(`Restart request: ${error.message}`);
      if (!error.status) return null;
      try {
        return JSON.parse(error.answer).message || error.message;
      } catch {
        return error.message;
      }
    }
    return null;
  }

  async coreLog(lines = 200) {
    return this.rest('GET', `/core/logs?lines=${Math.min(Math.max(lines, 2), 1000)}&no_colors`, undefined, { base: this.supervisor, text: true });
  }
}
