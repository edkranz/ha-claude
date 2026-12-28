// The tools Claude gets for the home. They run here, in the gatekeeper.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { Blocked } from './deployer.js';
import { SplitError } from './git.js';
import { LauncherError } from './remote.js';
import { refusedService } from './requests.js';

const LIMIT = 40_000;
const WAIT = 'A card is now waiting for the user. End your turn now: the answer will arrive as your next message.';
const object = z.object({}).catchall(z.unknown());

/** Hides anything in secrets.yaml from text that goes to Claude. */
export async function secrets(live) {
  let text = '';
  try {
    text = await readFile(path.join(live, 'secrets.yaml'), 'utf8');
  } catch {}
  const names = [];
  const values = [];
  for (const line of text.split('\n')) {
    const match = /^([\w-]+)\s*:\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    names.push(match[1]);
    // A quoted value may contain a " #", which starts a comment anywhere else.
    const quoted = /^(["'])(.*)\1(\s+#.*)?$/.exec(match[2]);
    const value = quoted ? quoted[2] : match[2].replace(/\s+#.*$/, '');
    if (value.length >= 5) values.push(value);
  }
  values.sort((a, b) => b.length - a.length);
  return { names, redact: (string) => values.reduce((s, value) => s.replaceAll(value, '[secret]'), string) };
}

const PRIVATE = new Set(['access_token', 'entity_picture', 'token', 'password', 'api_key']);
const clean = (attributes) => Object.fromEntries(Object.entries(attributes).filter(([key]) => !PRIVATE.has(key)));
const search = (text) => {
  const words = (text ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  return (value) => words.every((w) => value.toLowerCase().includes(w));
};

/**
 * @param {object} context
 * @param {string} context.chat
 * @param {(chat: string) => Promise<{conflicts: string[]}>} context.sync brings the chat's folder up to date
 */
export function buildTools({ chat, store, ha, mac, repo, deployer, requests, sync, live }) {
  const answer = (text, isError = false) => ({ content: [{ type: 'text', text }], isError });

  /** Every tool: catch errors, hide secrets, cap the length. */
  const define = (name, description, shape, run, hints = {}) =>
    tool(
      name,
      description,
      shape,
      async (input) => {
        const { redact } = await secrets(live);
        try {
          const result = await run(input);
          const text = redact(typeof result === 'string' ? result : JSON.stringify(result));
          return answer(text.length > LIMIT ? `${text.slice(0, LIMIT)}\n[Cut off. Narrow it down with a filter.]` : text);
        } catch (error) {
          return answer(redact(error.message), true);
        }
      },
      { annotations: hints },
    );
  const read = { readOnlyHint: true };

  return [
    define(
      'states',
      'Current states in Home Assistant. Give words to search for (entity ID, name or state), or exact entity IDs. Attributes are included for up to 20 matches.',
      { search: z.string().optional(), entity_ids: z.array(z.string()).optional() },
      async ({ search: words, entity_ids: ids }) => {
        const matches = search(words);
        const found = (await ha.ws('get_states')).filter((s) => (ids?.length ? ids.includes(s.entity_id) : matches(`${s.entity_id} ${s.attributes.friendly_name ?? ''} ${s.state}`)));
        if (found.length <= 20) return found.map((s) => ({ entity_id: s.entity_id, state: s.state, last_changed: s.last_changed, attributes: clean(s.attributes) }));
        return found.map((s) => `${s.entity_id}\t${s.state}\t${s.attributes.friendly_name ?? ''}`).join('\n');
      },
      read,
    ),
    define(
      'history',
      'Past states of up to 5 entities, newest last.',
      { entity_ids: z.array(z.string()).min(1).max(5), hours: z.number().min(0.1).max(240).default(24) },
      async ({ entity_ids, hours }) => {
        const result = await ha.ws('history/history_during_period', { start_time: new Date(Date.now() - hours * 3_600_000).toISOString(), entity_ids, minimal_response: true, no_attributes: true });
        return Object.entries(result)
          .map(([id, rows]) => `${id}\n${rows.slice(-400).map((r) => `${new Date((r.lc ?? r.lu) * 1000).toISOString()} ${r.s}`).join('\n')}`)
          .join('\n\n') || 'No history for that time.';
      },
      read,
    ),
    define(
      'log',
      "Home Assistant's log, newest last. Give words to keep only matching lines.",
      { lines: z.number().int().min(10).max(1000).default(200), search: z.string().optional() },
      async ({ lines, search: words }) => {
        const matches = search(words);
        return (await ha.coreLog(lines)).split('\n').filter(matches).join('\n') || 'Nothing in the log matches.';
      },
      read,
    ),
    define(
      'services',
      'Services (actions) Home Assistant offers. Without a domain, lists the names; with one, gives their fields.',
      { domain: z.string().optional() },
      async ({ domain }) => {
        const all = await ha.ws('get_services');
        if (!domain) return Object.entries(all).map(([d, s]) => `${d}: ${Object.keys(s).join(', ')}`).join('\n');
        return all[domain] ?? `There is no domain ${domain}.`;
      },
      read,
    ),
    define(
      'registry',
      'The registries: areas, floors, labels, devices or entities, with IDs, rooms and integrations.',
      { kind: z.enum(['area', 'floor', 'label', 'device', 'entity']), search: z.string().optional() },
      async ({ kind, search: words }) => {
        const matches = search(words);
        const keep = { device: ['id', 'name', 'name_by_user', 'manufacturer', 'model', 'area_id', 'disabled_by'], entity: ['entity_id', 'name', 'original_name', 'platform', 'device_id', 'area_id', 'disabled_by', 'hidden_by'] }[kind];
        return (await ha.ws(`config/${kind}_registry/list`))
          .map((row) => (keep ? Object.fromEntries(keep.filter((k) => row[k] != null).map((k) => [k, row[k]])) : row))
          .filter((row) => matches(JSON.stringify(row)))
          .map((row) => JSON.stringify(row))
          .join('\n') || 'Nothing matches.';
      },
      read,
    ),
    define('template', 'Renders a Jinja2 template in Home Assistant, to test it.', { template: z.string().max(20_000) }, ({ template }) => ha.rest('POST', '/template', { template }, { text: true, timeout: 20_000 }), read),
    define('secret_names', 'The names in secrets.yaml, for use with !secret. Values are never shown.', {}, async () => (await secrets(live)).names.join('\n') || 'There are none.', read),
    define(
      'call_service',
      'Calls a Home Assistant service (action), such as light.turn_on. The user is asked first, unless they allowed this service in this chat.',
      { domain: z.string(), service: z.string(), data: object.optional(), target: object.optional(), why: z.string().max(200).describe('A few plain words for the user on what this does') },
      async ({ why, ...call }) => {
        const refused = refusedService(call.domain, call.service);
        if (refused) throw new Error(refused);
        const name = `${call.domain}.${call.service}`;
        if (!(await ha.ws('get_services'))[call.domain]?.[call.service]) throw new Error(`There is no service ${name}.`);
        if (store.chat(chat).allowed?.includes(name)) {
          const result = await requests.call(call);
          store.add(chat, 'note', { text: `Called ${name}: ${why}` });
          return result;
        }
        if (store.openRequest(chat)) return `There is already a card waiting, so this was not filed. Ask again after it is answered. ${WAIT}`;
        requests.file(chat, 'service', { summary: why, name, target: call.target ?? null, data: call.data ?? null }, call);
        return WAIT;
      },
    ),
    define(
      'deploy',
      'Puts every change in your folder live, after checking it. Dashboard, automation, script, scene and www changes go live at once. Anything else asks the user first. If it fails, everything goes back by itself and you get the error. Nothing is live until you call this.',
      { summary: z.string().min(3).max(120).describe('One plain sentence for the user and the git history, such as "Move the washer card below the filters"') },
      async ({ summary }) => {
        if (store.openRequest(chat)) return `There is already a card waiting. ${WAIT}`;
        let conflicts;
        try {
          ({ conflicts } = await sync(chat));
        } catch (error) {
          if (error instanceof Blocked || error instanceof SplitError) throw new Error(`Deploys are blocked, and the user has to fix it: ${error.message}`);
          throw error;
        }
        if (conflicts.length) return `Someone else changed the same lines. Fix the conflict markers in ${conflicts.join(', ')}, then call deploy again.`;
        const parent = await deployer.latest();
        let exported;
        try {
          exported = await mac.call(`export ${chat}`, summary);
        } catch (error) {
          if (error instanceof LauncherError && error.code === 'nothing') return 'There is nothing to deploy: your folder matches what is live.';
          throw error;
        }
        const commit = await repo.importBundle(exported.body, exported.answer.commit, parent);
        const prepared = await deployer.prepare(commit);
        if (prepared.moved) return 'Something else went live just now. Call deploy again.';
        if (!prepared.changes.length) return 'There is nothing to deploy: your folder matches what is live.';
        if (prepared.plan.refuse.length) throw new Error(`Not allowed: ${prepared.plan.refuse.join('; ')}.`);
        if (prepared.plan.ask) {
          requests.fileDeploy(chat, prepared, { summary });
          return `${prepared.plan.restart.length ? 'This needs a restart.' : 'This changes files that the user approves by hand.'} ${WAIT}`;
        }
        return requests.goLive(chat, prepared, { summary });
      },
    ),
    define('restart', 'Asks the user to restart Home Assistant, with nothing to deploy. If it does not come back, the last working version is restored.', { reason: z.string().max(200) }, async ({ reason }) => {
      if (store.openRequest(chat)) return `There is already a card waiting. ${WAIT}`;
      await requests.fileRestart(chat, reason, await repo.takeInLive());
      return WAIT;
    }),
    define(
      'ask',
      'Asks the user one to four questions, shown as buttons. They can also type an answer.',
      { questions: z.array(z.object({ question: z.string().max(300), options: z.array(z.string().max(80)).min(2).max(5), several: z.boolean().optional().describe('More than one can be picked') })).min(1).max(4) },
      async ({ questions }) => {
        if (store.openRequest(chat)) return `There is already a card waiting, so this was not asked. ${WAIT}`;
        requests.file(chat, 'question', { questions }, { questions });
        return WAIT;
      },
    ),
  ];
}

export const buildServer = (context) => createSdkMcpServer({ name: 'home', version: '1.0.0', tools: buildTools(context), alwaysLoad: true, timeout: 15 * 60_000 });
