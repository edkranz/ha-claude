// The web server behind the sidebar panel.
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer } from 'ws';

const PAGE = new URL('../public/', import.meta.url).pathname;
const TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', svg: 'image/svg+xml', jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' };
const SAFE = {
  // The page shares its address with Home Assistant, so nothing but our own files may run.
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob: data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-cache',
};
const JSON_LIMIT = 256 * 1024;
const PHOTO_LIMIT = 8 * 1024 * 1024;

class Bad extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * @param {object} options
 * @param {string} options.proxy the only address that may connect
 * @param {() => string|null} options.owner ID of the only Home Assistant user let in
 */
export function createServer({ store, chats, requests, notify, proxy, owner, attachments, log = () => {} }) {
  const clients = new Set();

  /** Null if this caller may come in, or why not. */
  const refused = (request) => {
    if (request.socket.remoteAddress?.replace(/^::ffff:/, '') !== proxy) return 'Only through Home Assistant.';
    const allowed = owner();
    if (!allowed) return 'Still starting. Try again in a moment.';
    if (request.headers['x-remote-user-id'] !== allowed) return 'This chat belongs to someone else in this home.';
    return null;
  };

  const body = async (request, limit) => {
    const parts = [];
    let size = 0;
    for await (const part of request) {
      if ((size += part.length) > limit) throw new Bad(413, 'Too big.');
      parts.push(part);
    }
    return Buffer.concat(parts);
  };

  const string = (value) => (typeof value === 'string' ? value : '');
  const actions = {
    new: () => ({ chat: chats.create().id }),
    send: ({ chat, text, photos, key }) => chats.send(string(chat), string(text).slice(0, 50_000), (Array.isArray(photos) ? photos : []).filter((p) => /^[a-z0-9]{12}\.(jpg|png|webp|gif)$/.test(p)).slice(0, 5), string(key).slice(0, 40) || null),
    stop: ({ chat }) => chats.stop(string(chat)),
    proceed: ({ chat }) => chats.proceed(string(chat)),
    model: ({ chat, model }) => chats.setModel(string(chat), string(model)),
    delete: ({ chat }) => chats.remove(string(chat)),
    // These can take minutes, and report through events, so do not wait.
    answer: ({ request, action, answers }) => {
      requests.answer(string(request), string(action), { answers: Array.isArray(answers) ? answers.slice(0, 4) : undefined }).catch((error) => log(error.stack));
      return true;
    },
    undo: ({ chat, commit }) => {
      requests.undo(string(chat), string(commit)).catch((error) => {
        log(error.stack);
        if (store.chat(chat)) store.add(chat, 'note', { text: `Undo did not work: ${error.message}` });
      });
      return true;
    },
  };

  const handle = async (request, response) => {
    const url = new URL(request.url, 'http://x');
    const name = path.posix.normalize(decodeURIComponent(url.pathname)).replace(/^\/+/, '') || 'index.html';
    const send = (code, type, content) => {
      response.writeHead(code, { ...SAFE, 'Content-Type': type });
      response.end(content);
    };
    if (request.method === 'POST' && name.startsWith('api/')) {
      // A page on another site cannot set this header.
      if (request.headers['x-ha-claude'] !== '1') throw new Bad(403, 'Not from the chat page.');
      const action = name.slice(4);
      if (action === 'photo') {
        const saved = await chats.savePhoto(url.searchParams.get('chat'), request.headers['content-type'], await body(request, PHOTO_LIMIT));
        if (!saved) throw new Bad(400, 'That is not a photo I can use.');
        return send(200, 'application/json', JSON.stringify({ photo: saved }));
      }
      if (!Object.hasOwn(actions, action)) throw new Bad(404, 'Unknown action.');
      let input;
      try {
        input = JSON.parse((await body(request, JSON_LIMIT)).toString() || '{}');
      } catch (error) {
        throw error instanceof Bad ? error : new Bad(400, 'Not valid.');
      }
      const result = await actions[action](input ?? {});
      return send(200, 'application/json', JSON.stringify(typeof result === 'object' ? result : { ok: Boolean(result) }));
    }
    if (request.method !== 'GET') throw new Bad(405, 'Not allowed.');
    const photo = /^photos\/([a-z0-9]{12})\/([a-z0-9]{12}\.(jpg|png|webp|gif))$/.exec(name);
    if (photo) {
      const stream = createReadStream(path.join(attachments, photo[1], photo[2]));
      stream.on('error', () => send(404, 'text/plain', 'Gone.'));
      stream.on('open', () => {
        response.writeHead(200, { ...SAFE, 'Cache-Control': 'private, max-age=31536000, immutable', 'Content-Type': TYPES[photo[3]] });
        stream.pipe(response);
      });
      return;
    }
    if (!/^[a-z-]+\.(html|js|css|svg)$/.test(name)) throw new Bad(404, 'Not found.');
    const content = await readFile(path.join(PAGE, name)).catch(() => {
      throw new Bad(404, 'Not found.');
    });
    send(200, TYPES[name.split('.').pop()], content);
  };

  const server = http.createServer((request, response) => {
    const why = refused(request);
    if (why) {
      response.writeHead(403, { ...SAFE, 'Content-Type': 'text/plain; charset=utf-8' });
      return response.end(why);
    }
    handle(request, response).catch((error) => {
      if (!(error instanceof Bad)) log(error.stack);
      if (response.headersSent) return response.destroy();
      response.writeHead(error.code >= 400 && error.code < 500 ? error.code : 500, { ...SAFE, 'Content-Type': 'text/plain; charset=utf-8' });
      response.end(error instanceof Bad ? error.message : 'Something went wrong.');
    });
  });

  // --- live updates ---

  const sockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  server.on('upgrade', (request, socket, head) => {
    const origin = request.headers.origin;
    const host = request.headers['x-forwarded-host'] ?? request.headers.host;
    const foreign = origin && host && new URL(origin).host !== host.split(',')[0].trim();
    if (refused(request) || foreign || new URL(request.url, 'http://x').pathname !== '/events') return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    sockets.handleUpgrade(request, socket, head, (ws) => join(ws));
  });

  const summary = () => ({
    type: 'state',
    chats: store.chats().map(({ id, at, title, status, waiting, unseen, model, running, unsaved }) => ({ id, at, title, status, waiting: Boolean(waiting), unseen: Boolean(unseen), model: model ?? null, running: running ?? null, unsaved: unsaved ?? 0 })),
    models: store.get('models', []),
    open: store.get('openNext'),
  });
  const tell = (client, message) => client.ws.readyState === 1 && client.ws.send(JSON.stringify(message));

  const join = (ws) => {
    const client = { ws, chat: null, visible: false, alive: true };
    clients.add(client);
    tell(client, summary());
    ws.on('pong', () => (client.alive = true));
    ws.on('close', () => clients.delete(client));
    ws.on('error', () => ws.terminate());
    ws.on('message', (raw) => {
      let message;
      try {
        message = JSON.parse(raw);
      } catch {
        return;
      }
      if (message.type === 'visible') client.visible = message.visible === true;
      if (message.type === 'watch') {
        client.chat = string(message.chat);
        client.visible = message.visible === true;
        // Nothing can slip in between these two lines, so no event is missed or doubled.
        for (const event of store.events(client.chat, Number(message.after) || 0)) tell(client, { type: 'event', event });
        tell(client, { type: 'ready', chat: client.chat, draft: drafts.get(client.chat) ?? '' });
      }
      if (client.visible && client.chat) {
        notify.clear(client.chat);
        if (store.get('openNext') === client.chat) store.set('openNext', null);
      }
    });
  };

  const drafts = new Map();
  store.listen((event) => {
    for (const client of clients) if (client.chat === event.chat) tell(client, { type: 'event', event });
  });
  chats.onDraft = (chat, text) => {
    if (text) drafts.set(chat, text);
    else if (!drafts.delete(chat)) return;
    for (const client of clients) if (client.chat === chat) tell(client, { type: 'draft', chat, text });
  };
  let planned = false;
  store.onChats = () => {
    if (planned) return;
    planned = true;
    setImmediate(() => {
      planned = false;
      const state = summary();
      for (const client of clients) tell(client, state);
    });
  };
  notify.watching = (chat) => [...clients].some((c) => c.visible && c.chat === chat);

  const beat = setInterval(() => {
    for (const client of clients) {
      if (!client.alive) client.ws.terminate();
      client.alive = false;
      client.ws.ping();
    }
  }, 20_000);
  beat.unref();
  server.on('close', () => {
    clearInterval(beat);
    for (const { ws } of clients) ws.terminate();
  });
  return server;
}
