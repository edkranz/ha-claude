import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse, parseInline } from '../public/markdown.js';
import { describeDeploy, splitDiff, summarise, View } from '../public/view.js';

const run = (...events) => {
  const view = new View();
  events.forEach((e, i) => view.apply({ seq: i + 1, ...e }));
  return view;
};
const tool = (id, name, label = name) => ({ type: 'tool', id, name, label, detail: '' });

test('steps between texts are folded together', () => {
  const v = run({ type: 'user', text: 'x' }, tool('1', 'Read', 'Read a'), tool('2', 'Edit', 'Edited a'), { type: 'tool_done', id: '1', failed: true, text: 'no' }, { type: 'text', text: 'ok' }, tool('3', 'Bash'));
  assert.deepEqual(v.items.map((i) => i.type), ['user', 'steps', 'text', 'steps']);
  assert.deepEqual(v.items[1].steps.map((s) => [s.id, s.failed, s.result]), [['1', true, 'no'], ['2', false, null]]);
});

test('an event seen twice counts once', () => {
  const v = run({ type: 'text', text: 'a' });
  assert.equal(v.apply({ seq: 1, type: 'text', text: 'a' }), null);
  assert.equal(v.items.length, 1);
});

test('cards follow their updates', () => {
  const v = run({ type: 'card', request: 'r', kind: 'deploy' }, tool('1', 'mcp__home__deploy'));
  assert.equal(v.openCard.request, 'r');
  v.apply({ seq: 9, type: 'card_update', request: 'r', status: 'failed', message: 'no' });
  assert.equal(v.openCard, null);
  assert.deepEqual([v.items.length, v.items[0].status, v.items[0].message], [1, 'failed', 'no']);
});

test('an undo marks the change it undoes, unless it failed', () => {
  const v = run({ type: 'deploy', commit: 'a', state: 'live' }, { type: 'deploy', commit: 'b', undoes: 'a', state: 'failed' });
  assert.equal(v.items[0].undone, false);
  v.apply({ seq: 9, type: 'deploy', commit: 'c', undoes: 'a', state: 'live' });
  assert.equal(v.items[0].undone, true);
});

test('the summary line', () => {
  assert.equal(summarise([tool('1', 'Read'), tool('2', 'Read'), tool('3', 'Edit', 'Edited a.yaml'), tool('4', 'Write', 'Wrote a.yaml')]), 'Read 2 files, edited 1 file');
  assert.equal(summarise([tool('1', 'mcp__home__states')]), 'Looked at your home');
  assert.equal(summarise([tool('1', 'Other')]), '1 step');
});

test('diffs split into files', () => {
  const d = splitDiff('diff --git a/x y.js b/x y.js\nindex 1..2 100644\n--- a/x y.js\n+++ b/x y.js\n@@ -1 +1 @@\n-a\n+b\n c\ndiff --git a/z b/z\nnew file mode 100644\n+++ b/z\n@@ -0,0 +1 @@\n+q\n');
  assert.deepEqual(d.map((f) => f.name), ['x y.js', 'z']);
  assert.deepEqual(d[0].lines.map((l) => l.kind), ['place', 'minus', 'plus', '']);
});

test('markdown: the usual things', () => {
  assert.deepEqual(parseInline('a **b** `c*d*` _e_ snake_case_name 2*3*4'), ['a ', { tag: 'strong', children: ['b'] }, ' ', { tag: 'code', children: ['c*d*'] }, ' ', { tag: 'em', children: ['e'] }, ' snake_case_name 2*3*4']);
  assert.deepEqual(parse('# T\n\none\ntwo\n\n- a\n  - b\n- c\n\n1. x\n\n```yaml\n- <b>\n```').map((b) => b.tag), ['h3', 'p', 'ul', 'ol', 'pre']);
  const [list] = parse('- a\n  - b\n- c');
  assert.deepEqual(list.children.map((li) => li.children.map((c) => c.tag ?? c)), [['a', 'ul'], ['c']]);
  const [table] = parse('| a | b |\n|---|---|\n| 1 | 2 |');
  assert.deepEqual(table.children.map((r) => r.children.map((c) => c.children[0])), [['a', 'b'], ['1', '2']]);
});

test('markdown: nothing that can run gets through', () => {
  const flat = (nodes) => nodes.flatMap((n) => (typeof n === 'string' ? [n] : [n.tag, n.href, ...flat(n.children)]));
  for (const bad of ['<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '[x](javascript:alert(1))', '[x](JaVaScRiPt:alert)', '[x](data:text/html,x)', '![x](vbscript:x)']) {
    const all = flat(parse(bad));
    assert.ok(!all.includes('script') && !all.includes('img') && !all.includes('a'), bad);
  }
  assert.equal(parseInline('![x](https://a.test/p.png)')[0].tag, 'a', 'remote images are links');
  assert.equal(parseInline('see https://a.test/x.')[1].href, 'https://a.test/x');
  assert.equal(parseInline('[f](deploy.sh:12)')[0].tag, 'code');
});

test('markdown: odd input ends', () => {
  for (const text of ['```\nopen', '> ', '- ', '|', '#', '-', '* * *', '1.', '**', '_', '[', '\n\n', '-\n-\n', '- a\n\n\n- b\n   ']) assert.ok(Array.isArray(parse(text)), text);
});

test('undo, redo and a late save are named rightly', () => {
  const v = new View();
  v.apply({ seq: 1, type: 'deploy', commit: 'a', state: 'unsaved', summary: 'X', undoes: null, redo: false });
  assert.match(describeDeploy(v.items[0]).label, /not saved to GitHub yet/);
  v.apply({ seq: 2, type: 'saved', commit: 'a' });
  assert.deepEqual(describeDeploy(v.items[0]), { label: 'Live', text: 'X', button: 'Undo' });
  v.apply({ seq: 3, type: 'deploy', commit: 'b', state: 'live', summary: 'X', undoes: 'a', redo: false });
  assert.deepEqual([describeDeploy(v.items[0]).label, describeDeploy(v.items[1])], ['Undone', { label: 'Undone', text: 'Undid: X', button: 'Redo' }]);
  v.apply({ seq: 4, type: 'deploy', commit: 'c', state: 'live', summary: 'X', undoes: 'b', redo: true });
  assert.deepEqual([describeDeploy(v.items[1]).label, describeDeploy(v.items[2])], ['Redone', { label: 'Live', text: 'Redone: X', button: 'Undo' }]);
});
