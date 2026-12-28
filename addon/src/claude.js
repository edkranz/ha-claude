// One running Claude Code process, driven through the Agent SDK.
import path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';

const BUILT_IN = ['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'WebFetch', 'WebSearch'];
// The same limits as the managed settings on the Mac, which are the ones that count.
const SANDBOX = {
  enabled: true,
  failIfUnavailable: true,
  allowUnsandboxedCommands: false,
  autoAllowBashIfSandboxed: true,
  network: { allowedDomains: ['home-assistant.io', '*.home-assistant.io', 'github.com', 'api.github.com', '*.githubusercontent.com'] },
};

const clip = (text, length) => (text.length > length ? `${text.slice(0, length)}…` : text);

/**
 * Asked only about what Claude Code does not allow by itself. It allows file changes inside the
 * chat's folder ("acceptEdits"), and it runs on the Mac, so it sees where links really lead.
 * A change that still gets here leads out of the folder, or to a protected file such as .git.
 */
export function permit(name, input) {
  if (name.startsWith('mcp__home__')) return null;
  if (!BUILT_IN.includes(name)) return `${name} is not available here.`;
  if (name === 'Bash' && input.dangerouslyDisableSandbox) return 'Commands only run inside the sandbox.';
  if (name === 'Edit' || name === 'Write') return 'You can only change files in your own folder, not through links, and not git\'s own files.';
  return null;
}

/** A short line for the page, and the detail behind it. */
export function describe(name, input, folder) {
  const short = (file) => String(file ?? '').replace(`${folder}/`, '');
  const by = {
    Bash: () => [input.description || clip(String(input.command), 80), input.command],
    Read: () => [`Read ${short(input.file_path)}`],
    Write: () => [`Wrote ${short(input.file_path)}`, clip(String(input.content ?? ''), 4000)],
    Edit: () => [`Edited ${short(input.file_path)}`, `${clip(String(input.old_string ?? ''), 2000).replace(/^/gm, '- ')}\n${clip(String(input.new_string ?? ''), 2000).replace(/^/gm, '+ ')}`],
    Glob: () => [`Looked for ${input.pattern}`],
    Grep: () => [`Searched for ${clip(String(input.pattern), 60)}`],
    WebFetch: () => [`Opened ${input.url}`],
    WebSearch: () => [`Searched the web for ${input.query}`],
    mcp__home__states: () => ['Looked at states', input.search ?? input.entity_ids?.join('\n')],
    mcp__home__history: () => ['Looked at history', input.entity_ids?.join('\n')],
    mcp__home__log: () => ['Read the Home Assistant log', input.search],
    mcp__home__services: () => ['Looked up services', input.domain],
    mcp__home__registry: () => [`Looked up ${input.kind} list`, input.search],
    mcp__home__template: () => ['Tested a template', input.template],
    mcp__home__secret_names: () => ['Listed secret names'],
    mcp__home__call_service: () => [`Service ${input.domain}.${input.service}`, JSON.stringify({ data: input.data, target: input.target }, null, 2)],
    mcp__home__deploy: () => ['Deploying', input.summary],
    mcp__home__restart: () => ['Asked for a restart', input.reason],
    mcp__home__ask: () => ['Asked a question'],
  }[name];
  const [label, detail = ''] = by ? by() : [name];
  return { label: String(label), detail: String(detail ?? '') };
}

const PROBLEMS = {
  authentication_failed: "Claude's login on the Mac no longer works. Run `install.sh --login` on your computer to save a new one.",
  billing_error: 'Claude reports a billing problem with the account.',
  overloaded: 'Claude is overloaded right now. Try again in a minute.',
};

export class ClaudeSession {
  /**
   * @param {object} options
   * @param {(spawn: {args: string[], env: object}) => import('node:child_process').ChildProcess} options.start
   * @param {string} options.folder the chat's folder on the Mac
   * @param {{session: (id: string) => void, draft: (text: string) => void, text: (text: string) => void,
   *   tool: (tool: object) => void, toolDone: (result: object) => void, limit: (info: object) => void, status: (text: string) => void}} options.on
   */
  constructor({ start, folder, server, systemPrompt, model, resume, on, queryFn = query }) {
    this.on = on;
    this.folder = folder;
    this.ended = false;
    this.inbox = [];
    this.wake = () => {};
    this.turnEnd = null;
    this.query = queryFn({
      prompt: this.messages(),
      options: {
        cwd: folder,
        pathToClaudeCodeExecutable: '/usr/local/lib/ha-claude/claude',
        spawnClaudeCodeProcess: ({ args, env }) => start({ args, env }),
        settingSources: [],
        settingsDelivery: 'initialize',
        strictMcpConfig: true,
        mcpServers: { home: server },
        tools: BUILT_IN,
        allowedTools: ['mcp__home__*'],
        permissionMode: 'acceptEdits',
        canUseTool: async (name, input) => {
          const refused = permit(name, input);
          return refused ? { behavior: 'deny', message: refused } : { behavior: 'allow', updatedInput: input };
        },
        sandbox: SANDBOX,
        systemPrompt: { type: 'preset', preset: 'claude_code', append: systemPrompt, snapshot: false },
        includePartialMessages: true,
        ...(model ? { model } : {}),
        ...(resume ? { resume } : {}),
      },
    });
    this.reading = this.read();
  }

  async *messages() {
    while (!this.ended) {
      while (this.inbox.length) yield this.inbox.shift();
      await new Promise((resolve) => (this.wake = resolve));
    }
  }

  /**
   * Sends one message and waits until Claude has finished with it.
   * @returns {Promise<{ok: boolean, error?: string, lost?: boolean, noSession?: boolean}>}
   */
  turn(content) {
    if (this.ended) return Promise.resolve({ ok: false, lost: true, error: 'The connection to the Mac was lost.' });
    return new Promise((resolve) => {
      this.turnEnd = resolve;
      this.problem = null;
      this.draft = '';
      this.inbox.push({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null });
      this.wake();
    });
  }

  finishTurn(result) {
    const end = this.turnEnd;
    this.turnEnd = null;
    end?.(result);
  }

  async read() {
    let error = null;
    try {
      for await (const message of this.query) this.take(message);
    } catch (e) {
      error = e;
    }
    this.ended = true;
    this.wake();
    const text = String(error?.message ?? '');
    this.finishTurn({ ok: false, lost: true, noSession: /No conversation found/i.test(text), error: 'The connection to the Mac was lost.', detail: text });
  }

  take(message) {
    if (message.parent_tool_use_id) return;
    if (message.type === 'system') {
      if (message.subtype === 'init') {
        this.on.session(message.session_id);
        this.on.model?.(message.model);
      } else if (message.subtype === 'api_retry') this.on.status('Claude is slow to answer. Trying again');
      else if (message.subtype === 'status' && message.status === 'compacting') this.on.status('Tidying up a long chat');
    } else if (message.type === 'stream_event') {
      const { event } = message;
      if (event.type === 'content_block_start' && event.content_block.type === 'text') this.draft = '';
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') this.on.draft((this.draft += event.delta.text));
    } else if (message.type === 'assistant') {
      if (message.error) this.problem = message.error;
      for (const block of message.message.content) {
        if (block.type === 'text' && block.text.trim() && !message.error) this.on.text(block.text);
        if (block.type === 'tool_use') this.on.tool({ id: block.id, name: block.name, ...describe(block.name, block.input, this.folder) });
      }
    } else if (message.type === 'user' && Array.isArray(message.message.content)) {
      for (const block of message.message.content) {
        if (block.type !== 'tool_result') continue;
        const text = Array.isArray(block.content) ? block.content.map((c) => c.text ?? '').join('\n') : String(block.content ?? '');
        this.on.toolDone({ id: block.tool_use_id, failed: Boolean(block.is_error), text: clip(text, 2000) });
      }
    } else if (message.type === 'rate_limit_event') this.on.limit(message.rate_limit_info);
    else if (message.type === 'result') {
      const text = [message.result, ...(message.errors ?? [])].filter(Boolean).join('\n');
      if (!message.is_error) return this.finishTurn({ ok: true });
      this.finishTurn({ ok: false, noSession: /No conversation found/i.test(text), error: PROBLEMS[this.problem] ?? (text || 'Claude stopped with an error.'), kind: this.problem });
    }
  }

  async models() {
    return (await this.query.supportedModels()).map(({ value, displayName, description }) => ({ value, name: displayName, description }));
  }

  /** Stop: ask nicely, then cut the connection. The launcher cleans up on the Mac. */
  async interrupt(grace = 5000) {
    if (!this.turnEnd) return; // between turns: the caller does not start the next one
    const timer = setTimeout(() => this.close(), grace);
    const watch = this.turnEnd;
    await this.query.interrupt().catch(() => {});
    await new Promise((resolve) => {
      const check = setInterval(() => {
        if (this.turnEnd === watch && !this.ended) return;
        clearInterval(check);
        resolve();
      }, 50);
    });
    clearTimeout(timer);
  }

  close() {
    this.ended = true;
    this.wake();
    try {
      this.query.close();
    } catch {}
    this.finishTurn({ ok: false, lost: true, error: 'Stopped.' });
  }
}
