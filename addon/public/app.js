import { markdown } from './markdown.js';
import { describeDeploy, splitDiff, summarise, View } from './view.js';

const $ = (id) => document.getElementById(id);
const ARROW = $('send-icon').getAttribute('d');
const SQUARE = 'M7 7h10v10H7z';
const IDEAS = ['Is everything at home working?', 'Tidy up the dashboard', 'What do my automations do?'];
const PHOTO_SIZE = 1568;

let socket = null;
let retry = 0;
let state = { chats: [], models: [], open: null };
let current = null; // chat ID
let view = new View();
let nodes = new Map(); // item -> element
let pickedFirst = false;
let ready = false;
const photos = []; // {name, url}
const saved = (key, value) => {
  try {
    if (value === undefined) return localStorage.getItem(`ha-claude-${key}`) ?? '';
    if (value) localStorage.setItem(`ha-claude-${key}`, value);
    else localStorage.removeItem(`ha-claude-${key}`);
  } catch {}
  return '';
};

const el = (tag, props = {}, ...children) => {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') element.className = value;
    else if (key.startsWith('on')) element.addEventListener(key.slice(2), value);
    else if (key.includes('-') || key === 'role') element.setAttribute(key, value);
    else element[key] = value;
  }
  element.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
  return element;
};

// --- talking to the gatekeeper ---

