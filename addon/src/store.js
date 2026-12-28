// Everything the gatekeeper remembers, in one SQLite file.
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const LETTERS = 'abcdefghijklmnopqrstuvwxyz0123456789';
export const newId = (length = 12) => Array.from(randomBytes(length), (b) => LETTERS[b % 36]).join('');

export class Store {
  constructor(file = ':memory:') {
    this.listeners = new Set();
    /** Called whenever a chat is added, changed or removed. */
    this.onChats = () => {};
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS chats (id TEXT PRIMARY KEY, at INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, chat TEXT NOT NULL, type TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_chat ON events (chat, seq);
      CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, chat TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    this.statements = new Map();
  }

  sql(text) {
    if (!this.statements.has(text)) this.statements.set(text, this.db.prepare(text));
    return this.statements.get(text);
  }

  close() {
    this.db.close();
  }

  get(key, fallback = null) {
    const row = this.sql('SELECT value FROM kv WHERE key = ?').get(key);
    return row ? JSON.parse(row.value) : fallback;
  }

  set(key, value) {
    if (value === null || value === undefined) this.sql('DELETE FROM kv WHERE key = ?').run(key);
    else this.sql('INSERT INTO kv VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
  }

  /** All of these writes, or none of them. `work` must not wait for anything. */
  together(work) {
    this.db.exec('BEGIN');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // --- chats: {id, title, model, session, status, allowed: [service], unseen}
  chat(id) {
    const row = this.sql('SELECT * FROM chats WHERE id = ?').get(id);
    return row ? { id: row.id, at: row.at, ...JSON.parse(row.data) } : null;
  }

  chats() {
    return this.sql('SELECT * FROM chats ORDER BY at DESC').all().map((row) => ({ id: row.id, at: row.at, ...JSON.parse(row.data) }));
  }

  addChat(data) {
    const id = newId();
    this.sql('INSERT INTO chats VALUES (?, ?, ?)').run(id, Date.now(), JSON.stringify(data));
    this.onChats();
    return this.chat(id);
  }

  updateChat(id, change, touch = false) {
    const chat = this.chat(id);
    if (!chat) return null;
    const { id: _, at, ...data } = { ...chat, ...change };
    this.sql('UPDATE chats SET data = ?, at = ? WHERE id = ?').run(JSON.stringify(data), touch ? Date.now() : at, id);
    this.onChats();
    return this.chat(id);
  }

  removeChat(id) {
    for (const table of ['events', 'requests']) this.sql(`DELETE FROM ${table} WHERE chat = ?`).run(id);
    this.sql('DELETE FROM chats WHERE id = ?').run(id);
    this.onChats();
  }

  // --- events: append-only; `seq` orders them across all chats
  add(chat, type, data = {}) {
    const at = Date.now();
    const { lastInsertRowid } = this.sql('INSERT INTO events (chat, type, at, data) VALUES (?, ?, ?, ?)').run(chat, type, at, JSON.stringify(data));
    const event = { ...data, seq: Number(lastInsertRowid), chat, type, at };
    for (const listener of this.listeners) listener(event);
    return event;
  }

  events(chat, after = 0) {
    return this.sql('SELECT * FROM events WHERE chat = ? AND seq > ? ORDER BY seq').all(chat, after).map(readEvent);
  }

  /** @returns {() => void} stop listening */
  listen(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // --- requests: cards waiting for an answer
  addRequest(chat, kind, data) {
    const id = newId(16);
    this.sql('INSERT INTO requests VALUES (?, ?, ?, ?, ?, ?)').run(id, chat, kind, 'open', Date.now(), JSON.stringify(data));
    return this.request(id);
  }

  request(id) {
    return readRequest(this.sql('SELECT * FROM requests WHERE id = ?').get(id));
  }

  openRequest(chat) {
    return readRequest(this.sql("SELECT * FROM requests WHERE chat = ? AND status = 'open' ORDER BY at DESC").get(chat));
  }

  requestsWith(status) {
    return this.sql('SELECT * FROM requests WHERE status = ? ORDER BY at').all(status).map(readRequest);
  }

  /** Moves a request on, only if it is still in `from`. True for exactly one caller. */
  moveRequest(id, from, to) {
    return this.sql('UPDATE requests SET status = ? WHERE id = ? AND status = ?').run(to, id, from).changes === 1;
  }
}

const readEvent = (row) => ({ ...JSON.parse(row.data), seq: row.seq, chat: row.chat, type: row.type, at: row.at });
const readRequest = (row) => (row ? { ...JSON.parse(row.data), id: row.id, chat: row.chat, kind: row.kind, status: row.status, at: row.at } : null);
