<div align="center">

<img src="docs/icon.svg" width="88" alt="">

# ha-claude

**Change your Home Assistant by asking, from the app you already have.**

![Three phone screens: a change that went live, one that asks before a restart, and one that went back by itself](docs/hero.png)

</div>

Open **Claude** in the Home Assistant sidebar and say what you want. Claude edits a copy of your configuration. The add-on checks the change, puts it live and saves it to GitHub. If something breaks, it goes back by itself.

> [!NOTE]
> This is an unofficial hobby project. It is not made or endorsed by Anthropic or Home Assistant. It is early, and has run in one home so far. Keep backups.

## What it does

- **Small changes go live by themselves:** dashboards, automations, scripts and scenes.
- **Bigger ones ask first:** anything that needs a restart, runs new code or controls a device. You can answer from the notification on your phone.
- **Every change has Undo.** It works even when Claude or GitHub cannot be reached.
- **A failed restart goes back by itself** to the last version that started properly.
- **Hand edits on the server are never lost.** If one is in the way, a copy is kept and you are told where.
- **It knows your home:** Claude can look up states, history, logs and services, and see photos you send.

## How it works

![Your phone talks to the add-on. The add-on sends a copy to Claude Code on a Mac, checks what comes back, puts it live and saves it to GitHub.](docs/how-it-works.svg)

| Part | Where | What it does |
| --- | --- | --- |
| [`addon/`](addon) | Home Assistant | The chat page, and the gatekeeper: the only part that can change the live configuration, push to GitHub or restart. |
| [`mac/`](mac) | A Mac at home | Runs Claude Code in a sandbox, under its own account, on a copy of the configuration. |

The gatekeeper decides from the changed files themselves, not from what Claude says, whether to go ahead or ask you.

## What you need

- **Home Assistant OS** from late 2026 (tested with 2026.12 on ARM; the Intel and AMD version is untested), with the **Terminal & SSH** add-on and your SSH key in it.
- **Your configuration in git:** `/homeassistant` is a checkout of a GitHub repository you own, on the branch `main`. Keep `secrets.yaml` and `.storage` out of it.
- **A Mac with Apple silicon** that stays on, on the same network, with **Remote Login** on and your SSH key in it. The Mac that hosts your Home Assistant VM is ideal.
- **An Anthropic API key.** See [Signing in](#signing-in).
- **On your own computer:** `git`, `gh` (signed in), `jq`, `npm` and `openssl`.

Reserve the addresses of Home Assistant and the Mac in your router, so they do not change.

## Install

At home, on your own computer:

```bash
git clone https://github.com/edkranz/ha-claude
cd ha-claude
./install.sh
```

It asks a few questions, then for the Mac's admin password and your API key. Home Assistant does not restart. It:

1. Builds the add-on on Home Assistant.
2. Gives the add-on its own key to push to your configuration's repository, and no other.
3. Makes a hidden `claude` account on the Mac, which can only run the launcher.
4. Switches on Claude Code's sandbox on that Mac. **This applies to every account there**, so it also covers Claude Code if you use it on that Mac yourself.

| Command | Use |
| --- | --- |
| `./install.sh` | Installs. Run it again after `git pull` to update. |
| `./install.sh --check` | Says what is set up. Changes nothing. |
| `./install.sh --login` | Saves a new API key. |

### Signing in

Make an API key in the [Claude Console](https://platform.claude.com/settings/keys), and set a spending limit there. Anthropic [asks tools like this one to use API keys](https://code.claude.com/docs/en/legal-and-compliance), which are billed for what you use.

The installer also takes a login that you made for yourself with `claude setup-token`. Whether your plan allows that is between you and Anthropic, so read their terms first. Never use a login for anybody else's requests.

The key is stored only on the Mac, readable only by the `claude` account. It never enters Home Assistant or its backups.

### Remove

1. Uninstall the add-on in Home Assistant.
2. On the Mac, run `sudo ./ha-claude-setup/setup.sh --uninstall`.
3. Delete the deploy key "Claude in Home Assistant" from your repository on GitHub.

## Is it safe?

It is built to stop accidents, and tricks such as instructions hidden in a web page.

- **One person only:** the Home Assistant owner, unless you choose somebody else. Everybody else is turned away.
- **Claude's commands run in a sandbox.** They can write only in the chat's folder, and reach only Home Assistant's website and GitHub.
- **Claude holds no keys** to Home Assistant or GitHub.
- **`secrets.yaml` and `.storage` are off limits.** Claude sees the names of your secrets, not their values.

**What it does not stop:**

- Changes that go live run with Home Assistant's own rights. An automation can use any service, and a dashboard card runs in your browser.
- Claude reads everything in your configuration repository, and sends what it reads to Anthropic. Do not keep keys in it.
- Claude can open web pages, and that tool is not in the sandbox. It may reach pages on your home network that need no login.
- It would not hold against somebody who fully controlled Claude. Undo, the visible changes and the questions are your backstop.

Found a hole? See [SECURITY.md](SECURITY.md).

## Good to know

- Dashboards made in the Home Assistant UI are not files, so Claude can only change dashboards in YAML mode.
- If you also deploy with a script of your own, take turns with the add-on: hold the folder `.git/claude-deploy.lock` in the configuration folder, with a file `owner` in it that says `<unix time> <name>`. One older than 15 minutes counts as abandoned.
- If your repository has a `CLAUDE.md`, Claude follows it. It is a good place for facts about your home.

## Development

```bash
cd addon && npm ci --omit=optional && npm test   # the add-on
node test/preview.js                             # the page, with a scripted Claude, at http://localhost:8099
python3 -m unittest mac.test_launcher            # from the top folder
bash mac/test_setup.sh                           # needs a Mac
```

The tests below use the real thing. `HA_CONFIG` is a checkout of a configuration with a `ui-lovelace.yaml`, and `CLAUDE_BIN` is a Claude Code program.

| Command | Tests | Needs |
| --- | --- | --- |
| `node test/e2e/home.js reload` | Deploys to a throwaway Home Assistant | Docker, `HA_CONFIG` |
| `node test/e2e/home.js restart` | Restarts, and going back by itself | Docker, `HA_CONFIG` |
| `node test/e2e/package.js` | The real image, over real SSH | Docker, `HA_CONFIG` |
| `node test/e2e/escape.js` | That Claude Code cannot change files outside its folder | `CLAUDE_BIN` |
| `node test/e2e/claude.js` | Real Claude Code. Costs a little | `CLAUDE_BIN`, signed in |

The Agent SDK and Claude Code versions must match. To update, change the SDK version in `addon/package.json`, run `npm install --omit=optional`, raise `version` in `addon/config.yaml`, test, then run `./install.sh`.

## License

[MIT](LICENSE). Claude is a trademark of Anthropic. Home Assistant is a trademark of the Open Home Foundation.
