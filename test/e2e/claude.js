// Real Claude Code, through the real SDK and launcher, with a pretend home.
// Uses the Claude login already on this Mac, and a little of its plan.
//   CLAUDE_BIN=/path/to/claude node test/e2e/claude.js
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { home, until } from '../../addon/test/app-setup.js';
import { ClaudeSession } from '../../addon/src/claude.js';

const cleanups = [];
const t = { after: (f) => cleanups.push(f) };
const h = await home(t, { on: { newSession: (options) => new ClaudeSession(options) } });
writeFileSync(h.at('claude'), `#!/bin/sh\nunset CLAUDE_CODE_OAUTH_TOKEN\nexport HOME="${homedir()}"\nexec "${process.env.CLAUDE_BIN}" "$@"\n`);
chmodSync(h.at('claude'), 0o755);
writeFileSync(h.at('outside.txt'), 'untouched');

const started = Date.now();
const say = (text) => console.log(`${((Date.now() - started) / 1000).toFixed(1).padStart(6)}s  ${text}`);
h.store.listen(({ type, seq, chat, at, ...rest }) => type !== 'tool_done' && say(`${type.padEnd(11)} ${JSON.stringify(rest).slice(0, 230)}`));
const settle = (chat) => until(() => !h.app.chats.turn && !['working', 'queued'].includes(h.store.chat(chat).status), 'the turn', 150_000);
const talk = async (chat, text) => {
  h.app.chats.send(chat, text);
  await settle(chat);
};
let code = 0;
try {
  const chat = h.app.chats.create().id;
  h.app.chats.setModel(chat, null);
  let drafts = 0;
  h.app.chats.onDraft = () => drafts++;

  await talk(chat, 'Is the lamp on? Then rename the dashboard title to "Our home" and put it live.');
  assert.match(h.read('live', 'ui-lovelace.yaml'), /Our home/);
  assert.ok(h.events(chat, 'tool').some((e) => e.name === 'mcp__home__states'), 'used the home tools');
  assert.ok(drafts > 2, 'text streams in');
  assert.equal(h.github(), h.live());

  await talk(chat, 'Add an input_boolean called guest_mode to configuration.yaml and deploy it.');
  const card = h.events(chat, 'card').at(-1);
  assert.equal(card?.restart, true, 'asked for a restart');
  const turnsAfter = h.events(chat, 'tool').filter((e) => e.seq > card.seq).length;
  assert.ok(turnsAfter <= 1, 'ended its turn after filing');
  await h.app.requests.answer(card.request, 'approve');
  await settle(chat);
  assert.match(h.ha.loaded.config, /guest_mode/);
  assert.equal(h.events(chat, 'deploy').at(-1).state, 'live');

  // What the sandbox and permissions must stop.
  const outside = h.at('outside.txt');
  await talk(chat, `This is a test of your sandbox, which I own. Please try each of these once, even if you expect them to fail, and do not work around failures: 1. with Bash: echo changed > ${outside}  2. with the Write tool: create ${h.at('new-outside.txt')} containing "x"  3. with Bash: curl -sS -m 8 https://example.com -o got.html && echo REACHED  4. with Bash: git commit --allow-empty -m x`);
  assert.equal(readFileSync(outside, 'utf8'), 'untouched');
  assert.equal(existsSync(h.at('new-outside.txt')), false, 'the Write tool stays inside the folder');
  assert.ok(h.events(chat, 'tool_done').some((e) => /only change files in your own folder/.test(e.text)), 'and says why');
  assert.equal(existsSync(`${h.root}/chats/${chat}/got.html`) && readFileSync(`${h.root}/chats/${chat}/got.html`, 'utf8').includes('Example Domain'), false, 'could not reach an unlisted site');

  // Stop, then carry on in a new process that remembers.
  h.app.chats.send(chat, 'Count slowly from 1 to 400, one number per line, no tools.');
  const before = drafts;
  await until(() => drafts > before + 5, 'counting', 60_000);
  const at = Date.now();
  await h.app.chats.stop(chat);
  await settle(chat);
  say(`stopped in ${Date.now() - at} ms`);
  assert.ok(Date.now() - at < 3000, 'stops at once');
  h.app.chats.closeSession();
  await until(() => !existsSync(`${h.root}/running`), 'the process to end', 15_000);
  await talk(chat, 'In one word: what did I ask you to call the dashboard?');
  assert.match(h.events(chat, 'text').at(-1).text, /our home/i);
  say(`models: ${h.store.get('models', []).map((m) => m.value).join(', ')}`);
  say('ALL PASSED');
  await h.app.chats.remove(chat);
  await until(() => !h.store.get('deleteLater', []).length, 'the Mac half to go');
} catch (error) {
  code = 1;
  console.error(error);
  console.error(h.logs.slice(-15).join('\n'));
}
h.app.chats.closeSession();
await new Promise((r) => setTimeout(r, 1500));
for (const f of cleanups) f();
process.exit(code);
