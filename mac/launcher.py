#!/usr/bin/python3 -I
"""The only program the gatekeeper's SSH key can run on the host Mac.

It keeps Claude's copies of the Home Assistant config, turns Claude's edits
into commits, and starts and stops Claude Code. It runs as the `claude`
account. Nothing here holds a Home Assistant or GitHub key.

Commands arrive in SSH_ORIGINAL_COMMAND:

    version            what is installed here
    receive <sha>      take in the latest version of the config (a git bundle)
    sync <chat>        bring a chat's folder up to the latest version
    export <chat>      the chat's changes, as one commit on the latest version
    reset <chat>       drop the chat's changes, keeping a patch file
    delete <chat>      remove the chat's folder
    start <chat>       run Claude Code in the chat's folder

Replies are one line of JSON. Works with the Python 3.9 that macOS provides.
"""
import datetime
import errno
import fcntl
import json
import os
import pwd
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time

VERSION = 1
HOME = os.path.expanduser("~")
ROOT = os.environ.get("HA_CLAUDE_ROOT", os.path.join(HOME, "ha-claude"))
CLAUDE = os.environ.get("HA_CLAUDE_BIN", "/usr/local/lib/ha-claude/claude")
GIT = os.environ.get("HA_CLAUDE_GIT", "/usr/bin/git")
REPO = os.path.join(ROOT, "repo.git")
CHATS = os.path.join(ROOT, "chats")
PATCHES = os.path.join(ROOT, "patches")
TOKEN = os.path.join(ROOT, "token")
LATEST = "refs/ha/latest"
CHAT_ID = re.compile(r"[a-z0-9]{12}")
SHA = re.compile(r"[0-9a-f]{40}")
MAX_BUNDLE = 200 * 1024 * 1024
# Everything Claude Code may be told through its environment. Nothing else
# from the gatekeeper gets through.
ENV_ALLOWED = ("CLAUDE_CODE_ENTRYPOINT", "CLAUDE_AGENT_SDK_VERSION", "ENABLE_TOOL_SEARCH")
# The shared repo's settings, written again before every use: a setting can make git run a program.
GIT_CONFIG = "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = true\n"
if sys.platform == "darwin":
    GIT_CONFIG += "\tignorecase = true\n\tprecomposeunicode = true\n"
SANDBOX = "/usr/bin/sandbox-exec"
STOP_GRACE = float(os.environ.get("HA_CLAUDE_GRACE", "5"))