async function post(name, data = {}) {
  try {
    const response = await fetch(`api/${name}`, { method: 'POST', headers: { 'X-HA-Claude': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    if (!response.ok) throw new Error([401, 403].includes(response.status) ? 'Your session ended. Close and reopen Claude in the sidebar.' : await response.text());
    return await response.json();
  } catch (error) {
    toast(error instanceof TypeError ? 'No connection. Nothing was sent.' : error.message);
    return null;
  }
}

function connect() {
  clearTimeout(retry);
  socket?.close();
  const address = new URL('events', location.href);
  address.protocol = address.protocol.replace('http', 'ws');
  const mine = (socket = new WebSocket(address));
  mine.onopen = () => {
    $('offline').hidden = true;
    watch();
  };
  mine.onmessage = ({ data }) => mine === socket && receive(JSON.parse(data));
  mine.onclose = () => {
    if (mine !== socket) return;
    $('offline').hidden = false;
    retry = setTimeout(connect, document.hidden ? 15000 : 1500);
  };
}

const say = (message) => socket?.readyState === WebSocket.OPEN && socket.send(JSON.stringify(message));
const watch = () => current && say({ type: 'watch', chat: current, after: view.last, visible: !document.hidden });

function receive(message) {
  if (message.type === 'state') {
    state = message;
    if (!pickedFirst) {
      pickedFirst = true;
      const known = (id) => state.chats.some((c) => c.id === id) && id;
      show(known(state.open) || known(saved('chat')) || state.chats[0]?.id || null);
    } else if (current && !state.chats.some((c) => c.id === current)) show(state.chats[0]?.id ?? null);
    else if (state.open && state.open !== current && document.hidden) show(state.open);
    render();
  } else if (message.type === 'event' && message.event.chat === current) {
    const changed = view.apply(message.event);
    for (const item of [changed].flat().filter(Boolean)) draw(item);
    renderFoot();
  } else if (message.type === 'ready' && message.chat === current) {
    ready = true;
    draft(message.draft);
    render();
    if (atEnd) toEnd();
  } else if (message.type === 'draft' && message.chat === current) draft(message.text);
}

// --- showing a chat ---

let atEnd = true;
const scroll = $('scroll');
const toEnd = () => (scroll.scrollTop = scroll.scrollHeight);
let lastTop = 0;
scroll.addEventListener('scroll', () => {
  // Only the reader scrolling up lets go of the end. New content alone does not.
  if (scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 60) atEnd = true;
  else if (scroll.scrollTop < lastTop - 2) atEnd = false;
  lastTop = scroll.scrollTop;
  $('down').hidden = atEnd;
}, { passive: true });
new ResizeObserver(() => atEnd && toEnd()).observe($('log'));
new ResizeObserver(() => atEnd && toEnd()).observe($('draft'));
new ResizeObserver(() => atEnd && toEnd()).observe(scroll);
$('down').onclick = toEnd;

function show(chat) {
  if (current) saved(`text-${current}`, $('text').value);
  current = chat;
  saved('chat', chat ?? '');
  view = new View();
  nodes = new Map();
  ready = !chat;
  atEnd = true;
  $('log').replaceChildren();
  draft('');
  photos.length = 0;
  drawPhotos();
  $('text').value = chat ? saved(`text-${chat}`) : '';
  grow();
  watch();
  render();
}

const chatNow = () => state.chats.find((c) => c.id === current);

function render() {
  const chat = chatNow();
  $('title').textContent = chat?.title ?? 'Claude';
  $('empty').hidden = !ready || view.items.length > 0;
  $('chats').replaceChildren(...state.chats.map(chatRow));
  const options = [el('option', { value: '', textContent: 'Default' }), ...state.models.filter((m) => m.value !== 'default').map((m) => el('option', { value: m.value, textContent: m.name }))];
  $('model').replaceChildren(...options);
  $('model').value = chat?.model ?? '';
  $('model-row').hidden = !chat || state.models.length === 0;
  renderFoot();
}

function renderFoot() {
  const chat = chatNow();
  const busy = chat?.status === 'working' || chat?.status === 'queued';
  $('empty').hidden = !ready || view.items.length > 0;
  $('working').hidden = !busy && !view.status;
  $('working-text').textContent = chat?.status === 'queued' ? 'Waiting for another chat to finish' : view.status || 'Working';
  const open = view.openCard;
  $('hint').hidden = !(open && ($('text').value.trim() || photos.length));
  $('hint').textContent = open?.kind === 'question' ? 'Sending this replaces the buttons above.' : 'Sending this withdraws the request above.';
  const stop = busy && !$('text').value.trim() && !photos.length;
  $('send').setAttribute('aria-label', stop ? 'Stop' : 'Send');
  $('send-icon').setAttribute('d', stop ? SQUARE : ARROW);
  $('send').disabled = !stop && !$('text').value.trim() && !photos.length;
}

function draw(item) {
  const fresh = drawItem[item.type](item);
  const old = nodes.get(item);
  // Keep open whatever the reader had open.
  if (old) {
    const were = [...old.querySelectorAll('details')].map((d) => d.open);
    if (old.tagName === 'DETAILS') fresh.open = old.open;
    [...fresh.querySelectorAll('details')].forEach((d, i) => (d.open = were[i] ?? false));
    old.replaceWith(fresh);
  } else $('log').append(fresh);
  nodes.set(item, fresh);
}

function draft(text) {
  $('draft').replaceChildren(...(text ? [el('div', { class: 'text' }, markdown(text))] : []));
}

const changed = (files) => el('ul', { class: 'files' }, ...files.map((f) => el('li', {}, el('span', { class: 'name', textContent: f.path }), f.status === 'D' ? el('span', { class: 'minus', textContent: 'deleted' }) : el('span', {}, el('span', { class: 'plus', textContent: `+${f.added}` }), ' ', el('span', { class: 'minus', textContent: `−${f.removed}` })))));

function diffView(diff) {
  if (!diff) return null;
  const box = el('details', { class: 'diff' }, el('summary', { textContent: 'See the change' }));
  // Built when first opened: diffs can be long.
  box.addEventListener('toggle', () => {
    if (box.open && box.children.length === 1) for (const f of splitDiff(diff)) box.append(el('h4', { textContent: f.name }), el('pre', {}, ...f.lines.map((l) => el('span', { class: l.kind, textContent: l.text }))));
  });
  return box;
}

/** Buttons that act once: they go grey as soon as one is tapped. */
function buttons(...list) {
  const row = el('div', { class: 'actions' });
  for (const [label, main, act] of list) {
    row.append(el('button', {
      class: `button${main ? ' main' : ''}`, type: 'button', textContent: label,
      onclick: async () => {
        for (const b of row.children) b.disabled = true;
        if (!(await act())) for (const b of row.children) b.disabled = false;
      },
    }));
  }
  return row;
}

const drawItem = {
  user: ({ text, photos: names = [], chat }) => el('div', { class: 'user' }, ...names.map((n) => el('img', { src: `photos/${chat}/${n}`, alt: 'Photo you sent', loading: 'lazy' })), text && el('p', { textContent: text })),
  text: ({ text }) => el('div', { class: 'text' }, markdown(text)),
  note: ({ text, ask, resetsAt }) => el('div', { class: 'note' }, text, resetsAt ? ` It resets at ${new Date(resetsAt).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}.` : null, ask ? el('button', { class: 'button', type: 'button', textContent: 'Ask Claude to sort it out', onclick: () => post('send', { chat: current, text: ask }) }) : null),
  error: (item) => el('div', { class: 'card' }, el('p', { class: 'state bad', textContent: item.text }), item === view.items.at(-1) && item.action ? buttons([item.action === 'retry' ? 'Try again' : 'Continue', true, async () => (await post('proceed', { chat: current }))?.ok]) : null),
  steps: ({ steps }) =>
    el('details', { class: 'steps' }, el('summary', { textContent: summarise(steps) }), el('ul', {}, ...steps.map((s) => {
      const detail = [s.detail, s.result].filter(Boolean).join('\n\n');
      return el('li', {}, detail ? el('details', {}, el('summary', { class: s.failed ? 'failed' : '', textContent: s.label }), el('pre', { textContent: detail })) : el('span', { class: s.failed ? 'failed' : '', textContent: s.label }));
    }))),
  deploy: (d) => {
    const good = d.state === 'live' || d.state === 'unsaved';
const { label, text, button } = describeDeploy(d);
    return el('div', { class: 'card' },
      el('div', { class: `state ${d.undone ? 'dim' : good ? 'good' : 'bad'}` }, label, good ? el('code', { textContent: d.commit.slice(0, 7) }) : null),
      el('p', { textContent: text }),
      changed(d.files),
      d.message ? el('p', { class: 'small', textContent: d.message }) : null,
      el('div', { class: 'foot' }, diffView(d.diff), good && !d.undone ? el('button', {
        class: 'button link', type: 'button', textContent: button,
        onclick: async ({ target }) => {
          target.disabled = true;
          if (!(await post('undo', { chat: current, commit: d.commit }))) target.disabled = false;
          else setTimeout(() => (target.disabled = false), 8000);
        },
      }) : null));
  },
  card: (card) => {
    const answer = (action, answers) => async () => Boolean(await post('answer', { request: card.request, action, answers }));
    const open = card.status === 'open';
    if (card.shown) return el('div', { hidden: true });
    const [title, body, actions] = cards[card.kind](card, answer);
    const ended = { running: 'Working on it', done: 'Done', failed: 'Did not work', withdrawn: 'Withdrawn', discarded: { service: 'Not allowed', restart: 'Not now' }[card.kind] ?? (card.undoes && !card.redo ? 'Kept' : 'Discarded') }[card.status];
    return el('div', { class: `card${open ? ' open' : ''}` },
      el('h2', { textContent: title }), ...(open || card.kind === 'question' ? body : [el('p', { textContent: card.summary })]),
      open ? actions : el('div', { class: `state ${card.status === 'failed' ? 'bad' : card.status === 'done' ? 'good' : 'dim'}`, textContent: ended }),
      !open && card.message ? el('p', { class: 'small', textContent: card.message }) : null);
  },
};

const RESTART = 'Home Assistant will be out for about 30 seconds. If it does not come back, it goes back to the last working version, with a second restart.';
const small = (text) => el('p', { class: 'small', textContent: text });

const untested = (c) => (c.untested?.length ? small(`This also starts using changes that have not been through a restart yet: ${c.untested.join(', ')}`) : null);

const cards = {
  deploy: (c, answer) => [
    c.restart ? 'Restart Home Assistant?' : c.redo ? 'Put this change back?' : c.undoes ? 'Undo this change?' : 'Approve this change?',
    [
      el('p', { textContent: c.redo ? `Put back: ${c.summary}` : c.undoes ? `Undo: ${c.summary}` : c.summary }), changed(c.files),
      untested(c),
      c.alsoFromMain?.length ? small(`Also brings in from GitHub: ${c.alsoFromMain.join('; ')}`) : null,
      c.tooling?.length ? small(`${c.tooling.join(', ')} can change what Claude and your scripts do on your own Mac.`) : null,
      c.restart ? small(RESTART) : null, diffView(c.diff),
    ].filter(Boolean),
    buttons([c.restart ? 'Restart now' : 'Approve', true, answer('approve')], [c.redo ? 'Leave it out' : c.undoes ? 'Keep it' : 'Discard', false, answer('discard')]),
  ],
  restart: (c, answer) => ['Restart Home Assistant?', [el('p', { textContent: c.summary }), untested(c), small(RESTART)].filter(Boolean), buttons(['Restart now', true, answer('approve')], ['Not now', false, answer('discard')])],
  service: (c, answer) => ['Allow this?', [el('p', { textContent: c.summary }), el('pre', { textContent: [c.name, c.target && JSON.stringify(c.target), c.data && JSON.stringify(c.data)].filter(Boolean).join('\n') })], buttons(['Allow once', true, answer('approve')], ['Allow in this chat', false, answer('always')], ["Don't allow", false, answer('discard')])],
  question: (c, answer) => {
    const picks = c.answers ?? c.questions.map((q) => (q.several ? [] : null));
    const done = () => picks.every((p) => (Array.isArray(p) ? p.length : p));
    const one = c.questions.length === 1 && !c.questions[0].several;
    const send = buttons(['Send', true, () => done() && answer('answer', picks)()]);
    const list = c.questions.map((q, i) =>
      el('div', { class: 'question' }, el('p', { textContent: q.question }), el('div', { class: 'options' }, ...q.options.map((o) => {
        const picked = () => (Array.isArray(picks[i]) ? picks[i].includes(o) : picks[i] === o);
        const b = el('button', { class: 'button', type: 'button', textContent: o, disabled: c.status !== 'open', 'aria-pressed': String(picked()) });
        b.onclick = async () => {
          if (q.several) picks[i] = picked() ? picks[i].filter((x) => x !== o) : [...picks[i], o];
          else picks[i] = o;
          for (const other of b.parentElement.children) other.setAttribute('aria-pressed', String(Array.isArray(picks[i]) ? picks[i].includes(other.textContent) : picks[i] === other.textContent));
          if (one) {
            for (const other of b.parentElement.children) other.disabled = true;
            if (!(await answer('answer', picks)())) for (const other of b.parentElement.children) other.disabled = false;
          }
        };
        return b;
      }))));
    return [c.questions.length === 1 ? 'Claude asks' : `Claude has ${c.questions.length} questions`, list, one ? null : send];
  },
};

// --- the list of chats ---

const WHEN = new Intl.DateTimeFormat([], { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
let deleting = null;

function chatRow(chat) {
  const doing = chat.waiting ? 'Waiting for you' : { working: 'Working', queued: 'In line', interrupted: 'Interrupted', unsent: 'Not sent' }[chat.status];
  const sure = deleting === chat.id;
  return el('li', { class: `${chat.id === current ? 'here' : ''}${chat.unseen ? ' new' : ''}` },
    el('button', { class: 'pick', type: 'button', onclick: () => { drawer(false); show(chat.id); } }, el('b', { textContent: chat.title }), el('span', { textContent: sure ? (chat.unsaved ? 'It has changes that are not live. Delete it for good?' : 'Delete it for good?') : doing ?? WHEN.format(chat.at) })),
    el('button', {
      class: `remove${sure ? ' sure' : ''}`, type: 'button', textContent: sure ? 'Delete' : '×', 'aria-label': `Delete ${chat.title}`,
      onclick: async () => {
        if (!sure) {
          deleting = chat.id;
          return render();
        }
        deleting = null;
        const result = await post('delete', { chat: chat.id });
        if (result && !result.ok) toast('That chat is in the middle of a deploy. Try again when it is done.');
      },
    }));
}

function drawer(open) {
  $('drawer').hidden = $('shade').hidden = !open;
  $('menu').setAttribute('aria-expanded', String(open));
  deleting = null;
  if (open) render();
}
$('menu').onclick = () => drawer($('drawer').hidden);
$('shade').onclick = () => drawer(false);
document.addEventListener('keydown', (e) => e.key === 'Escape' && drawer(false));
$('new').onclick = async () => {
  drawer(false);
  const empty = state.chats.find((c) => c.title === 'New chat' && c.status === 'idle');
  const chat = empty?.id ?? (await post('new'))?.chat;
  if (chat) show(chat);
  $('text').focus();
};
$('model').onchange = () => post('model', { chat: current, model: $('model').value });

// --- writing ---

const text = $('text');
function grow() {
  text.style.height = 'auto';
  text.style.height = `${text.scrollHeight}px`;
}
text.addEventListener('input', () => {
  grow();
  if (current) saved(`text-${current}`, text.value);
  renderFoot();
});
const touch = matchMedia('(pointer: coarse)').matches;
text.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && (!touch || e.metaKey)) {
    e.preventDefault();
    if (text.value.trim() || photos.length) submit();
  }
});
$('composer').addEventListener('submit', (e) => {
  e.preventDefault();
  if (text.value.trim() || photos.length) submit();
  else if (current) post('stop', { chat: current });
});

let sending = false;
// If the answer to a send is lost, sending the same words again must not send them twice.
let key = null;
async function submit(words = text.value) {
  if (sending) return;
  sending = true;
  try {
    const chat = current ?? (await post('new'))?.chat;
    if (!chat) return;
    if (!current) {
      const typed = text.value;
      show(chat);
      text.value = typed;
    }
    key ??= Math.random().toString(36).slice(2) + Date.now().toString(36);
    const result = await post('send', { chat, text: words, photos: photos.map((p) => p.name), key });
    if (!result?.ok) return;
    key = null;
    text.value = '';
    saved(`text-${chat}`, '');
    photos.length = 0;
    drawPhotos();
    grow();
    atEnd = true;
    toEnd();
  } finally {
    sending = false;
    renderFoot();
  }
}
$('ideas').append(...IDEAS.map((idea) => el('button', { class: 'button', type: 'button', textContent: idea, onclick: () => submit(idea) })));

/** Photos are shrunk on the phone, which also turns HEIC into JPEG. */
async function shrink(file) {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const scale = Math.min(1, PHOTO_SIZE / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = el('canvas', { width: Math.round(image.naturalWidth * scale), height: Math.round(image.naturalHeight * scale) });
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function addPhotos(files) {
  for (const file of [...files].filter((f) => f.type.startsWith('image/')).slice(0, 5 - photos.length)) {
    try {
      const small = await shrink(file);
      if (!current) show((await post('new')).chat);
      const response = await fetch(`api/photo?chat=${current}`, { method: 'POST', headers: { 'X-HA-Claude': '1', 'Content-Type': 'image/jpeg' }, body: small });
      if (!response.ok) throw new Error();
      photos.push({ name: (await response.json()).photo, url: URL.createObjectURL(small) });
    } catch {
      toast('That photo could not be added.');
    }
  }
  drawPhotos();
  renderFoot();
}
function drawPhotos() {
  $('photos').hidden = !photos.length;
  $('photos').replaceChildren(...photos.map((p, i) => el('button', { type: 'button', 'aria-label': 'Remove this photo', onclick: () => { photos.splice(i, 1); drawPhotos(); renderFoot(); } }, el('img', { src: p.url, alt: '' }))));
}
$('attach').onclick = () => $('file').click();
$('file').onchange = async ({ target }) => {
  await addPhotos(target.files);
  target.value = '';
};
text.addEventListener('paste', (e) => {
  if ([...e.clipboardData.files].some((f) => f.type.startsWith('image/'))) {
    e.preventDefault();
    addPhotos(e.clipboardData.files);
  }
});

let toastTimer;
function toast(message) {
  $('toast').textContent = message;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($('toast').hidden = true), 5000);
}

// --- fitting in with Home Assistant ---

const THEME = {
  '--bg': '--primary-background-color', '--card': '--ha-card-background,--card-background-color', '--text': '--primary-text-color', '--dim': '--secondary-text-color',
  '--line': '--divider-color', '--accent': '--primary-color', '--on-accent': '--text-primary-color', '--good': '--success-color', '--bad': '--error-color', '--radius': '--ha-card-border-radius',
};
function theme() {
  try {
    const outer = parent.getComputedStyle(parent.document.documentElement);
    for (const [ours, theirs] of Object.entries(THEME)) {
      const value = theirs.split(',').map((name) => outer.getPropertyValue(name).trim()).find(Boolean);
      if (value && parent !== window) document.documentElement.style.setProperty(ours, value);
    }
    if (parent !== window) {
      const [r, g, b] = getComputedStyle(document.body).backgroundColor.match(/[\d.]+/g).map(Number);
      document.documentElement.style.colorScheme = r * 0.3 + g * 0.6 + b * 0.1 < 128 ? 'dark' : 'light';
      const safe = outer.getPropertyValue('--safe-area-inset-bottom').trim();
      if (/^\d+(\.\d+)?px$/.test(safe)) document.documentElement.style.setProperty('--safe', safe);
    }
  } catch {}
}
theme();
try {
  if (parent !== window) {
    new MutationObserver(theme).observe(parent.document.documentElement, { attributes: true, attributeFilter: ['style'] });
    // The iPhone keyboard covers the page instead of shrinking it.
    const seen = parent.visualViewport;
    seen.addEventListener('resize', () => {
      const covered = Math.max(0, parent.innerHeight - seen.height - seen.offsetTop);
      document.documentElement.style.setProperty('--keyboard', `${covered > 80 ? covered : 0}px`);
    });
  }
} catch {}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) return say({ type: 'visible', visible: false });
  theme();
  // A suspended phone can leave a socket that looks open but is dead.
  connect();
});
addEventListener('online', connect);
connect();
