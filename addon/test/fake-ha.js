import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** Behaves like Home Assistant reading the live folder. Words in the files make it fail. */
export class FakeHA {
  constructor(live, started = Date.now() / 1000 - 1000) {
    this.live = live;
    this.calls = [];
    this.checks = 0;
    this.start(started);
  }

  file(name) {
    return readFileSync(path.join(this.live, name), 'utf8');
  }

  start(started = Date.now() / 1000) {
    this.loaded = { config: this.file('configuration.yaml'), automations: this.file('automations.yaml') };
    writeFileSync(path.join(this.live, '.ha_run.lock'), JSON.stringify({ start_ts: started }));
    this.up = !this.loaded.config.includes('WONT_START');
    this.recovery = this.loaded.config.includes('RECOVERY');
    this.outside = !this.loaded.config.includes('NO_OUTSIDE');
  }

  async config() {
    if (!this.up) throw new Error('refused');
    const lost = this.loaded.config.includes('LOSES_HUE');
    return { state: 'RUNNING', recovery_mode: this.recovery, components: ['frontend', 'hassio', 'mobile_app', ...(lost ? [] : ['hue'])], external_url: 'https://home.test' };
  }

  async checkConfig() {
    this.checks++;
    const bad = this.file('configuration.yaml').includes('BAD_CHECK') || this.file('automations.yaml').includes('BAD_CHECK');
    return { ok: !bad, message: bad ? 'line 3 is wrong' : '', warnings: this.file('automations.yaml').includes('ODD') ? 'odd trigger' : '' };
  }

  async loadDashboard() {
    const bad = this.file('ui-lovelace.yaml').includes('BAD_DASH');
    return { ok: !bad, message: bad ? 'cannot parse' : '' };
  }

  async callService(domain, service, data, target) {
    this.calls.push(`${domain}.${service}`);
    if (this.failService === `${domain}.${service}` && this.file('automations.yaml').includes('BAD_RELOAD')) throw new Error('boom');
    if (domain === 'automation') this.loaded.automations = this.file('automations.yaml');
    return { response: null, data, target };
  }

  async restart() {
    this.calls.push('restart');
    if (this.ignoreRestart) return;
    this.start();
  }

  visit = async (url) => {
    if (url.startsWith('https://api.github.com')) return this.internetDown ? 0 : 200;
    return this.outside && !this.internetDown ? 200 : 502;
  };
}
