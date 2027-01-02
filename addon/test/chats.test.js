import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { home, until } from './app-setup.js';

const put = (folder, file, text) => writeFileSync(`${folder}/${file}`, text);

describe('chats', { concurrency: 6 }, () => {
  test('a message becomes a deploy with a card, and Claude hears about it', async (t) => {
    let heard;
    const h = await home(t, {
      script: async ({ on, folder }) => {
        put(folder, 'automations.yaml', '- id: two\n');
        heard = await h.tools(chat).deploy({ summary: 'Change the automation' });
        on.text('Done.');
      },
    });
    const chat = h.app.chats.create().id;
    h.app.chats.send(chat, 'Change it');
    await h.idle(chat);
    assert.match(heard, /^It is live/);
    const [deploy] = h.events(chat, 'deploy');
    assert.deepEqual([deploy.state, deploy.summary, deploy.files], ['live', 'Change the automation', [{ path: 'automations.yaml', status: 'M', added: 1, removed: 1 }]]);
    assert.equal(h.github(), h.live());
    assert.equal(h.git('live', 'log', '-1', '--format=%s'), 'Change the automation');
    assert.equal(h.store.chat(chat).title, 'Change it');
    assert.deepEqual(h.ha.sent.map((n) => n.message), ['Done.']);
  });

  test('nothing changed: says so, without an error', async (t) => {
    let heard;
    const h = await home(t, { script: async () => (heard = void 0 ?? (await h.tools(chat).deploy({ summary: 'Nothing at all' })), undefined) });
    const chat = h.app.chats.create().id;
    h.app.chats.send(chat, 'x');
    await h.idle(chat);
    assert.match(heard, /^There is nothing to deploy/);
  });

  test('a restart waits for approval, then Claude is told', async (t) => {
    const h = await home(t, {
      script: async ({ text, folder }) => {
        if (text !== 'Add it') return;
        put(folder, 'configuration.yaml', 'default_config:\nnew: 1\n');
        assert.match(await h.tools(chat).deploy({ summary: 'Add a thing' }), /needs a restart.*End your turn/s);
      },
    });
    const chat = h.app.chats.create().id;
    h.app.chats.send(chat, 'Add it');
    await h.idle(chat);
    assert.equal(h.live(), h.first);
    const [card] = h.events(chat, 'card');
    assert.deepEqual([card.kind, card.restart, card.files[0].path], ['deploy', true, 'configuration.yaml']);
    assert.match(h.ha.sent.at(-1).message, /^Restart Home Assistant\?/);
    // Tapped in the app and on the notification at the same moment.
    const code = h.ha.sent.at(-1).data.actions[0].action;
    const answers = await Promise.all([h.app.requests.answer(card.request, 'approve'), h.app.notify.tapped(code), h.app.requests.answer(card.request, 'approve')]);
    assert.deepEqual(answers, [true, false, false]);
    await h.idle(chat);
    assert.deepEqual(h.ha.calls, ['restart']);
    assert.match(h.sessions.at(-1).turns.at(-1), /^\[Gatekeeper\] It is live/);
    assert.equal(h.events(chat, 'card_update').at(-1).status, 'done');
    assert.equal(await h.app.notify.tapped(code), false, 'a code works once');
    assert.equal(await h.app.notify.tapped('HA_CLAUDE_APPROVE_guess'), false);
  });

  test('a message withdraws the card, and the next card holds both changes', async (t) => {
    const h = await home(t, {
      script: async ({ text, folder }) => {
        put(folder, text === 'One' ? 'configuration.yaml' : 'www/two.js', 'x: 1\n');
        await h.tools(chat).deploy({ summary: `Change ${text}` });
      },
    });
    h.write('mac', 'www/one.js', '');
    h.macPushes({ 'www/one.js': 'x\n' });
    const chat = h.app.chats.create().id;
    h.app.chats.send(chat, 'One');
    await h.idle(chat);
    const first = h.events(chat, 'card')[0].request;
    h.app.chats.send(chat, 'Two');
    assert.equal(await h.app.requests.answer(first, 'approve'), false);
    await h.idle(chat);
    const cards = h.events(chat, 'card');
    assert.equal(cards.length, 2);
    assert.deepEqual(cards[1].files.map((f) => f.path), ['configuration.yaml', 'www/two.js']);
    assert.equal(h.live(), h.git('live', 'rev-parse', 'origin/main'));
  });

  test('discard drops the change and keeps a patch', async (t) => {
    const h = await home(t, {
      script: async ({ text, folder }) => {
        if (text !== 'Add it') return;
        put(folder, 'configuration.yaml', 'dropped: 1\n');
        await h.tools(chat).deploy({ summary: 'Add a thing' });
      },
    });
    const chat = h.app.chats.create().id;
    h.app.chats.send(chat, 'Add it');
    await h.idle(chat);
    await h.app.requests.answer(h.events(chat, 'card')[0].request, 'discard');
    h.app.chats.send(chat, 'Thanks');
    await h.idle(chat);
    const said = h.sessions.at(-1).turns.at(-1);
    const patch = /saved in (\S+\.patch)/.exec(said)[1];
    assert.match(readFileSync(patch, 'utf8'), /\+dropped: 1/);
    assert.doesNotMatch(readFileSync(`${h.root}/chats/${chat}/configuration.yaml`, 'utf8'), /dropped/);
    assert.deepEqual(h.store.chat(chat).mentions, [], 'said once');
  });

  test('a change that stops Home Assistant starting goes back, and is dropped', async (t) => {
    const h = await home(t, {
      script: async ({ text, folder }) => {
        if (text !== 'Break it') return;
        put(folder, 'configuration.yaml', 'default_config:\nWONT_START: 1\n');
        await h.tools(chat).deploy({ summary: 'Break it' });
      },
    });
    const chat = h.app.chats.create().id;
    h.app.chats.send(chat, 'Break it');
    await h.idle(chat);
    await h.app.requests.answer(h.events(chat, 'card')[0].request, 'approve');
    await h.idle(chat);
    assert.equal(h.ha.up, true);
    assert.equal(h.live(), h.first);
    const deploy = h.events(chat, 'deploy')[0];
    assert.deepEqual([deploy.state, deploy.wentBackTo], ['failed', h.first]);
    assert.match(h.sessions.at(-1).turns.at(-1), /not live.*running on version .* again.*saved in/s);
    assert.doesNotMatch(readFileSync(`${h.root}/chats/${chat}/configuration.yaml`, 'utf8'), /WONT/);
  });

  test('undo works while the Mac is unreachable', async (t) => {
    const h = await home(t, {
      script: async ({ text, folder }) => {
        if (text !== 'Change it') return;
        put(folder, 'automations.yaml', '- id: two\n');
        await h.tools(chat).deploy({ summary: 'Change it' });
      },
    });
    const chat = h.app.chats.create().id;
    h.app.chats.send(chat, 'Change it');
    await h.idle(chat);
    h.link.down = true;
    const { commit } = h.events(chat, 'deploy')[0];
    assert.equal(await h.app.requests.undo(chat, commit), true);
    assert.equal(h.read('live', 'automations.yaml'), '- id: one\n');
    assert.equal(h.events(chat, 'deploy')[1].undoes, commit);
    assert.equal(await h.app.requests.undo(chat, 'f'.repeat(40)), false);
    h.link.down = false;
    h.app.chats.send(chat, 'ok');
    await h.idle(chat);
    assert.match(h.sessions.at(-1).turns.at(-1), /The user undid "Change it"/);
  });

  test('two chats: one at a time, each in its own folder', async (t) => {
    const running = [];
    let most = 0;
    const h = await home(t, {
      script: async ({ folder }) => {
        running.push(folder);
        most = Math.max(most, running.length);
        await new Promise((r) => setTimeout(r, 100));
        running.pop();
      },
    });
    const [a, b] = [h.app.chats.create().id, h.app.chats.create().id];
    h.app.chats.send(a, 'A');
    h.app.chats.send(b, 'B');
    assert.deepEqual([h.store.chat(a).status, h.store.chat(b).status], ['working', 'queued']);
    await h.idle(b);
    assert.equal(most, 1);
    assert.equal(h.sessions.length, 2);
    assert.equal(h.sessions[0].ended, true);
    assert.notEqual(h.sessions[0].options.folder, h.sessions[1].options.folder);
    h.app.chats.send(a, 'A again');
    await h.idle(a);
    assert.equal(h.sessions[2].options.resume, 'session-1');
  });

  test('stop ends the turn; a queued chat can be stopped too', async (t) => {
    const h = await home(t, { script: () => new Promise(() => {}) });
    const [a, b] = [h.app.chats.create().id, h.app.chats.create().id];
    h.app.chats.send(a, 'A');
    h.app.chats.send(b, 'B');
    await until(() => h.sessions[0]?.turns.length, 'the turn');
    await h.app.chats.stop(b);
    assert.equal(h.store.chat(b).status, 'idle');
    await h.app.chats.stop(a);
    await h.idle(a);
    assert.equal(h.events(a, 'note')[0].text, 'Stopped.');
    assert.equal(h.sessions.length, 1);
  });

  test('the Mac cannot be reached: the message is kept', async (t) => {
    const h = await home(t);
    h.link.down = true;
    const chat = h.app.chats.create().id;
    h.app.chats.send(chat, 'Hello');
    await h.idle(chat);
    const error = h.events(chat, 'error')[0];
    assert.match(error.text, /cannot be reached/);
    assert.equal(error.action, 'retry');
    h.link.down = false;
    assert.equal(h.app.chats.proceed(chat), true);
    assert.equal(h.app.chats.proceed(chat), false);
    await h.idle(chat);
    assert.deepEqual(h.sessions[0].turns, ['Hello']);
  });

  test('the wrong Claude Code version is not started', async (t) => {
    const h = await home(t, { version: '9.9.9' });
    const chat = h.app.chats.create().id;
    h.app.chats.send(chat, 'Hello');
    await h.idle(chat);
    assert.match(h.events(chat, 'error')[0].text, /has Claude Code 2\.1\.358, but this add-on needs 9\.9\.9/);
    assert.equal(h.sessions.length, 0);
  });

  test('a lost connection offers to continue, and continues', async (t) => {
    const h = await home(t, { script: async ({ text }) => (text === 'Go' ? { ok: false, lost: true, error: 'The connection to the Mac was lost.' } : undefined) });
    const chat = h.app.chats.create().id;
    h.app.chats.send(chat, 'Go');
    await h.idle(chat);
    assert.equal(h.store.chat(chat).status, 'interrupted');
    h.app.chats.proceed(chat);
    await h.idle(chat);
    assert.match(h.sessions[1].turns[0], /You were interrupted/);
  });

  test("Claude's memory of the chat is gone: it starts again from ours", async (t) => {
    const h = await home(t, { script: async ({ on, options }) => (options.resume === 'gone' ? { ok: false, noSession: true, error: 'No conversation found' } : on.text('Hi')) && undefined });
    const chat = h.app.chats.create().id;
    h.store.add(chat, 'user', { text: 'The lamp is called Bob' });
    h.store.updateChat(chat, { session: 'gone' });
    const script = h.sessions;
    h.app.chats.newSession = ((make) => (options) => {
      const session = make(options);
      if (options.resume === 'gone') session.turn = async () => ({ ok: false, noSession: true });
      return session;
    })(h.app.chats.newSession);
    h.app.chats.send(chat, 'Who is Bob?');
    await h.idle(chat);
    assert.equal(script.at(-1).options.resume, undefined);
    assert.match(script.at(-1).turns[0], /memory of this chat was lost.*User: The lamp is called Bob.*Who is Bob\?/s);
  });

  test('services ask, can be allowed for one chat, and some are refused', async (t) => {
    const h = await home(t);
    const [a, b] = [h.app.chats.create().id, h.app.chats.create().id];
    const on = { domain: 'light', service: 'turn_on', target: { entity_id: 'light.lamp' }, why: 'Turn on the lamp' };
    assert.match(await h.tools(a).call_service(on), /card is now waiting/);
    assert.deepEqual(h.ha.calls, []);
    await h.app.requests.answer(h.events(a, 'card')[0].request, 'always');
    await h.idle(a);
    assert.deepEqual(h.ha.calls, ['light.turn_on']);
    assert.equal(await h.tools(a).call_service(on), 'It worked.');
    assert.match(await h.tools(a).call_service({ ...on, service: 'turn_off' }), /waiting/);
    assert.match(await h.tools(b).call_service(on), /waiting/);
    for (const [domain, service] of [['hassio', 'host_shutdown'], ['update', 'install'], ['homeassistant', 'restart'], ['homeassistant', 'stop'], ['light', 'nope'], ['Light', 'turn_on']]) {
      assert.match(await h.tools(a).call_service({ domain, service, why: 'x' }), /^ERROR/, `${domain}.${service}`);
    }
  });

  test('secrets never reach Claude', async (t) => {
    const h = await home(t);
    const tools = h.tools(h.app.chats.create().id);
    assert.equal(await tools.secret_names(), 'wifi_password\nport');
    for (const text of [await tools.log({ lines: 50 }), await tools.states({ search: 'wifi' }), await tools.states({ search: 'lamp' })]) {
      assert.doesNotMatch(text, /hunter2|hush/);
    }
    assert.match(await tools.log({ lines: 50, search: 'password' }), /^bad password \[secret\] here$/);
  });

  test('a question becomes buttons, and the answer the next message', async (t) => {
    const h = await home(t);
    const chat = h.app.chats.create().id;
    await h.tools(chat).ask({ questions: [{ question: 'Which lamp?', options: ['Bed', 'Desk'] }] });
    await h.app.requests.answer(h.events(chat, 'card')[0].request, 'answer', { answers: ['Desk'] });
    await h.idle(chat);
    assert.match(h.sessions[0].turns[0], /Which lamp\? → Desk/);
  });

  test('links are refused', async (t) => {
    const { symlinkSync } = await import('node:fs');
    let heard;
    const h = await home(t, {
      script: async ({ folder }) => {
        symlinkSync('/homeassistant/secrets.yaml', `${folder}/leak.js`);
        heard = await h.tools(chat).deploy({ summary: 'Sneaky' });
      },
    });
    const chat = h.app.chats.create().id;
    h.app.chats.send(chat, 'x');
    await h.idle(chat);
    assert.match(heard, /^ERROR Not allowed: leak.js is a link/);
  });

  test('deleting a chat removes both halves, even if the Mac is away', async (t) => {
    const h = await home(t);
    const chat = h.app.chats.create().id;
    const photo = await h.app.chats.savePhoto(chat, 'image/png', Buffer.from('x'));
    h.app.chats.send(chat, 'Look', [photo]);
    await h.idle(chat);
    assert.equal(h.sessions[0].turns[0], 'Look<image>');
    h.link.down = true;
    assert.equal(await h.app.chats.remove(chat), true);
    assert.equal(h.store.chat(chat), null);
    assert.equal(existsSync(`${h.at('data')}/attachments/${chat}`), false);
    assert.equal(existsSync(`${h.root}/chats/${chat}`), true);
    h.link.down = false;
    const next = h.app.chats.create().id;
    h.app.chats.send(next, 'Hi');
    await h.idle(next);
    assert.equal(existsSync(`${h.root}/chats/${chat}`), false);
  });

  test('the server and GitHub clash: chatting still works, deploys do not', async (t) => {
    let heard;
    const h = await home(t, {
      script: async ({ folder }) => {
        put(folder, 'automations.yaml', '- id: mine\n');
        heard = await h.tools(chat).deploy({ summary: 'Try it' });
      },
    });
    h.write('live', 'automations.yaml', '- id: by hand\n');
    h.git('live', 'commit', '-qam', 'by hand');
    const chat = h.app.chats.create().id;
    h.app.chats.send(chat, 'x');
    await h.idle(chat);
    assert.match(h.sessions[0].turns[0], /Deploys are blocked/);
    assert.match(heard, /^ERROR Deploys are blocked/);
  });

  test('the add-on restarts mid-turn and with a card open', async (t) => {
    const h = await home(t, { script: () => new Promise(() => {}) });
    const [a, b, c] = [1, 2, 3].map(() => h.app.chats.create().id);
    await h.tools(b).ask({ questions: [{ question: 'Q?', options: ['1', '2'] }] });
    h.app.chats.send(a, 'A');
    h.app.chats.send(c, 'C');
    await until(() => h.sessions[0]?.turns.length, 'the turn');
    const again = await home(t, { from: h, store: h.store });
    await again.app.requests.recover();
    again.app.chats.resume();
    await again.idle(c);
    assert.equal(h.store.chat(a).status, 'interrupted');
    assert.equal(h.events(a, 'error')[0].action, 'continue');
    assert.deepEqual(again.sessions.map((s) => s.turns[0]), ['C']);
    assert.equal(await again.app.requests.answer(h.events(b, 'card')[0].request, 'answer', { answers: ['1'] }), true);
    await again.idle(b);
  });

  test('no notification while the chat is open', async (t) => {
    const h = await home(t, { script: async ({ on }) => on.text('Hi') && undefined });
    const chat = h.app.chats.create().id;
    h.app.notify.watching = (id) => id === chat;
    h.app.chats.send(chat, 'x');
    await h.idle(chat);
    assert.equal(h.ha.sent.length, 0);
  });

  test('notifications open in the phone app, not its browser', async (t) => {
    const h = await home(t, { script: async ({ on }) => on.text('Hi') && undefined });
    const chat = h.app.chats.create().id;
    h.app.chats.send(chat, 'x');
    await h.idle(chat);
    h.store.set('mac', { tokenSavedAt: '2026-01-01T00:00:00Z' });
    await h.app.notify.remindLogin(Date.parse('2026-12-20T00:00:00Z'));
    assert.deepEqual(h.ha.sent.map((n) => n.data.url), ['/app/local_claude', '/app/local_claude']);
  });

  test('the login reminder comes after 11 months, once a week', async (t) => {
    const h = await home(t);
    h.store.set('mac', { tokenSavedAt: '2026-01-01T00:00:00Z' });
    const day = (n) => Date.parse('2026-01-01T00:00:00Z') + n * 86_400_000;
    assert.equal(await h.app.notify.remindLogin(day(300)), false);
    assert.equal(await h.app.notify.remindLogin(day(336)), true);
    assert.equal(await h.app.notify.remindLogin(day(337)), false);
    assert.equal(await h.app.notify.remindLogin(day(344)), true);
    h.store.set('mac', { tokenSavedAt: '2026-01-01T00:00:00Z', apiKey: true });
    assert.equal(await h.app.notify.remindLogin(day(400)), false, 'an API key does not run out');
  });
});
