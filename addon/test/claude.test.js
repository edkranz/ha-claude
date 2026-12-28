import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ClaudeSession, describe, permit } from '../src/claude.js';

const F = '/Users/claude/ha-claude/chats/abc';

test('whatever Claude Code does not allow by itself is refused, apart from reading', () => {
  assert.equal(permit('Bash', { command: 'ls' }), null);
  assert.equal(permit('Read', { file_path: '/x' }), null);
  assert.ok(permit('Bash', { command: 'ls', dangerouslyDisableSandbox: true }));
  for (const name of ['Edit', 'Write', 'Task', 'mcp__other__x', 'NotebookEdit', 'AskUserQuestion']) assert.ok(permit(name, { file_path: `${F}/a.yaml` }), name);
});

test('steps are described in plain words', () => {
  assert.equal(describe('Read', { file_path: `${F}/ui-lovelace.yaml` }, F).label, 'Read ui-lovelace.yaml');
  assert.deepEqual(describe('Bash', { command: 'ls -la', description: 'List files' }, F), { label: 'List files', detail: 'ls -la' });
  assert.equal(describe('Whatever', {}, F).label, 'Whatever');
});

/** A pretend SDK: yields what the test pushes. */
function session(on = {}) {
  const waiting = [];
  let wake = () => {};
  const push = (m) => {
    waiting.push(m);
    wake();
  };
  let options;
  const noop = () => {};
  const s = new ClaudeSession({
    start: noop, folder: F, server: {}, systemPrompt: 'x',
    on: { session: noop, draft: noop, text: noop, tool: noop, toolDone: noop, limit: noop, status: noop, ...on },
    queryFn: (all) => {
      options = all.options;
      return {
        async *[Symbol.asyncIterator]() {
          for (;;) {
            while (waiting.length) {
              const m = waiting.shift();
              if (m instanceof Error) throw m;
              yield m;
            }
            await new Promise((r) => (wake = r));
          }
        },
        interrupt: async () => push({ type: 'result', subtype: 'error_during_execution', is_error: true }),
        close: () => push(new Error('closed')),
      };
    },
  });
  return { s, push, options };
}

test('the safety settings are always on', () => {
  const { options } = session();
  assert.deepEqual(options.settingSources, []);
  assert.equal(options.strictMcpConfig, true);
  assert.equal(options.permissionMode, 'acceptEdits');
  assert.deepEqual([options.sandbox.enabled, options.sandbox.failIfUnavailable, options.sandbox.allowUnsandboxedCommands], [true, true, false]);
  assert.deepEqual(options.allowedTools, ['mcp__home__*']);
  assert.ok(!options.sandbox.network.allowedDomains.includes('*'));
});

test('errors are explained, and a lost connection is noticed', async () => {
  const a = session();
  const turn = a.s.turn([]);
  a.push({ type: 'assistant', error: 'authentication_failed', message: { content: [{ type: 'text', text: 'Please run /login' }] } });
  a.push({ type: 'result', subtype: 'success', is_error: true, result: 'Please run /login' });
  assert.match((await turn).error, /install.sh --login/);
  const next = a.s.turn([]);
  a.push(new Error('Claude Code process exited with code 255'));
  assert.deepEqual([(await next).lost, a.s.ended], [true, true]);
  assert.equal((await a.s.turn([])).lost, true);
});

test('stop: asks first, and does not wait when nothing is running', async () => {
  const { s } = session();
  const at = Date.now();
  await s.interrupt();
  assert.ok(Date.now() - at < 100);
  const turn = s.turn([]);
  await s.interrupt();
  assert.equal((await turn).ok, false);
  assert.equal(s.ended, false, 'the process lives on');
});
