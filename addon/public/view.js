// Turns the stream of events into what the chat shows. No page code in here,
// so it can be tested without a browser.

/** Tools whose result is a card, so they are not listed as steps too. */
const HIDDEN = /^mcp__home__(deploy|restart|ask|call_service)$/;

export class View {
  constructor() {
    this.items = [];
    this.last = 0;
    this.status = '';
    this.cards = new Map();
    this.tools = new Map();
  }

  /** Adds one event. @returns {object|null} the item that is new or has changed */
  apply(event) {
    if (event.seq <= this.last) return null;
    this.last = event.seq;
    if (['text', 'tool', 'deploy', 'done', 'error', 'note', 'card'].includes(event.type)) this.status = '';
    switch (event.type) {
      case 'user':
      case 'text':
      case 'note':
      case 'error':
        return this.add(event);
      case 'status':
        this.status = event.text;
        return null;
      case 'tool': {
        if (HIDDEN.test(event.name)) return null;
        let steps = this.items.at(-1);
        if (steps?.type !== 'steps') steps = this.add({ type: 'steps', seq: event.seq, steps: [] });
        const step = { id: event.id, name: event.name, label: event.label, detail: event.detail, result: null, failed: false };
        steps.steps.push(step);
        this.tools.set(event.id, { step, steps });
        return steps;
      }
      case 'tool_done': {
        const found = this.tools.get(event.id);
        if (!found) return null;
        Object.assign(found.step, { result: event.text, failed: event.failed });
        return found.steps;
      }
      case 'card': {
        const card = this.add({ ...event, status: 'open' });
        this.cards.set(event.request, card);
        return card;
      }
      case 'card_update': {
        const card = this.cards.get(event.request);
        if (!card) return null;
        const { status, message, answers, shown = false } = event;
        // `shown`: the deploy card right after it says how it went.
        return Object.assign(card, { status, shown }, message === undefined ? {} : { message }, answers === undefined ? {} : { answers });
      }
      case 'deploy': {
        const deploy = this.add({ ...event, undone: false });
        const target = event.undoes && ['live', 'unsaved'].includes(event.state) && this.items.find((i) => i.type === 'deploy' && i.commit === event.undoes);
        if (target) {
          target.undone = true;
          return [target, deploy];
        }
        return deploy;
      }
      case 'saved': {
        const deploy = this.items.find((i) => i.type === 'deploy' && i.commit === event.commit && i.state === 'unsaved');
        if (deploy) deploy.state = 'live';
        return deploy ?? null;
      }
      default:
        return null;
    }
  }

  add(item) {
    this.items.push(item);
    return item;
  }

  get openCard() {
    return this.items.findLast((i) => i.type === 'card' && i.status === 'open') ?? null;
  }
}

/** The words on a deploy card. An undo can itself be undone, which is a redo. */
export function describeDeploy({ state, stuck, summary, undoes, redo, undone }) {
  const undo = undoes && !redo;
  const label = undone ? (undo ? 'Redone' : 'Undone') : { live: undo ? 'Undone' : 'Live', unsaved: `${undo ? 'Undone' : 'Live'}, not saved to GitHub yet`, moved: 'Not live: something else changed first', busy: 'Not live' }[state] ?? (stuck ? 'Needs your help' : 'Did not work, so nothing changed');
  return { label, text: redo ? `Redone: ${summary}` : undo ? `Undid: ${summary}` : summary, button: undo ? 'Redo' : 'Undo' };
}

const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "Read 2 files, edited 1, ran 3 commands" */
export function summarise(steps) {
  const of = (...names) => steps.filter((s) => names.includes(s.name)).length;
  const read = of('Read');
  const edited = new Set(steps.filter((s) => s.name === 'Edit' || s.name === 'Write').map((s) => s.label.replace(/^\w+ /, ''))).size;
  const ran = of('Bash');
  const searched = of('Glob', 'Grep');
  const web = of('WebFetch', 'WebSearch');
  const home = steps.filter((s) => s.name.startsWith('mcp__home__')).length;
  const parts = [
    read && `read ${count(read, 'file')}`,
    searched && `searched ${count(searched, 'time')}`,
    home && 'looked at your home',
    web && 'looked online',
    edited && `edited ${count(edited, 'file')}`,
    ran && `ran ${count(ran, 'command')}`,
  ].filter(Boolean);
  const text = parts.join(', ') || count(steps.length, 'step');
  return text[0].toUpperCase() + text.slice(1);
}

/** Splits a git diff into files, each with its lines. */
export function splitDiff(diff) {
  const files = [];
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) files.push({ name: line.slice(line.lastIndexOf(' b/') + 3), lines: [] });
    else if (files.length && !/^(index |--- |\+\+\+ |(new|deleted) file|old mode|new mode)/.test(line)) {
      const kind = { '+': 'plus', '-': 'minus', '@': 'place' }[line[0]] ?? '';
      if (line || kind) files.at(-1).lines.push({ kind, text: line });
    }
  }
  return files;
}
