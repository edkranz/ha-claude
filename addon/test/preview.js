// The real page and gatekeeper with a scripted Claude, to look at in a browser.
//   node test/preview.js        then open http://localhost:8099
// Try: "dashboard", "restart", "break it", "ask", "lamp", "long", or anything else.
import { writeFileSync } from 'node:fs';
import { home } from './app-setup.js';

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanups = [];
let n = 1;
const h = await home({ after: (f) => cleanups.push(f) }, {
  script: async ({ text, on, folder }) => {
    const chat = h.app.chats.turn.chat;
    const tools = h.tools(chat);
    const put = (file, content) => writeFileSync(`${folder}/${file}`, content);
    const write = async (words) => {
      for (let i = 0; i < words.length; i += 6) {
        on.draft(words.slice(0, i + 6));
        await pause(25);
      }
      on.text(words);
    };
    const step = async (name, label, detail = '', result = 'ok', failed = false) => {
      const id = String(n++);
      on.tool({ id, name, label, detail });
      await pause(500);
      on.toolDone({ id, text: result, failed });
    };
    if (text.startsWith('[Gatekeeper]') && !text.includes('\n\n')) return void (await write(/not live/.test(text) ? 'That did not start, so everything is **back as it was**. I will look at why.' : 'All done.'));
    await pause(400);
    if (/dashboard/i.test(text)) {
      await step('Read', 'Read ui-lovelace.yaml', '', 'title: Home');
      await step('Edit', 'Edited ui-lovelace.yaml', '- title: Home\n+ title: Our home');
      put('ui-lovelace.yaml', `title: Our home ${n}\nviews:\n  - title: Overview\n    path: overview\n`);
      await tools.deploy({ summary: 'Rename the dashboard' });
      await write('Done. The dashboard is now called **Our home**.');
    } else if (/restart|break/i.test(text)) {
      put('configuration.yaml', `default_config:\n${/break/.test(text) ? 'WONT_START: 1' : `template:\n  - sensor: ${n++}`}\n`);
      await step('Edit', 'Edited configuration.yaml');
      await tools.deploy({ summary: 'Add a template sensor for the TV' });
      await write('This needs a restart, so it is waiting for you.');
    } else if (/ask/i.test(text)) await tools.ask({ questions: [{ question: 'Which room should it go in?', options: ['Living room', 'Bedroom', 'Office'] }, { question: 'Which days?', options: ['Weekdays', 'Saturday', 'Sunday'], several: true }] });
    else if (/lamp/i.test(text)) await tools.call_service({ domain: 'light', service: 'turn_on', target: { entity_id: 'light.lamp' }, why: 'Turn on the lamp' });
    else if (/long/i.test(text)) await write(Array.from({ length: 12 }, (_, i) => `### Part ${i + 1}\n\nHere is a sentence with \`code\` and a [link](https://www.home-assistant.io/). It goes on for a while so that it wraps on a phone.\n\n- one\n- two\n  - deeper\n\n\`\`\`yaml\nautomation:\n  - alias: A very long line that will not fit on a phone screen without scrolling sideways\n\`\`\``).join('\n\n'));
    else {
      await step('mcp__home__states', 'Looked at states', 'light');
      await step('Bash', 'Count the automations', 'grep -c alias automations.yaml', 'grep: no such file', true);
      await write('Everything looks fine. The lamp is **on** and the washing machine is idle.');
    }
  },
});
h.store.set('models', [{ value: 'default', name: 'Default' }, { value: 'opus', name: 'Opus' }, { value: 'sonnet', name: 'Sonnet' }]);
for (const event of ['request', 'upgrade']) h.app.server.prependListener(event, (request) => (request.headers['x-remote-user-id'] = 'owner-id'));
// http://localhost:8098 shows the page as Home Assistant does: in a frame, with a theme.
const { createServer, request: ask } = await import('node:http');
const outer = createServer((request, response) => {
  if (request.url === '/') return response.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><meta name=viewport content="width=device-width">
<html style="--primary-background-color:#1f2430;--card-background-color:#2a3040;--primary-text-color:#e8e6e3;--secondary-text-color:#9aa3b2;--divider-color:rgba(255,255,255,.12);--primary-color:#f2a65a;--text-primary-color:#1f2430;--success-color:#8bd49c;--error-color:#ff8080;--ha-card-border-radius:20px">
<body style="margin:0;display:flex;flex-direction:column;height:100vh"><div style="background:#171b24;color:#fff;padding:14px;font:18px sans-serif">☰ Claude</div><iframe src="/panel/" style="border:0;flex:1"></iframe>`);
  request.pipe(ask({ port: 8099, path: request.url.replace('/panel', ''), method: request.method, headers: request.headers }, (r) => { response.writeHead(r.statusCode, r.headers); r.pipe(response); }));
});
outer.on('upgrade', (request, socket) => {
  const up = ask({ port: 8099, path: request.url.replace('/panel', ''), headers: request.headers });
  up.on('upgrade', (r, other, head) => {
    socket.write(`HTTP/1.1 101 Switching Protocols\r\n${Object.entries(r.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
    socket.write(head);
    socket.pipe(other).pipe(socket);
    for (const s of [socket, other]) s.on('error', () => {});
  }).end();
});
outer.listen(8098, '127.0.0.1');
h.app.server.listen(8099, '127.0.0.1', () => console.log('http://localhost:8099'));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  for (const f of cleanups) f();
  process.exit(0);
});
