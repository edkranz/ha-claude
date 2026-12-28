// Failures that an independent review found in chats and cards. Each of these went wrong once.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { home, until } from './app-setup.js';

const put = (h, chat, file, text) => writeFileSync(`${h.root}/chats/${chat}/${file}`, text);
/** A chat with its folder ready, and Claude's tools for it. */
async function chatWith(h) {
  const { id } = h.app.chats.create();
  await h.app.chats.sync(id);
  return { id, tools: h.tools(id) };
}
const last = (h, chat, type) => h.events(chat, type).at(-1);
const status = (h, chat) => h.store.chat(chat).status;

describe('chats, after the review', { concurrency: 6 }, () => {
  test('two approvals close together keep their own results', async (t) => {
    const h = await home(t);
    const a = await chatWith(h);
    const b = await chatWith(h);
    put(h, a.id, 'configuration.yaml', 'default_config:\na: 1\n');
    await a.tools.deploy({ summary: 'Change A' });
    put(h, b.id, 'CLAUDE.md', '# Rules B\n');
    await b.tools.deploy({ summary: 'Change B' });
    await Promise.all([a, b].map((c) => h.app.requests.answer(last(h, c.id, 'card').request, 'approve')));
    assert.deepEqual([last(h, a.id, 'deploy').summary, last(h, a.id, 'deploy').state], ['Change A', 'live']);
    assert.deepEqual([last(h, b.id, 'deploy').summary, last(h, b.id, 'deploy').state], ['Change B', 'moved'], 'B was made before A went live');
    assert.equal(h.events(b.id, 'deploy').length, 1);
  });

  test('a card approved while the last stop is being cleared up still counts', async (t) => {
    const h = await home(t);
    const a = await chatWith(h);
    const old = h.store.addRequest(a.id, 'service', { show: {}, payload: {} });
    h.store.moveRequest(old.id, 'open', 'running');
    put(h, a.id, 'CLAUDE.md', '# New\n');
    await a.tools.deploy({ summary: 'New rules' });
    const recovering = h.app.requests.recover();
    await Promise.all([recovering, h.app.requests.answer(last(h, a.id, 'card').request, 'approve')]);
    assert.equal(h.store.request(old.id).status, 'failed');
    assert.equal(h.store.request(last(h, a.id, 'card').request).status, 'done');
    assert.equal(last(h, a.id, 'deploy').state, 'live');
  });

  test('a stop right after success still reports it, once', async (t) => {
    const h = await home(t);
    const a = await chatWith(h);
    put(h, a.id, 'automations.yaml', '- id: two\n');
    const { onEnd } = h.app.deployer;
    let stop;
    const stopped = new Promise((r) => (stop = r));
    h.app.deployer.onEnd = () => (stop(), new Promise(() => {}));
    a.tools.deploy({ summary: 'Two' });
    await stopped;
    assert.equal(h.store.get('plan').step, 'ended');
    h.app.deployer.onEnd = onEnd;
    h.app.deployer.queue = Promise.resolve(); // a new add-on
    await h.app.requests.recover();
    await h.app.requests.recover();
    assert.deepEqual(h.events(a.id, 'deploy').map((e) => e.state), ['live']);
    assert.match(h.store.get('queue', []).concat(h.app.chats.turn ?? []).map((i) => i.text).join(), /It is live/);
  });

  test('a message Claude never got goes again by itself after a restart of the add-on', async (t) => {
    const h = await home(t);
    const { id } = h.app.chats.create();
    h.app.chats.prepare = () => new Promise(() => {});
    h.app.chats.send(id, 'Make it blue');
    await until(() => status(h, id) === 'working');
    const again = await home(t, { store: h.store, from: h });
    again.app.chats.resume();
    await again.idle(id);
    assert.match(again.sessions[0].turns[0], /Make it blue/);
    assert.equal(again.events(id, 'error').length, 0);
  });

  test('Continue repeats what was asked', async (t) => {
    const h = await home(t, { script: async () => new Promise(() => {}) });
    const { id } = h.app.chats.create();
    h.app.chats.send(id, 'Make it green');
    await until(() => h.sessions[0]?.turns.length);
    const again = await home(t, { store: h.store, from: h });
    again.app.chats.resume();
    assert.equal(status(again, id), 'interrupted');
    again.app.chats.proceed(id);
    await again.idle(id);
    assert.match(again.sessions[0].turns[0], /You were interrupted.*\n\nMake it green/s);
  });

  test('messages sent while the Mac is off arrive together, and only once', async (t) => {
    const h = await home(t);
    const { id } = h.app.chats.create();
    h.link.down = true;
    for (const text of ['one', 'two']) {
      h.app.chats.send(id, text);
      await h.idle(id);
      assert.equal(status(h, id), 'unsent');
    }
    h.link.down = false;
    h.app.chats.send(id, 'three');
    await h.idle(id);
    assert.deepEqual(h.sessions[0].turns, ['one\n\ntwo\n\nthree']);
    h.app.chats.send(id, 'four');
    await h.idle(id);
    assert.equal(h.sessions[0].turns[1], 'four');
  });

  test('something that goes wrong before Claude is reached keeps the message', async (t) => {
    const h = await home(t);
    const { id } = h.app.chats.create();
    const { prepare } = h.app.chats;
    h.app.chats.prepare = async () => {
      throw new Error('git is unwell');
    };
    h.app.chats.send(id, 'Make it red');
    await h.idle(id);
    assert.equal(last(h, id, 'error').action, 'retry');
    h.app.chats.prepare = prepare;
    h.app.chats.proceed(id);
    await h.idle(id);
    assert.deepEqual(h.sessions[0].turns, ['Make it red']);
  });

  test('a note that arrives during a turn is there for the next one', async (t) => {
    let h;
    h = await home(t, { script: async ({ text }) => {
      if (text === 'first') h.app.chats.mention(h.app.chats.turn.chat, 'The user dropped it.');
    } });
    const { id } = h.app.chats.create();
    for (const text of ['first', 'second', 'third']) {
      h.app.chats.send(id, text);
      await h.idle(id);
    }
    assert.deepEqual(h.sessions[0].turns, ['first', '[Gatekeeper] The user dropped it.\n\nsecond', 'third']);
  });

  test('Redo is called Redo', async (t) => {
    const h = await home(t);
    const a = await chatWith(h);
    put(h, a.id, 'automations.yaml', '- id: two\n');
    await a.tools.deploy({ summary: 'Two' });
    await h.app.requests.undo(a.id, last(h, a.id, 'deploy').commit);
    assert.deepEqual([last(h, a.id, 'deploy').redo, h.read('live', 'automations.yaml')], [false, '- id: one\n']);
    await h.app.requests.undo(a.id, last(h, a.id, 'deploy').commit);
    assert.deepEqual([last(h, a.id, 'deploy').redo, h.read('live', 'automations.yaml')], [true, '- id: two\n']);
    assert.equal(h.git('live', 'log', '-1', '--format=%s'), 'Redo: Two');
    assert.match(h.store.chat(a.id).mentions.at(-1), /put "Two" back/);
    await h.app.requests.undo(a.id, last(h, a.id, 'deploy').commit);
    assert.deepEqual([last(h, a.id, 'deploy').redo, h.git('live', 'log', '-1', '--format=%s')], [false, 'Undo: Two']);
  });

  test('restart cards list what else would start, and ask again if that changes', async (t) => {
    const h = await home(t);
    const a = await chatWith(h);
    await a.tools.restart({ reason: 'Because' });
    const first = last(h, a.id, 'card');
    assert.deepEqual(first.untested, []);
    h.macPushes({ 'configuration.yaml': 'default_config:\nfrom_mac: 1\n' });
    await h.app.requests.answer(first.request, 'approve');
    const second = last(h, a.id, 'card');
    assert.notEqual(second.request, first.request);
    assert.deepEqual(second.untested, ['configuration.yaml']);
    assert.equal(h.ha.calls.includes('restart'), false);
    await h.app.requests.answer(second.request, 'discard');
    await h.app.chats.sync(a.id);
    put(h, a.id, 'configuration.yaml', 'default_config:\nfrom_mac: 1\nmore: 1\n');
    await a.tools.deploy({ summary: 'More' });
    assert.deepEqual(last(h, a.id, 'card').untested, ['configuration.yaml']);
  });

  test('a second request does not push away the first', async (t) => {
    const h = await home(t);
    const a = await chatWith(h);
    await a.tools.call_service({ domain: 'light', service: 'turn_on', why: 'On' });
    assert.match(await a.tools.call_service({ domain: 'light', service: 'turn_off', why: 'Off' }), /already a card/);
    assert.match(await a.tools.ask({ questions: [{ question: 'Which?', options: ['a', 'b'] }] }), /already a card/);
    assert.equal(h.events(a.id, 'card').length, 1);
    assert.equal(h.store.openRequest(a.id).payload.service, 'turn_on');
    await h.app.requests.answer(h.store.openRequest(a.id).id, 'discard');
    assert.deepEqual(h.store.get('codes'), {}, 'its notification buttons are forgotten');
  });

  test('sending the same message again does nothing', async (t) => {
    const h = await home(t);
    const { id } = h.app.chats.create();
    for (let i = 0; i < 2; i++) assert.equal(h.app.chats.send(id, 'once', [], 'k1'), true);
    h.app.chats.send(id, 'once', [], 'k2');
    await h.idle(id);
    assert.deepEqual(h.sessions[0].turns, ['once', 'once']);
  });

  test('a change that could not be saved to GitHub says so until it is', async (t) => {
    const h = await home(t);
    const a = await chatWith(h);
    const { push } = h.repo;
    const { Offline } = await import('../src/git.js');
    h.repo.push = async () => {
      throw new Offline('no');
    };
    put(h, a.id, 'automations.yaml', '- id: two\n');
    await a.tools.deploy({ summary: 'Two' });
    assert.equal(last(h, a.id, 'deploy').state, 'unsaved');
    await h.app.requests.savePending();
    assert.equal(h.events(a.id, 'saved').length, 0);
    h.repo.push = push;
    await h.app.requests.savePending();
    assert.equal(last(h, a.id, 'saved').commit, last(h, a.id, 'deploy').commit);
    await h.app.requests.savePending();
    assert.equal(h.events(a.id, 'saved').length, 1);
  });

  test('secrets are hidden however they are quoted', async (t) => {
    const h = await home(t);
    writeFileSync(`${h.at('live')}/secrets.yaml`, 'a: "ab #cd ef"   # note\nb: plain-one # note\nc: \'it is\'\n');
    const { secrets } = await import('../src/tools.js');
    const { redact } = await secrets(h.at('live'));
    assert.equal(redact('x ab #cd ef, plain-one, it is'), 'x [secret], [secret], [secret]');
  });

  // --- the second round ---

  test('a chat cannot be deleted while its approved restart is being checked', async (t) => {
    const h = await home(t);
    const a = await chatWith(h);
    await a.tools.restart({ reason: 'Because' });
    let removed;
    const check = h.ha.checkConfig.bind(h.ha);
    h.ha.checkConfig = async () => {
      removed ??= await h.app.chats.remove(a.id);
      return check();
    };
    await h.app.requests.answer(last(h, a.id, 'card').request, 'approve');
    assert.deepEqual([removed, last(h, a.id, 'card_update').status, h.store.get('plan')], [false, 'done', null]);
    await h.idle(a.id);
    assert.equal(await h.app.chats.remove(a.id), true);
  });

  test('Stop still counts after a restart of the add-on', async (t) => {
    const h = await home(t);
    const { id } = h.app.chats.create();
    h.app.chats.prepare = () => new Promise(() => {});
    h.app.chats.send(id, 'Do something');
    await until(() => status(h, id) === 'working');
    await h.app.chats.stop(id);
    const again = await home(t, { store: h.store, from: h });
    again.app.chats.resume();
    await again.idle(id);
    assert.deepEqual([again.sessions.length, status(h, id), h.store.get('queue')], [0, 'idle', []]);
  });

  test('Stop drops only the message it was for', async (t) => {
    const h = await home(t);
    const { id } = h.app.chats.create();
    h.link.down = true;
    h.app.chats.send(id, 'first');
    await h.idle(id);
    h.link.down = false;
    const { prepare } = h.app.chats;
    let go;
    h.app.chats.prepare = async (chat) => (await new Promise((r) => (go = r)), prepare.call(h.app.chats, chat));
    h.app.chats.send(id, 'second');
    await until(() => go);
    await h.app.chats.stop(id);
    go();
    await h.idle(id);
    h.app.chats.prepare = prepare;
    assert.deepEqual([status(h, id), last(h, id, 'error').action], ['unsent', 'retry']);
    h.app.chats.send(id, 'third');
    await h.idle(id);
    assert.deepEqual(h.sessions[0].turns, ['first\n\nthird']);
  });

  test('a photo added before sending again arrives', async (t) => {
    const h = await home(t);
    const { id } = h.app.chats.create();
    for (const photos of [['a.jpg'], ['a.jpg'], ['a.jpg', 'b.jpg']]) h.app.chats.send(id, 'look', photos, 'k');
    await h.idle(id);
    assert.deepEqual(h.events(id, 'user').map((e) => e.photos.length), [1, 2]);
  });

  test('a note is not repeated after a turn that failed', async (t) => {
    const h = await home(t, { script: async ({ text }) => (text.includes('fail') ? { ok: false, error: 'overloaded' } : undefined) });
    const { id } = h.app.chats.create();
    h.app.chats.mention(id, 'Note');
    for (const text of ['fail', 'next']) {
      h.app.chats.send(id, text);
      await h.idle(id);
    }
    assert.deepEqual(h.sessions[0].turns, ['[Gatekeeper] Note\n\nfail', 'next']);
  });
});
