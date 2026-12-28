import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { test } from 'node:test';
import { classify, onlyCardVersions } from '../src/classify.js';

const file = (path, mode = '100644') => ({ path, mode, status: 'M' });
const plan = (paths, context) => classify(paths.map((p) => file(p)), context);

test('dashboard and cards need nothing', () => {
  assert.deepEqual(plan(['ui-lovelace.yaml', 'www/group-card.js']), { refuse: [], ask: false, restart: [], reloads: [], tooling: [] });
});

test('automations, scripts, scenes and their blueprints reload once each', () => {
  const p = plan(['automations.yaml', 'blueprints/automation/x/y.yaml', 'scripts.yaml', 'blueprints/script/z.yaml', 'scenes.yaml']);
  assert.deepEqual(p.reloads, ['automation.reload', 'script.reload', 'scene.reload']);
  assert.equal(p.ask, false);
});

test('everything else restarts and asks', () => {
  for (const name of ['configuration.yaml', 'blueprints/template/x.yaml', 'custom_components/a/__init__.py', 'packages/x.yaml', 'deploy.sh.bak', 'x/ui-lovelace.yaml']) {
    const p = plan([name]);
    assert.deepEqual([p.ask, p.restart], [true, [name]], name);
  }
});

test('files Home Assistant does not use ask, without a restart', () => {
  for (const name of ['CLAUDE.md', 'docs/a/b.md', '.claude/settings.json', 'deploy.sh', 'all-devices.py', '.gitignore']) {
    const p = plan([name]);
    assert.deepEqual([p.ask, p.restart, p.tooling], [true, [], [name]], name);
    assert.equal(plan([name], { onMain: () => true }).ask, false, `${name} already on main`);
  }
});

test('links, repositories and secrets are refused', () => {
  assert.match(classify([file('www/x', '120000')]).refuse[0], /link/);
  assert.match(classify([file('www/x', '160000')]).refuse[0], /repository/);
  for (const name of ['secrets.yaml', '.storage/auth', '.storage']) assert.match(plan([name]).refuse[0], /off limits/);
});

const cfg = (minus, plus) => `--- a/configuration.yaml\n+++ b/configuration.yaml\n@@ -1 +1 @@\n${minus.map((l) => `-${l}\n`).join('')}${plus.map((l) => `+${l}\n`).join('')}`;
test('a card version number needs no restart', () => {
  const bump = cfg(['    - url: /local/a.js?v=1'], ['    - url: /local/a.js?v=2']);
  assert.equal(onlyCardVersions(bump), true);
  const p = plan(['configuration.yaml', 'www/a.js'], { configDiff: bump });
  assert.deepEqual([p.ask, p.restart, p.reloads], [false, [], ['lovelace.reload_resources']]);
});

test('anything beyond a version number does', () => {
  for (const diff of [
    '',
    cfg([], ['    - url: /local/new.js?v=1']),
    cfg(['    - url: /local/a.js?v=1'], ['    - url: /local/b.js?v=2']),
    cfg(['    - url: /local/a.js?v=1'], ['    - url: /local/a.js?v=2', 'shell_command:']),
    cfg(['  x: "cat ?v=1"'], ['  x: "cat ?v=2"']),
  ]) assert.equal(onlyCardVersions(diff), false, diff);
});

const script = process.env.DEPLOY_SH ?? '';
test('the table matches deploy.sh', { skip: !existsSync(script) && 'no deploy.sh here' }, () => {
  const block = /while IFS= read -r file; do\n([\s\S]*?)done <<<"\$changed"/.exec(readFileSync(script, 'utf8'))[1];
  const samples = ['ui-lovelace.yaml', 'www/a.js', 'README.md', '.claude/skills/x/SKILL.md', 'deploy.sh', 'all-devices.py', '.gitignore', 'automations.yaml', 'scripts.yaml',
    'scenes.yaml', 'blueprints/automation/a.yaml', 'blueprints/script/a.yaml', 'blueprints/template/a.yaml', 'configuration.yaml', 'custom_components/x.py'];
  for (const name of samples) {
    const out = execFileSync('bash', ['-c', `reloads="" needs_restart=""; add_reload() { reloads="$reloads$1"; }; while IFS= read -r file; do ${block} done <<<"$1"; echo "$reloads|$needs_restart"`, '_', name]).toString().trim();
    const p = plan([name]);
    assert.equal(`${p.reloads.join('')}|${p.restart.map((r) => ` ${r}`).join('')}`, out, name);
  }
});
