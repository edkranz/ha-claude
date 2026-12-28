// The SSH link to the launcher on the host Mac.
import { spawn } from 'node:child_process';

const LIMIT = 40 * 1024 * 1024;

/** The Mac could not be reached at all. */
export class Unreachable extends Error {}
/** The launcher answered with an error; `code` says which. */
export class LauncherError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export class Mac {
  /** @param {{address: string, key: string, knownHosts: string, user?: string, start?: (command: string) => import('node:child_process').ChildProcess, log?: (text: string) => void}} options */
  constructor({ address, key, knownHosts, user = 'claude', start, log = () => {} }) {
    this.log = log;
    this.start =
      start ??
      ((command) =>
        spawn('ssh', [
          '-T', '-i', key,
          // install.sh pins the Mac's identity. Without that, the first contact does.
          ...['IdentitiesOnly=yes', 'BatchMode=yes', 'StrictHostKeyChecking=accept-new', 'HostKeyAlgorithms=ssh-ed25519', `UserKnownHostsFile=${knownHosts}`, 'ConnectTimeout=10', 'ServerAliveInterval=15', 'ServerAliveCountMax=2'].flatMap((o) => ['-o', o]),
          `${user}@${address}`, command,
        ], { stdio: ['pipe', 'pipe', 'pipe'] }));
  }

  /** Runs one launcher command. @returns {Promise<{answer: object, body: Buffer}>} */
  call(command, input = '', { timeout = 90_000 } = {}) {
    return new Promise((resolve, reject) => {
      const child = this.start(command);
      const chunks = [];
      let size = 0;
      let errors = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Unreachable('The Mac did not answer in time.'));
      }, timeout);
      child.stdout.on('data', (chunk) => {
        size += chunk.length;
        if (size > LIMIT) return child.kill('SIGKILL');
        chunks.push(chunk);
      });
      child.stderr.on('data', (chunk) => (errors = (errors + chunk).slice(-2000)));
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(new Unreachable(error.message));
      });
      child.on('close', () => {
        clearTimeout(timer);
        if (size > LIMIT) return reject(new LauncherError('too-big', 'The Mac sent too much data.'));
        const all = Buffer.concat(chunks);
        const end = all.indexOf(10);
        let answer;
        try {
          answer = JSON.parse(all.subarray(0, end < 0 ? undefined : end).toString());
        } catch {
          return reject(new Unreachable(why(errors)));
        }
        if (answer.error) return reject(new LauncherError(String(answer.error), String(answer.message)));
        resolve({ answer, body: end < 0 ? Buffer.alloc(0) : all.subarray(end + 1) });
      });
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    });
  }

  /** Starts Claude Code in a chat's folder. The result is what the SDK expects back. */
  claude(chat, { args, env }) {
    const child = this.start(`start ${chat}`);
    child.stdin.on('error', () => {});
    child.stdin.write(`${JSON.stringify({ args, env })}\n`);
    // Why it ended is only of use in the add-on's log.
    let errors = '';
    child.stderr.on('data', (chunk) => (errors = (errors + chunk).slice(-1500)));
    child.on('close', (code) => code && errors.trim() && this.log(`Claude on the Mac ended with ${code}: ${errors.trim()}`));
    return child;
  }
}

function why(errors) {
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED/.test(errors)) return "The Mac's identity has changed, so I did not connect. If you reinstalled it, run install.sh again.";
  if (/Permission denied/.test(errors)) return 'The Mac refused the key. Run install.sh again.';
  if (/timed out|No route|refused|unreachable|resolve/i.test(errors)) return 'The Mac cannot be reached. Is it on, and is Remote Login on?';
  return `The Mac cannot be reached${errors ? `: ${errors.trim().split('\n').pop()}` : '.'}`;
}
