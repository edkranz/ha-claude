import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HomeAssistant } from '../src/ha.js';

test('every dashboard that is a file is loaded, and no other', async () => {
  const ha = new HomeAssistant({ api: '', socket: '', supervisor: '', token: '' });
  const loaded = [];
  ha.ws = async (type, { url_path } = {}) => {
    if (type === 'lovelace/dashboards/list') return [{ mode: 'storage', url_path: 'map' }, { mode: 'yaml', url_path: 'one', filename: 'a.yaml' }, { mode: 'yaml', url_path: 'two', filename: 'b.yaml' }];
    loaded.push(url_path);
    if (url_path === ha.bad) throw new Error('line 3 is wrong');
  };
  assert.deepEqual(await ha.loadDashboard(), { ok: true, message: '' });
  assert.deepEqual(loaded, ['one', 'two']);
  ha.bad = 'two';
  assert.deepEqual(await ha.loadDashboard(), { ok: false, message: 'b.yaml: line 3 is wrong' });
});
