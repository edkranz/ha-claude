# Claude

This add-on is half of [ha-claude](https://github.com/edkranz/ha-claude). Its `install.sh` sets up both halves and fills in the options.

Ask for a change in the **Claude** panel. Claude edits a copy of your configuration on a Mac at home. This add-on then checks it, puts it live and saves it to GitHub.

- **Goes live by itself:** dashboards, automations, scripts, scenes and helpers that need no restart.
- **Asks you first:** anything that needs a restart, runs new code or controls a device.
- **Goes back by itself:** any change that fails its check, or that stops Home Assistant from starting.
- **Undo** is on every change.

Only one Home Assistant user can use the panel: the owner, unless you set `user`.

## If something is wrong

| You see | Do this |
| --- | --- |
| "The Mac cannot be reached" | Check the Mac is on and Remote Login is on. |
| "Claude is not signed in" | On your own computer, run `./install.sh --login`. |
| "Edits … were in the way" | Somebody edited a file on the server while a change went back. The copy is in the named folder, inside the configuration folder. |
| "needs Claude Code …" | Run `./install.sh` again. |

The add-on's **Log** tab has the details.
