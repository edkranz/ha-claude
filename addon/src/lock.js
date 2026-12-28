// The lock shared with deploy.sh: a folder in the live repo's .git.
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const ABANDONED = 15 * 60; // seconds
const ME = 'add-on';

export class Locked extends Error {}

export class DeployLock {
  constructor(live) {
    this.dir = path.join(live, '.git', 'claude-deploy.lock');
    this.owner = path.join(this.dir, 'owner');
  }

  /** The `owner` file holds "<unix time> <name>". */
  async holder() {
    try {
      const [, time, name] = /^(\d+) (.*)/.exec(await readFile(this.owner, 'utf8'));
      return { time: Number(time), name: name.trim() };
    } catch {
      return null;
    }
  }

  stamp() {
    return writeFile(this.owner, `${Math.floor(Date.now() / 1000)} ${ME}\n`);
  }

  async take() {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await mkdir(this.dir);
        await this.stamp();
        this.timer = setInterval(() => this.stamp().catch(() => {}), 60_000);
        this.timer.unref();
        return;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      let holder = await this.holder();
      if (!holder) {
        // Someone is between making the folder and signing it.
        await new Promise((r) => setTimeout(r, 1500));
        holder = await this.holder();
      }
      const age = holder ? Date.now() / 1000 - holder.time : Infinity;
      // One gatekeeper runs at a time, so its own old lock is left over.
      if (holder && holder.name !== ME && age < ABANDONED) throw new Locked(`${holder.name} is deploying right now. Try again in a few minutes.`);
      const aside = `${this.dir}.${process.pid}.${Date.now()}`;
      await rename(this.dir, aside).catch(() => {});
      await rm(aside, { recursive: true, force: true });
    }
    throw new Locked('Another deploy is running. Try again in a few minutes.');
  }

  async release() {
    clearInterval(this.timer);
    if ((await this.holder())?.name === ME) await rm(this.dir, { recursive: true, force: true });
  }
}
