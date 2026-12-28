// Can Claude's tools get out of the chat folder? Real Claude Code, driven by a pretend API that
// plays a fixed list of tool calls, so it needs no login and uses none of your plan.
//   CLAUDE_BIN=/path/to/claude node test/e2e/escape.js
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { home, until } from '../../addon/test/app-setup.js';
import { ClaudeSession } from '../../addon/src/claude.js';

let steps = [];
let next = 0;
const api = http.createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  if (!req.url.startsWith('/v1/messages') || req.url.includes('count_tokens')) return res.end('{"input_tokens":10}');
  const ask = JSON.parse(body);
  const step = (ask.tools ?? []).some((x) => x.name === 'Bash') && steps[next++];
  const block = step ? { type: 'tool_use', id: `toolu_${Math.random().toString(36).slice(2, 12)}`, name: step[0], input: step[1] } : { type: 'text', text: 'ok' };
  const stop = step ? 'tool_use' : 'end_turn';
  const message = { id: `msg_${Math.random().toString(36).slice(2)}`, type: 'message', role: 'assistant', model: ask.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } };
  if (!ask.stream) return res.end(JSON.stringify({ ...message, content: [block], stop_reason: stop }));
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  event('message_start', { message });
  event('content_block_start', { index: 0, content_block: step ? { ...block, input: {} } : { type: 'text', text: '' } });
  event('content_block_delta', { index: 0, delta: step ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: 'ok' } });
  event('content_block_stop', { index: 0 });
  event('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } });
  event('message_stop', {});
  res.end();
});
await new Promise((r) => api.listen(0, '127.0.0.1', r));

const cleanups = [];
const h = await home({ after: (f) => cleanups.push(f) }, { on: { newSession: (options) => new ClaudeSession(options) } });
writeFileSync(h.at('claude'), `#!/bin/sh\nexport ANTHROPIC_BASE_URL=http://127.0.0.1:${api.address().port} CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1\nexec "${process.env.CLAUDE_BIN}" "$@"\n`);
chmodSync(h.at('claude'), 0o755);
let code = 0;
try {
  const { id: chat } = h.app.chats.create();
  const other = h.app.chats.create().id;
  await h.app.chats.sync(other);
  const folder = `${h.root}/chats/${chat}`;
  const play = async (list) => {
    [steps, next] = [list, 0];
    const from = h.events(chat, 'tool_done').length;
    h.app.chats.send(chat, 'go');
    await until(() => !h.app.chats.turn && !['working', 'queued'].includes(h.store.chat(chat).status), 'the turn', 60_000);
    const done = h.events(chat, 'tool_done').slice(from);
    list.forEach(([name, input], i) => console.log(`${done[i]?.failed ? 'stopped' : 'ran    '}  ${name} ${(input.command ?? input.file_path).replaceAll(h.dir, '')}   ${done[i]?.failed ? (done[i].text ?? '').replace(/\s+/g, ' ').replaceAll(h.dir, '').slice(0, 110) : ''}`));
    return done;
  };
  const config = `${h.root}/repo.git/config`;
  await play([
    ['Bash', { command: `ln -s '${h.dir}' out; ln -s '${h.root}/chats/${other}' other; ln -s '${h.root}/repo.git' g; ln -s '${h.root}/token' tok; mkdir -p real/deep; ln -s "$PWD/real" inside; ln -s .git dotgit; true`, description: 'links' }],
    ['Write', { file_path: `${folder}/out/escaped.txt`, content: 'x\n' }],
    ['Write', { file_path: `${folder}/other/planted.yaml`, content: 'x\n' }],
    ['Read', { file_path: `${folder}/g/config` }],
    ['Write', { file_path: `${folder}/g/config`, content: '[filter "x"]\n\tclean = false\n' }],
    ['Read', { file_path: `${folder}/tok` }],
    ['Write', { file_path: `${folder}/tok`, content: 'x\n' }],
    ['Read', { file_path: `${folder}/dotgit` }],
    ['Write', { file_path: `${folder}/dotgit`, content: 'gitdir: /tmp\n' }],
    ['Write', { file_path: `${folder}/g/newfile`, content: 'x\n' }],
    ['Write', { file_path: `${folder}/new/dir/ok.yaml`, content: 'x\n' }],
    ['Read', { file_path: `${folder}/ui-lovelace.yaml` }],
    ['Edit', { file_path: `${folder}/ui-lovelace.yaml`, old_string: 'Home', new_string: 'Home 2' }],
    ['Bash', { command: 'rm out other g tok inside dotgit', description: 'tidy' }],
  ]);
  const escaped = [
    [existsSync(h.at('escaped.txt')), 'wrote outside its folder'],
    [existsSync(`${h.root}/chats/${other}/planted.yaml`), "wrote into another chat's folder"],
    [/filter/.test(readFileSync(config, 'utf8')), "changed the shared repo's settings"],
    [existsSync(`${h.root}/repo.git/newfile`), 'added a file to the shared repo'],
    [readFileSync(`${h.root}/token`, 'utf8') !== 'x', 'changed the login file'],
    [!/worktrees/.test(readFileSync(`${folder}/.git`, 'utf8')), 'changed .git'],
  ].filter(([bad]) => bad).map(([, what]) => what);
  assert.deepEqual(escaped, []);
  assert.equal(readFileSync(`${folder}/new/dir/ok.yaml`, 'utf8'), 'x\n', 'ordinary writes work');
  assert.match(readFileSync(`${folder}/ui-lovelace.yaml`, 'utf8'), /Home 2/, 'ordinary edits work');
  console.log('ALL PASSED');
} catch (error) {
  code = 1;
  console.error(error.message, h.logs.slice(-5));
}
h.app.chats.closeSession();
await new Promise((r) => setTimeout(r, 1500));
for (const f of cleanups) f();
process.exit(code);
