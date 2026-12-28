import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, test } from 'node:test';
import WebSocket from 'ws';
import { home, until } from './app-setup.js';

async function serve(t, options) {
  const h = await home(t, options);
  await new Promise((r) => h.app.server.listen(0, '127.0.0.1', r));
  t.after(() => h.app.server.close());
  const { port } = h.app.server.address();
  const ask = (path, { method = 'GET', headers = {}, body, user = 'owner-id' } = {}) =>
    new Promise((resolve, reject) => {
      const request = http.request({ port, host: '127.0.0.1', path, method, headers: { ...(user ? { 'X-Remote-User-Id': user } : {}), ...headers } }, async (response) => {
        const parts = [];
        for await (const p of response) parts.push(p);
        resolve({ code: response.statusCode, headers: response.headers, text: Buffer.concat(parts).toString() });
      });
      request.on('error', reject);
      request.end(body);
    });
  const post = (name, data, headers = { 'X-HA-Claude': '1' }) => ask(`/api/${name}`, { method: 'POST', headers, body: JSON.stringify(data) });
  const socket = async (headers = { 'X-Remote-User-Id': 'owner-id' }) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/events`, { headers });
    const got = [];
    ws.on('message', (m) => got.push(JSON.parse(m)));
    await new Promise((resolve, reject) => ws.on('open', resolve).on('error', reject));
    t.after(() => ws.terminate());
    return { ws, got, send: (m) => ws.send(JSON.stringify(m)), events: () => got.filter((m) => m.type === 'event').map((m) => m.event) };
  };
  return { ...h, ask, post, socket };
}

describe('the web server', { concurrency: 6 }, () => {
  test('lets in only the owner, through Home Assistant', async (t) => {
    const s = await serve(t);
    assert.equal((await s.ask('/')).code, 200);
    assert.equal((await s.ask('/', { user: null })).code, 403);
    assert.equal((await s.ask('/', { user: 'guest' })).code, 403);
    await assert.rejects(s.socket({}));
    await assert.rejects(s.socket({ 'X-Remote-User-Id': 'guest' }));
    await assert.rejects(s.socket({ 'X-Remote-User-Id': 'owner-id', Origin: 'https://evil.test' }));
  });

  test('refuses its own machine: only the proxy address counts', async (t) => {
    const h = await home(t);
    const { createServer } = await import('../src/http.js');
    const server = createServer({ ...h.app, store: h.store, proxy: '172.30.32.2', owner: () => 'owner-id', attachments: '/nope' });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => server.close());
    const response = await fetch(`http://127.0.0.1:${server.address().port}/`, { headers: { 'X-Remote-User-Id': 'owner-id', 'X-Forwarded-For': '172.30.32.2' } });
    assert.equal(response.status, 403);
  });

  test('actions need the page header; files stay inside the page folder', async (t) => {
    const s = await serve(t);
    assert.equal((await s.post('new', {}, {})).code, 403);
    assert.equal((await s.ask('/api/new')).code, 404);
    assert.equal((await s.post('toString', {})).code, 404);
    for (const path of ['/../src/main.js', '/..%2fpackage.json', '/%2e%2e/package.json', '/photos/abc123abc123/..%2f..%2fchats.sqlite', '/nope.js']) assert.equal((await s.ask(path)).code, 404, path);
    const page = await s.ask('/');
    assert.match(page.headers['content-security-policy'], /default-src 'none'; script-src 'self'/);
    assert.equal((await s.ask('/api/send', { method: 'POST', headers: { 'X-HA-Claude': '1' }, body: '{' })).code, 400);
    assert.equal((await s.ask('/api/send', { method: 'POST', headers: { 'X-HA-Claude': '1' }, body: 'x'.repeat(300_000) })).code, 413);
  });

  test('reconnecting in the middle of an answer loses and doubles nothing', async (t) => {
    let next;
    const step = () => new Promise((r) => (next = r));
    const s = await serve(t, {
      script: async ({ on }) => {
        on.text('First.');
        on.draft('Sec');
        await step();
        on.draft('Second');
        on.text('Second.');
        await step();
        on.text('Third.');
      },
    });
    const { chat } = JSON.parse((await s.post('new', {})).text);
    const one = await s.socket();
    one.send({ type: 'watch', chat, after: 0, visible: true });
    await until(() => one.got.some((m) => m.type === 'ready'));
    await s.post('send', { chat, text: 'Go' });
    await until(() => one.got.some((m) => m.type === 'draft' && m.text === 'Sec'));
    const seen = one.events();
    one.ws.terminate();
    const two = await s.socket();
    two.send({ type: 'watch', chat, after: seen.at(-1).seq, visible: true });
    await until(() => two.got.some((m) => m.type === 'ready'));
    assert.equal(two.got.find((m) => m.type === 'ready').draft, 'Sec', 'the unfinished text is there at once');
    next();
    await until(() => two.events().some((e) => e.text === 'Second.'));
    next();
    await s.idle(chat);
    await until(() => two.events().some((e) => e.type === 'done'));
    const all = [...seen, ...two.events()];
    assert.deepEqual(all.filter((e) => e.type === 'text').map((e) => e.text), ['First.', 'Second.', 'Third.']);
    assert.deepEqual(all.map((e) => e.seq), [...new Set(all.map((e) => e.seq))].sort((a, b) => a - b));
    assert.equal(s.ha.sent.length, 0, 'the chat was open, so no notification');
  });

  test('photos go in and come back', async (t) => {
    const s = await serve(t);
    const { chat } = JSON.parse((await s.post('new', {})).text);
    const headers = { 'X-HA-Claude': '1', 'Content-Type': 'image/png' };
    const { photo } = JSON.parse((await s.ask(`/api/photo?chat=${chat}`, { method: 'POST', headers, body: 'pixels' })).text);
    const back = await s.ask(`/photos/${chat}/${photo}`);
    assert.deepEqual([back.code, back.text, back.headers['content-type']], [200, 'pixels', 'image/png']);
    assert.equal((await s.ask(`/api/photo?chat=${chat}`, { method: 'POST', headers: { ...headers, 'Content-Type': 'image/svg+xml' }, body: '<svg/>' })).code, 400);
    assert.equal((await s.ask(`/photos/${chat}/zzzzzzzzzzzz.png`)).code, 404);
  });
});