class Refused(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def reply(**data):
    sys.stdout.buffer.write(json.dumps(data).encode() + b"\n")
    sys.stdout.buffer.flush()


# --- git ---------------------------------------------------------------------

def git_env():
    env = {
        "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
        "HOME": HOME,
        "LANG": "en_US.UTF-8",
        # Claude can write to its own home settings, so do not read them.
        "GIT_CONFIG_GLOBAL": "/dev/null",
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_OPTIONAL_LOCKS": "0",
        "GIT_AUTHOR_NAME": "Claude (sidebar)",
        "GIT_AUTHOR_EMAIL": "claude@ha-claude.local",
        "GIT_COMMITTER_NAME": "Claude (sidebar)",
        "GIT_COMMITTER_EMAIL": "claude@ha-claude.local",
    }
    if "DEVELOPER_DIR" in os.environ:
        env["DEVELOPER_DIR"] = os.environ["DEVELOPER_DIR"]
    return env


def boxed():
    """Git works on files that Claude wrote, so it gets no network and can change only our folder."""
    if sys.platform != "darwin":
        return []
    quote = lambda path: json.dumps(os.path.realpath(path), ensure_ascii=False)
    return [SANDBOX, "-p", """(version 1)
(allow default)
(deny network*)
(deny file-write*)
(allow file-write* (subpath %s) (literal "/dev/null"))
(deny file-write* (literal %s) (literal %s))
(deny file-read* (literal %s))""" % (quote(ROOT), quote(TOKEN), quote(os.path.join(REPO, "config")), quote(TOKEN))]


def clean_settings():
    config = os.path.join(REPO, "config")
    try:
        with open(config) as f:
            if not os.path.islink(config) and f.read() == GIT_CONFIG:
                return
    except (OSError, UnicodeDecodeError):
        pass
    if os.path.isdir(config) and not os.path.islink(config):
        shutil.rmtree(config)
    with tempfile.NamedTemporaryFile("w", dir=ROOT, delete=False) as f:
        f.write(GIT_CONFIG)
    os.replace(f.name, config)


def git(*args, data=None, chat=None, check=True):
    """Run git. With `chat`, use that folder's files but the repo's own settings.

    The chat folder has a `.git` file that Claude can edit, so git is always
    told where the real one is and never reads that file.
    """
    clean_settings()
    command = boxed() + [GIT, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "gc.auto=0"]
    cwd = REPO
    if chat:
        command += ["--git-dir", worktree_dir(chat), "--work-tree", folder(chat)]
        cwd = folder(chat)
    run = subprocess.run(command + list(args), input=data, stdout=subprocess.PIPE,
                         stderr=subprocess.PIPE, env=git_env(), cwd=cwd)
    if check and run.returncode:
        raise Refused("git", "git %s: %s" % (args[0], run.stderr.decode(errors="replace").strip()[-600:]))
    return run


def out(*args, **kw):
    return git(*args, **kw).stdout.decode(errors="surrogateescape").strip()


def names(raw):
    return [n.decode(errors="replace") for n in raw.split(b"\0") if n]


def ensure_repo():
    for path in (ROOT, CHATS, PATCHES):
        os.makedirs(path, mode=0o700, exist_ok=True)
    if not os.path.isdir(REPO):
        subprocess.run([GIT, "init", "-q", "--bare", REPO], check=True, env=git_env(),
                       stdout=subprocess.DEVNULL)


def latest():
    run = git("rev-parse", "-q", "--verify", LATEST, check=False)
    return run.stdout.decode().strip() or None


def need_latest():
    sha = latest()
    if not sha:
        raise Refused("empty", "The Mac has no copy of the config yet.")
    return sha


def folder(chat):
    return os.path.join(CHATS, chat)


def worktree_dir(chat):
    return os.path.join(REPO, "worktrees", chat)


# --- commands ----------------------------------------------------------------

def cmd_version():
    ensure_repo()
    claude = None
    try:
        run = subprocess.run([CLAUDE, "--version"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                             timeout=30, env=claude_env({}, token=""))
        found = re.search(r"\d+\.\d+\.\d+", run.stdout.decode())
        claude = found.group(0) if found else None
    except (OSError, subprocess.TimeoutExpired):
        pass
    saved = None
    if os.path.exists(TOKEN):
        when = datetime.datetime.fromtimestamp(os.path.getmtime(TOKEN), datetime.timezone.utc)
        saved = when.isoformat()
    reply(launcher=VERSION, claude=claude, latest=latest(), tokenSavedAt=saved, apiKey=is_api_key(saved_token()))


def cmd_receive(sha):
    if not SHA.fullmatch(sha):
        raise Refused("usage", "Not a commit ID.")
    ensure_repo()
    with tempfile.NamedTemporaryFile(dir=ROOT) as bundle:
        size = 0
        while True:
            chunk = sys.stdin.buffer.read(1024 * 1024)
            if not chunk:
                break
            size += len(chunk)
            if size > MAX_BUNDLE:
                raise Refused("too-big", "The update is too big.")
            bundle.write(chunk)
        bundle.flush()
        if size:
            git("fetch", "-q", "--no-tags", bundle.name, "+" + LATEST + ":refs/ha/incoming")
    if git("cat-file", "-e", sha + "^{commit}", check=False).returncode:
        raise Refused("missing", "The update did not contain the expected version.")
    git("update-ref", LATEST, sha)
    reply(latest=sha)


def snapshot(chat):
    """Every file in the chat's folder, as a git tree. Skips ignored files."""
    git("add", "-A", chat=chat)
    return out("write-tree", chat=chat)


def base_of(chat):
    return out("rev-parse", "HEAD", chat=chat)


def includes(commit, ancestor):
    return git("merge-base", "--is-ancestor", ancestor, commit, check=False).returncode == 0


def edits_since(chat, base, want):
    """Where the chat's unfinished edits start: its last deploy, if that is live.

    Without this, a second change next to the first would clash with the first.
    """
    out_ref = git("rev-parse", "-q", "--verify", "refs/ha/out/" + chat, check=False).stdout.decode().strip()
    return out_ref if out_ref and includes(out_ref, base) and includes(want, out_ref) else base


def changed_files(chat):
    git("add", "-A", "-N", chat=chat)
    return names(git("diff", "--name-only", "--no-renames", "-z", "HEAD", chat=chat).stdout)


def conflicted(chat, files):
    """Files that still hold conflict markers."""
    found = []
    for name in files:
        path = os.path.join(folder(chat), name)
        try:
            if os.path.islink(path):
                continue
            with open(path, "rb") as f:
                text = f.read()
        except OSError:
            continue
        if re.search(rb"^<{7} .*?^={7}\r?$.*?^>{7} ", text, re.S | re.M):
            found.append(name)
    return found


def cmd_sync(chat):
    ensure_repo()
    want = need_latest()
    path = folder(chat)
    if not os.path.isdir(path) or not os.path.isdir(worktree_dir(chat)):
        shutil.rmtree(path, ignore_errors=True)
        git("worktree", "prune")
        git("worktree", "add", "-q", "--detach", path, want)
    base = base_of(chat)
    if base != want:
        tree = snapshot(chat)
        base = edits_since(chat, base, want)
        if tree == out("rev-parse", base + "^{tree}"):
            git("reset", "-q", "--hard", want, chat=chat)
        else:
            # Re-apply the unfinished edits on top of the latest version.
            # Clashes stay in the files as conflict markers for Claude to fix.
            work = out("commit-tree", tree, "-p", base, "-m", "unfinished work")
            git("reset", "-q", "--hard", want, chat=chat)
            git("-c", "merge.conflictStyle=merge", "cherry-pick", "-n", work, chat=chat, check=False)
            git("reset", "-q", chat=chat)
            for leftover in ("CHERRY_PICK_HEAD", "MERGE_MSG"):
                try:
                    os.unlink(os.path.join(worktree_dir(chat), leftover))
                except OSError:
                    pass
    files = changed_files(chat)
    reply(path=path, changed=files, conflicts=conflicted(chat, files))


def cmd_export(chat):
    need_folder(chat)
    message = sys.stdin.buffer.read(20000).decode(errors="replace").strip() or "Change from the sidebar"
    want = need_latest()
    if base_of(chat) != want:
        raise Refused("behind", "The folder is not on the latest version.")
    files = changed_files(chat)
    if not files:
        raise Refused("nothing", "Nothing has changed.")
    clash = conflicted(chat, files)
    if clash:
        raise Refused("conflicts", "Fix the conflict markers first: " + ", ".join(clash))
    commit = out("commit-tree", snapshot(chat), "-p", want, "-F", "-", data=message.encode())
    git("reset", "-q", chat=chat)
    ref = "refs/ha/out/" + chat
    git("update-ref", ref, commit)
    bundle = git("bundle", "create", "-q", "-", ref, "^" + want).stdout
    reply(commit=commit, size=len(bundle))
    sys.stdout.buffer.write(bundle)
    sys.stdout.buffer.flush()


def cmd_reset(chat):
    need_folder(chat)
    patch = None
    git("add", "-A", chat=chat)
    diff = git("diff", "--cached", "--binary", "HEAD", chat=chat).stdout
    if diff:
        stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
        patch = os.path.join(PATCHES, "%s-%s.patch" % (chat, stamp))
        with open(patch, "wb") as f:
            f.write(diff)
    git("reset", "-q", "--hard", need_latest(), chat=chat)
    git("clean", "-qfd", chat=chat)
    reply(patch=patch)


def cmd_delete(chat):
    ensure_repo()
    stop_running(only=chat)
    shutil.rmtree(folder(chat), ignore_errors=True)
    git("worktree", "prune")
    git("update-ref", "-d", "refs/ha/out/" + chat, check=False)
    sessions = os.path.join(HOME, ".claude", "projects", re.sub(r"[^A-Za-z0-9]", "-", folder(chat)))
    shutil.rmtree(sessions, ignore_errors=True)
    for name in os.listdir(PATCHES):
        if name.startswith(chat + "-"):
            os.unlink(os.path.join(PATCHES, name))
    reply()


def need_folder(chat):
    ensure_repo()
    if not os.path.isdir(folder(chat)) or not os.path.isdir(worktree_dir(chat)):
        raise Refused("no-folder", "This chat has no folder on the Mac.")


# --- running Claude ----------------------------------------------------------

def is_api_key(token):
    return token.startswith("sk-ant-api")


def saved_token():
    try:
        with open(TOKEN) as f:
            return f.read().strip()
    except OSError:
        return ""


def claude_env(extra, token):
    env = {k: str(v) for k, v in extra.items() if k in ENV_ALLOWED}
    env.update({
        "HOME": HOME,
        "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
        "LANG": "en_US.UTF-8",
        "SHELL": "/bin/zsh",
        "USER": pwd.getpwuid(os.getuid()).pw_name,
        "DISABLE_AUTOUPDATER": "1",
    })
    if token:
        env["ANTHROPIC_API_KEY" if is_api_key(token) else "CLAUDE_CODE_OAUTH_TOKEN"] = token
    return env


def processes():
    """{pid: (parent, start time)} for everything running."""
    run = subprocess.run(["/bin/ps", "-axo", "pid=,ppid=,lstart="], stdout=subprocess.PIPE)
    table = {}
    for line in run.stdout.decode(errors="replace").splitlines():
        parts = line.split(None, 2)
        if len(parts) == 3:
            table[int(parts[0])] = (int(parts[1]), parts[2].strip())
    return table


class Family:
    """Remembers every process a program started, even ones that detach."""

    def __init__(self, pid):
        self.members = {}
        self.root = pid
        self.lock = threading.Lock()
        self.look()

    def look(self):
        table = processes()
        with self.lock:
            if self.root in table and self.root not in self.members:
                self.members[self.root] = table[self.root][1]
            grew = True
            while grew:
                grew = False
                for pid, (parent, started) in table.items():
                    if pid not in self.members and self.alive(parent, table):
                        self.members[pid] = started
                        grew = True
        return table

    def alive(self, pid, table):
        return pid in self.members and pid in table and table[pid][1] == self.members[pid]

    def stop(self):
        for sig, wait in ((signal.SIGTERM, 2.0), (signal.SIGKILL, 2.0)):
            deadline = time.time() + wait
            while True:
                table = self.look()
                left = [p for p in list(self.members) if self.alive(p, table)]
                if not left:
                    return
                for pid in left:
                    try:
                        os.kill(pid, sig)
                    except OSError:
                        pass
                if time.time() > deadline:
                    break
                time.sleep(0.1)


def running_file():
    return os.path.join(ROOT, "running")


def stop_running(only=None):
    """Stop the launcher that is running Claude now, if there is one."""
    try:
        with open(running_file()) as f:
            info = json.load(f)
        pid = int(info["pid"])
    except (OSError, ValueError, KeyError):
        return
    if only and info.get("chat") != only:
        return
    table = processes()
    if pid == os.getpid() or pid not in table or table[pid][1] != info.get("started"):
        return
    try:
        os.kill(pid, signal.SIGTERM)
    except OSError:
        return
    deadline = time.time() + STOP_GRACE + 6
    while time.time() < deadline and pid in processes():
        time.sleep(0.1)


def read_line(fd, limit=1024 * 1024):
    """One line, without reading past it: the rest belongs to Claude."""
    line = bytearray()
    while not line.endswith(b"\n"):
        byte = os.read(fd, 1)
        if not byte or len(line) > limit:
            raise Refused("usage", "The start message was cut short.")
        line += byte
    return bytes(line)


def cmd_start(chat):
    need_folder(chat)
    try:
        ask = json.loads(read_line(0))
        args = ask["args"]
        extra = ask.get("env") or {}
        assert isinstance(args, list) and all(isinstance(a, str) for a in args) and isinstance(extra, dict)
    except (ValueError, KeyError, TypeError, AssertionError):
        raise Refused("usage", "The start message is not valid.")
    token = saved_token()
    if not token:
        raise Refused("no-login", "Claude is not signed in on the Mac.")

    lock = open(os.path.join(ROOT, "lock"), "w")
    stop_running()
    deadline = time.time() + 15
    while True:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except OSError as e:
            if e.errno not in (errno.EAGAIN, errno.EACCES) or time.time() > deadline:
                raise Refused("busy", "Claude is still busy with another chat.")
            time.sleep(0.2)
    os.set_inheritable(lock.fileno(), False)

    child = subprocess.Popen([CLAUDE] + args, stdin=subprocess.PIPE, cwd=folder(chat),
                             env=claude_env(extra, token), start_new_session=True)
    family = Family(child.pid)
    with open(running_file(), "w") as f:
        json.dump({"pid": os.getpid(), "started": processes()[os.getpid()][1], "chat": chat}, f)

    ended = threading.Event()

    def pump():
        """Pass input to Claude until the connection closes."""
        try:
            while True:
                data = os.read(0, 65536)
                if not data:
                    break
                child.stdin.write(data)
                child.stdin.flush()
        except (OSError, ValueError):
            pass
        try:
            child.stdin.close()
        except OSError:
            pass
        ended.set()

    def told_to_stop(*_):
        ended.set()

    for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        signal.signal(sig, told_to_stop)
    signal.signal(signal.SIGPIPE, signal.SIG_IGN)
    threading.Thread(target=pump, daemon=True).start()

    try:
        while child.poll() is None and not ended.is_set():
            family.look()
            ended.wait(1)
        deadline = time.time() + STOP_GRACE
        while child.poll() is None and time.time() < deadline:
            time.sleep(0.1)
    finally:
        family.stop()
        code = child.wait()
        try:
            os.unlink(running_file())
        except OSError:
            pass
    sys.stdout.flush()
    os._exit(code if code >= 0 else 128 - code)


COMMANDS = {
    "version": (cmd_version, 0),
    "receive": (cmd_receive, 1),
    "sync": (cmd_sync, 1),
    "export": (cmd_export, 1),
    "reset": (cmd_reset, 1),
    "delete": (cmd_delete, 1),
    "start": (cmd_start, 1),
}


def main():
    os.umask(0o077)
    words = os.environ.get("SSH_ORIGINAL_COMMAND", "").split(" ")
    try:
        command, count = COMMANDS.get(words[0], (None, 0))
        if not command or len(words) != count + 1:
            raise Refused("usage", "Unknown command.")
        if count and words[0] != "receive" and not CHAT_ID.fullmatch(words[1]):
            raise Refused("usage", "Not a chat ID.")
        command(*words[1:])
    except Refused as e:
        reply(error=e.code, message=str(e))
        sys.exit(1)
    except Exception as e:  # the gatekeeper should always get an answer
        reply(error="crash", message="%s: %s" % (type(e).__name__, e))
        sys.exit(1)


if __name__ == "__main__":
    main()
