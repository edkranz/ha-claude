// Puts the parts together. main.js runs it for real; the tests run it with stand-ins.
import path from 'node:path';
import { Chats } from './chats.js';
import { ClaudeSession } from './claude.js';
import { CLAUDE_VERSION } from './config.js';
import { Deployer } from './deployer.js';
import { createServer } from './http.js';
import { DeployLock } from './lock.js';
import { Notifier } from './notify.js';
import { Requests } from './requests.js';
import { Restarter } from './restart.js';
import { buildServer } from './tools.js';

export function buildApp({ config, store, ha, repo, mac, panel, owner, log, restart = {}, newSession = (options) => new ClaudeSession(options), version = CLAUDE_VERSION }) {
  const attachments = path.join(config.data, 'attachments');
  const restarter = new Restarter({ ha, repo, store, log, ...restart });
  const deployer = new Deployer({ repo, ha, store, lock: new DeployLock(config.live), restarter, log });
  const notify = new Notifier({ ha, store, phone: config.phone, panel, log });
  const toolContext = (chat) => ({ chat, store, ha, mac, repo, deployer, requests, live: config.live, sync: (id) => chats.sync(id) });
  const newServer = (chat) => buildServer(toolContext(chat));
  const chats = new Chats({ store, mac, repo, deployer, notify, newSession, newServer, version, attachments, idleMinutes: config.idleMinutes, log });
  const requests = new Requests({ store, deployer, ha, notify, tell: (c, t) => chats.tell(c, t), mention: (c, t) => chats.mention(c, t), drop: (c) => chats.drop(c), log });
  chats.requests = requests;
  notify.answer = (request, action) => requests.answer(request, action);
  const server = createServer({ store, chats, requests, notify, proxy: config.proxy, owner, attachments, log });
  return { restarter, deployer, notify, chats, requests, server, toolContext };
}
