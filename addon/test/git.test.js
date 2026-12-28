import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { InTheWay, PushRefused, Offline, RevertConflict, SplitError } from '../src/git.js';
import { world } from './helpers.js';

test('awkward file names survive', async (t) => {
  const w = await world(t);
  const files = { 'www/a b.js': 'x\n', 'www/it\'s "q".js': 'x\ny\n', 'www/é\tü.js': 'x\n' };
  const sha = await w.change(files);
  const changes = await w.repo.changes(w.first, sha);
  assert.deepEqual(changes.map((c) => c.path).sort(), Object.keys(files).sort());
  assert.deepEqual(changes.find((c) => c.path.includes('q')), { path: 'www/it\'s "q".js', status: 'A', mode: '100644', added: 2, removed: 0 });
  await w.repo.forwardLive(sha);
  assert.equal(w.read('live', 'www/é\tü.js'), 'x\n');
});

test('latest is main, live, or both combined', async (t) => {
  const w = await world(t);
  assert.equal(await w.repo.latest(), w.first);
  const ahead = w.macPushes({ 'scripts.yaml': 'a: 1\n' }, { pull: false });
  await w.repo.fetchMain();
  assert.equal(await w.repo.latest(), ahead);
  w.write('live', 'automations.yaml', '- id: live\n');
  w.commit('only on the server', 'live');
  const both = await w.repo.latest();
  assert.equal(await w.repo.show(both, 'scripts.yaml'), 'a: 1\n');
  assert.equal(await w.repo.show(both, 'automations.yaml'), '- id: live\n');
  assert.equal(await w.repo.latest(), both, 'the same answer every time');
  w.macPushes({ 'automations.yaml': '- id: clash\n' }, { pull: false });
  await w.repo.fetchMain();
  await assert.rejects(w.repo.latest(), SplitError);
});

test('bundles go out and come back', async (t) => {
  const w = await world(t);
  assert.equal(await w.repo.bundle(w.first, w.first), null);
  assert.ok((await w.repo.bundle(w.first, null)).length > 100);
  const sha = await w.change({ 'scripts.yaml': 'b: 1\n' });
  assert.equal(await w.repo.has(sha), true);
});

test('bad bundles are refused', async (t) => {
  const w = await world(t);
  const sha = 'a'.repeat(40);
  await assert.rejects(w.repo.importBundle(Buffer.from('nonsense'), sha, w.first));
  await assert.rejects(w.repo.importBundle(Buffer.alloc(21 * 1024 * 1024), sha, w.first), /too big/);
  await assert.rejects(w.repo.importBundle(Buffer.alloc(0), '--upload-pack=x', w.first), /not a commit/);
  const good = await w.change({ 'scripts.yaml': 'b: 1\n' });
  w.git('mac', 'update-ref', 'refs/ha/out/abc123abc123', good);
  const old = await w.repo.bundle(good, w.first);
  await assert.rejects(w.repo.importBundle(old, good, 'b'.repeat(40)));
});

test('a hook in the live folder does not run', async (t) => {
  const w = await world(t);
  for (const hook of ['post-merge', 'post-checkout', 'reference-transaction']) {
    writeFileSync(`${w.at('live')}/.git/hooks/${hook}`, `#!/bin/sh\ntouch ${w.at('ran')}\n`);
    chmodSync(`${w.at('live')}/.git/hooks/${hook}`, 0o755);
  }
  await w.repo.forwardLive(await w.change({ 'scripts.yaml': 'b: 1\n' }));
  await w.repo.resetLive(w.first);
  assert.equal(existsSync(w.at('ran')), false);
});

test('uncommitted files on the server are kept, or stop the change', async (t) => {
  const w = await world(t);
  w.write('live', 'scripts.yaml', 'edited: by hand\n');
  w.write('live', 'custom_components/x.py', 'untracked\n');
  const other = await w.change({ 'automations.yaml': '- id: two\n' });
  await w.repo.forwardLive(other);
  assert.equal(w.read('live', 'scripts.yaml'), 'edited: by hand\n');
  await w.repo.resetLive(w.first);
  assert.equal(w.read('live', 'scripts.yaml'), 'edited: by hand\n');
  await assert.rejects(w.change({ 'scripts.yaml': 'c: 1\n' }).then((sha) => w.repo.forwardLive(sha)), InTheWay);
  assert.equal(w.live(), w.first);
});

test('push tells refused from unreachable', async (t) => {
  const w = await world(t);
  const sha = await w.change({ 'scripts.yaml': 'b: 1\n' });
  w.macPushes({ 'automations.yaml': '- id: mac\n' }, { pull: false });
  await assert.rejects(w.repo.push(sha), PushRefused);
  w.repo.remote = w.at('nowhere');
  await assert.rejects(w.repo.push(sha), Offline);
  await assert.rejects(w.repo.fetchMain(), Offline);
});

test('revert reverses one change and keeps later ones', async (t) => {
  const w = await world(t);
  const one = await w.change({ 'scripts.yaml': 'b: 1\n' });
  await w.repo.forwardLive(one);
  const two = await w.change({ 'automations.yaml': '- id: two\n' });
  await w.repo.forwardLive(two);
  const undone = await w.repo.revert(one, two, 'Undo');
  assert.equal(await w.repo.show(undone, 'scripts.yaml'), '{}\n');
  assert.equal(await w.repo.show(undone, 'automations.yaml'), '- id: two\n');
  const three = await w.change({ 'scripts.yaml': 'b: 2\n' });
  await assert.rejects(w.repo.revert(one, three, 'Undo'), RevertConflict);
});

test('headAt finds the version at a moment', async (t) => {
  const w = await world(t);
  const log = `${w.at('live')}/.git/logs/HEAD`;
  const [a, b, c] = ['a', 'b', 'c'].map((x) => x.repeat(40));
  writeFileSync(log, `${'0'.repeat(40)} ${a} t <t@t> 1000 +1100\tclone\n${a} ${b} t <t@t> 2000 +1100\tpull\n${b} ${c} t <t@t> 3000 +1100\treset\n`);
  assert.equal(await w.repo.headAt(999), null);
  assert.equal(await w.repo.headAt(1000.5), a);
  assert.equal(await w.repo.headAt(2500), b);
  assert.equal(await w.repo.headAt(9999), c);
  writeFileSync(log, `${a} ${b} t <t@t> 2000 +1100\tpull\n`);
  assert.equal(await w.repo.headAt(1500), a, 'older entries have expired');
  assert.ok(readFileSync(log));
});
