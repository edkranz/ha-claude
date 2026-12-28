// Decides what a set of changed files needs.

const RELOADS = [
  [/^automations\.yaml$/, 'automation.reload'],
  [/^scripts\.yaml$/, 'script.reload'],
  [/^scenes\.yaml$/, 'scene.reload'],
  [/^blueprints\/automation\//, 'automation.reload'],
  [/^blueprints\/script\//, 'script.reload'],
];
const LIVE_AT_ONCE = [/^ui-lovelace\.yaml$/, /^www\//];
// Home Assistant does not use these, but the user's own computer may obey or run them.
const TOOLING = [/\.md$/, /^\.claude\//, /^\.github\//, /^[^/]+\.(sh|py)$/, /^\.gitignore$/];
const OFF_LIMITS = [/^secrets\.yaml$/, /^\.storage(\/|$)/, /^\.git(\/|$)/];

const matches = (rules, file) => rules.some((rule) => rule.test(file));

/** True if a configuration.yaml diff only changes `?v=` numbers. */
export function onlyCardVersions(diff) {
  const lines = diff.split('\n').filter((l) => /^[-+]/.test(l) && !/^(---|\+\+\+) /.test(l));
  const side = (sign) => lines.filter((l) => l[0] === sign).map((l) => l.slice(1));
  const plain = (list) => list.map((l) => l.replace(/\?v=\d+/g, '?v=')).join('\n');
  return lines.length > 0 && lines.every((l) => /^.\s*- url: \/local\/\S+\?v=\d+\s*$/.test(l)) && plain(side('-')) === plain(side('+'));
}

/**
 * @param {{path: string, status: string, mode: string}[]} changes
 * @param {{configDiff?: string, onMain?: (path: string) => boolean}} [context]
 *   configDiff: the diff of configuration.yaml, if it changed.
 *   onMain: whether this exact version of a file is already on `main`.
 */
export function classify(changes, { configDiff = '', onMain = () => false } = {}) {
  const plan = { refuse: [], ask: false, restart: [], reloads: [], tooling: [] };
  const reload = (service) => plan.reloads.includes(service) || plan.reloads.push(service);
  for (const { path, mode } of changes) {
    if (mode === '120000') plan.refuse.push(`${path} is a link to another file`);
    else if (mode === '160000') plan.refuse.push(`${path} is another repository`);
    else if (matches(OFF_LIMITS, path)) plan.refuse.push(`${path} is off limits`);
    else if (matches(TOOLING, path)) plan.tooling.push(path);
    else if (matches(LIVE_AT_ONCE, path)) continue;
    else if (path === 'configuration.yaml' && onlyCardVersions(configDiff)) reload('lovelace.reload_resources');
    else {
      const rule = RELOADS.find(([pattern]) => pattern.test(path));
      if (rule) reload(rule[1]);
      else plan.restart.push(path);
    }
  }
  plan.ask = plan.restart.length > 0 || plan.tooling.some((file) => !onMain(file));
  return plan;
}
