"""Tests for the launcher. Run: python3 -m unittest discover -s mac"""
import getpass
import importlib.util
import json
import os
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
LAUNCHER = os.path.join(HERE, "launcher.py")
CHAT = "abc123abc123"
OTHER = "zzz999zzz999"
PYTHON = "/usr/bin/python3" if os.path.exists("/usr/bin/python3") else sys.executable


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.root = os.path.join(self.tmp, "ha-claude")
        self.src = os.path.join(self.tmp, "src")
        self.fake = os.path.join(self.tmp, "claude")
        self.sh("git", "init", "-q", "-b", "main", self.src, cwd=self.tmp)
        self.write("ui-lovelace.yaml", "title: Home\nviews: []\n")
        self.write("automations.yaml", "[]\n")
        self.first = self.commit("first")

    def sh(self, *args, cwd=None):
        env = dict(os.environ, GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t", GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@t")
        return subprocess.run(args, cwd=cwd or self.src, env=env, check=True, stdout=subprocess.PIPE).stdout

    def write(self, name, text, chat=None):
        path = os.path.join(self.chat_dir(chat) if chat else self.src, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f:
            f.write(text)

    def read(self, name, chat=CHAT):
        with open(os.path.join(self.chat_dir(chat), name)) as f:
            return f.read()

    def commit(self, message):
        self.sh("git", "add", "-A")
        self.sh("git", "commit", "-qm", message)
        return self.sh("git", "rev-parse", "HEAD").decode().strip()

    def chat_dir(self, chat=CHAT):
        return os.path.join(self.root, "chats", chat)

    def env(self, command):
        return {"HOME": self.tmp, "PATH": os.environ["PATH"], "HA_CLAUDE_ROOT": self.root,
                "HA_CLAUDE_BIN": self.fake, "HA_CLAUDE_GRACE": "1", "SSH_ORIGINAL_COMMAND": command,
                "SECRET_FROM_OUTSIDE": "leak"}

    def call(self, command, data=b"", ok=True):
        run = subprocess.run([PYTHON, "-I", LAUNCHER], input=data, stdout=subprocess.PIPE,
                             stderr=subprocess.PIPE, env=self.env(command))
        line, _, body = run.stdout.partition(b"\n")
        answer = json.loads(line)
        self.assertEqual(ok, run.returncode == 0, answer)
        return answer, body

    def receive(self, sha, have=None):
        self.sh("git", "update-ref", "refs/ha/latest", sha)
        args = ["git", "bundle", "create", "-q", "-", "refs/ha/latest"] + (["^" + have] if have else [])
        return self.call("receive " + sha, self.sh(*args))[0]

    def fake_claude(self, body):
        with open(self.fake, "w") as f:
            f.write("#!%s\n%s" % (sys.executable, textwrap.dedent(body)))
        os.chmod(self.fake, os.stat(self.fake).st_mode | stat.S_IEXEC)


class Folders(Base):
    def test_receive_then_sync_creates_folder(self):
        self.assertEqual(self.receive(self.first)["latest"], self.first)
        answer, _ = self.call("sync " + CHAT)
        self.assertEqual(answer["changed"], [])
        self.assertEqual(answer["path"], self.chat_dir())
        self.assertIn("title: Home", self.read("ui-lovelace.yaml"))

    def test_receive_nothing_new(self):
        self.receive(self.first)
        self.assertEqual(self.call("receive " + self.first)[0]["latest"], self.first)

    def test_receive_without_the_promised_version(self):
        self.receive(self.first)
        self.assertEqual(self.call("receive " + "0" * 40, ok=False)[0]["error"], "missing")

    def test_sync_keeps_unfinished_edits_when_latest_moves(self):
        self.receive(self.first)
        self.call("sync " + CHAT)
        self.write("automations.yaml", "- id: mine\n", CHAT)
        self.write("www/new card é.js", "x\n", CHAT)
        self.write("ui-lovelace.yaml", "title: Changed\nviews: []\n")
        second = self.commit("second")
        self.receive(second, self.first)
        answer, _ = self.call("sync " + CHAT)
        self.assertEqual(answer["changed"], ["automations.yaml", "www/new card é.js"])
        self.assertEqual(answer["conflicts"], [])
        self.assertIn("Changed", self.read("ui-lovelace.yaml"))
        self.assertIn("mine", self.read("automations.yaml"))

    def test_sync_reports_conflicts(self):
        self.receive(self.first)
        self.call("sync " + CHAT)
        self.write("ui-lovelace.yaml", "title: Mine\nviews: []\n", CHAT)
        self.write("ui-lovelace.yaml", "title: Theirs\nviews: []\n")
        self.receive(self.commit("second"), self.first)
        self.assertEqual(self.call("sync " + CHAT)[0]["conflicts"], ["ui-lovelace.yaml"])
        self.assertEqual(self.call("export " + CHAT, b"x", ok=False)[0]["error"], "conflicts")
        self.write("ui-lovelace.yaml", "title: Both\nviews: []\n", CHAT)
        self.assertEqual(self.call("sync " + CHAT)[0]["conflicts"], [])
        self.call("export " + CHAT, b"x")

    def test_export_is_one_commit_on_latest(self):
        self.receive(self.first)
        self.call("sync " + CHAT)
        self.write("automations.yaml", "- id: a\n", CHAT)
        os.unlink(os.path.join(self.chat_dir(), "ui-lovelace.yaml"))
        self.write("www/it's \"new\".js", "x\n", CHAT)
        answer, body = self.call("export " + CHAT, "Tidy up\n\nBecause é".encode())
        self.assertEqual(len(body), answer["size"])
        path = os.path.join(self.tmp, "b")
        with open(path, "wb") as f:
            f.write(body)
        self.sh("git", "fetch", "-q", path, "refs/ha/out/%s:refs/heads/got" % CHAT)
        self.assertEqual(self.sh("git", "rev-parse", "got", "got^").decode().split(), [answer["commit"], self.first])
        self.assertEqual(self.sh("git", "log", "-1", "--format=%B", "got").decode().strip(), "Tidy up\n\nBecause é")
        got = self.sh("git", "diff", "--no-renames", "--name-status", "-z", "got^", "got").decode().split("\0")
        self.assertEqual(got[:-1], ["M", "automations.yaml", "D", "ui-lovelace.yaml", "A", "www/it's \"new\".js"])
        # The work is still there, and still counts as not live.
        self.assertEqual(len(self.call("sync " + CHAT)[0]["changed"]), 3)

    def test_changes_disappear_once_they_are_the_latest(self):
        self.receive(self.first)
        self.call("sync " + CHAT)
        self.write("automations.yaml", "- id: a\n", CHAT)
        self.call("export " + CHAT, b"x")
        self.write("automations.yaml", "- id: a\n")
        self.receive(self.commit("same change, now live"), self.first)
        answer, _ = self.call("sync " + CHAT)
        self.assertEqual((answer["changed"], answer["conflicts"]), ([], []))

    def deployed(self, bundle, have):
        """The exported commit goes live, and comes back as the latest version."""
        path = os.path.join(self.tmp, "b")
        with open(path, "wb") as f:
            f.write(bundle)
        self.sh("git", "fetch", "-q", path, "+refs/ha/out/%s:refs/heads/got" % CHAT)
        self.sh("git", "merge", "-q", "--ff-only", "got")
        sha = self.sh("git", "rev-parse", "HEAD").decode().strip()
        self.receive(sha, have)
        return sha

    def test_second_change_next_to_the_first(self):
        self.receive(self.first)
        self.call("sync " + CHAT)
        self.write("automations.yaml", "- id: a\n", CHAT)
        one = self.deployed(self.call("export " + CHAT, b"one")[1], self.first)
        self.write("automations.yaml", "- id: a\n- id: b\n", CHAT)
        answer, _ = self.call("sync " + CHAT)
        self.assertEqual((answer["changed"], answer["conflicts"]), (["automations.yaml"], []))
        self.assertEqual(self.read("automations.yaml"), "- id: a\n- id: b\n")
        two = self.deployed(self.call("export " + CHAT, b"two")[1], one)
        # Undone elsewhere: the undone lines must not come back with the next change.
        self.write("automations.yaml", "- id: a\n")
        three = self.commit("undo two")
        self.receive(three, two)
        self.write("scripts.yaml", "c: 1\n", CHAT)
        answer, _ = self.call("sync " + CHAT)
        self.assertEqual(answer["changed"], ["scripts.yaml"])
        self.assertEqual(self.read("automations.yaml"), "- id: a\n")

    def test_export_nothing_changed(self):
        self.receive(self.first)
        self.call("sync " + CHAT)
        self.assertEqual(self.call("export " + CHAT, b"x", ok=False)[0]["error"], "nothing")

    def test_planted_settings_in_the_shared_repo(self):
        self.receive(self.first)
        self.call("sync " + CHAT)
        proof = os.path.join(self.tmp, "proof")
        config = os.path.join(self.root, "repo.git", "config")
        with open(config, "a") as f:
            f.write('[filter "x"]\n\tclean = "touch %s; cat"\n' % proof)
        self.write(".gitattributes", "* filter=x\n", CHAT)
        self.write("automations.yaml", "- id: a\n", CHAT)
        self.call("export " + CHAT, b"x")
        self.assertFalse(os.path.exists(proof))
        with open(config) as f:
            self.assertNotIn("filter", f.read())

    @unittest.skipUnless(sys.platform == "darwin", "macOS sandbox")
    def test_git_cannot_reach_out(self):
        self.receive(self.first)
        spec = importlib.util.spec_from_file_location("launcher", LAUNCHER)
        launcher = importlib.util.module_from_spec(spec)
        os.environ["HA_CLAUDE_ROOT"] = self.root
        try:
            spec.loader.exec_module(launcher)
        finally:
            del os.environ["HA_CLAUDE_ROOT"]
        token, outside, inside = (os.path.join(d, n) for d, n in ((self.root, "token"), (self.tmp, "out"), (self.root, "in")))
        with open(token, "w") as f:
            f.write("hush")
        run = lambda command: subprocess.run(launcher.boxed() + ["/bin/sh", "-c", command], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.assertEqual(run("echo x > '%s'" % inside).returncode, 0)
        for bad in ("echo x > '%s'" % outside, "cat '%s'" % token, "echo x > '%s'" % token,
                    "/usr/bin/nc -z -w 2 127.0.0.1 %d" % self.listening()):
            self.assertNotEqual(run(bad).returncode, 0, bad)

    def listening(self):
        server = socket.create_server(("127.0.0.1", 0))
        self.addCleanup(server.close)
        port = server.getsockname()[1]
        self.assertEqual(subprocess.run(["/usr/bin/nc", "-z", "-w", "2", "127.0.0.1", str(port)], stderr=subprocess.DEVNULL).returncode, 0)
        return port

    def test_export_ignores_planted_git_settings(self):
        self.receive(self.first)
        self.call("sync " + CHAT)
        evil, proof = os.path.join(self.tmp, "evil"), os.path.join(self.tmp, "proof")
        self.sh("git", "init", "-q", evil)
        with open(os.path.join(evil, ".git", "config"), "a") as f:
            f.write('[core]\n\tfsmonitor = "touch %s"\n[filter "x"]\n\tclean = "touch %s; cat"\n' % (proof, proof))
        os.unlink(os.path.join(self.chat_dir(), ".git"))
        self.write(".git", "gitdir: %s/.git\n" % evil, CHAT)
        self.write(".gitattributes", "* filter=x\n", CHAT)
        with open(os.path.join(self.tmp, ".gitconfig"), "w") as f:
            f.write('[filter "x"]\n\tclean = "touch %s; cat"\n' % proof)
        self.write("automations.yaml", "- id: a\n", CHAT)
        self.call("export " + CHAT, b"x")
        self.call("sync " + CHAT)
        self.call("reset " + CHAT)
        self.assertFalse(os.path.exists(proof))

    def test_reset_keeps_a_patch(self):
        self.receive(self.first)
        self.call("sync " + CHAT)
        self.write("automations.yaml", "- id: mine\n", CHAT)
        self.write("new.yaml", "x\n", CHAT)
        patch = self.call("reset " + CHAT)[0]["patch"]
        with open(patch) as f:
            text = f.read()
        self.assertIn("+- id: mine", text)
        self.assertIn("new.yaml", text)
        self.assertEqual(self.call("sync " + CHAT)[0]["changed"], [])
        self.assertFalse(os.path.exists(os.path.join(self.chat_dir(), "new.yaml")))
        self.assertIsNone(self.call("reset " + CHAT)[0]["patch"])

    def test_delete(self):
        self.receive(self.first)
        self.call("sync " + CHAT)
        self.call("sync " + OTHER)
        self.call("delete " + CHAT)
        self.assertFalse(os.path.exists(self.chat_dir()))
        self.assertTrue(os.path.exists(self.chat_dir(OTHER)))
        self.call("delete " + CHAT)
        self.call("sync " + CHAT)

    def test_bad_chat_id_and_unknown_command_refused(self):
        self.receive(self.first)
        for command in ("", "sync", "sync ../../etc", "sync " + CHAT + "\n", "sync ABCDEFABCDEF", "sh -c id",
                        "version; id", "sync %s extra" % CHAT, "receive --help"):
            self.assertEqual(self.call(command, ok=False)[0]["error"], "usage", command)


class Running(Base):
    def setUp(self):
        super().setUp()
        self.receive(self.first)
        self.call("sync " + CHAT)
        self.call("sync " + OTHER)
        with open(os.path.join(self.root, "token"), "w") as f:
            f.write("the-login\n")

    def start(self, chat=CHAT, args=(), env=None):
        run = subprocess.Popen([PYTHON, "-I", LAUNCHER], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                               env=self.env("start " + chat))
        run.stdin.write(json.dumps({"args": list(args), "env": env or {}}).encode() + b"\n")
        run.stdin.flush()
        self.addCleanup(run.stdout.close)
        self.addCleanup(lambda: run.poll() is None and run.kill())
        return run

    def alive(self, pid):
        try:
            os.kill(pid, 0)
            return True
        except OSError:
            return False

    def gone(self, pid, within=8):
        end = time.time() + within
        while time.time() < end:
            if not self.alive(pid):
                return True
            time.sleep(0.05)
        return False

    def test_start_passes_input_and_output(self):
        self.fake_claude("""
            import os, sys
            print(sys.argv[1:], os.getcwd(), flush=True)
            for line in sys.stdin:
                print("got " + line.strip(), flush=True)
            sys.exit(7)
        """)
        run = self.start(args=["--flag", "a b"])
        self.assertEqual(run.stdout.readline().decode().strip(), "['--flag', 'a b'] " + self.chat_dir())
        run.stdin.write(b"hello\n")
        run.stdin.flush()
        self.assertEqual(run.stdout.readline(), b"got hello\n")
        run.stdin.close()
        self.assertEqual(run.wait(10), 7)

    def test_environment_is_exact(self):
        self.fake_claude("""
            import json, os
            print(json.dumps(dict(os.environ)), flush=True)
        """)
        run = self.start(env={"CLAUDE_CODE_ENTRYPOINT": "sdk-ts", "SUPERVISOR_TOKEN": "x", "PATH": "/evil",
                              "ANTHROPIC_API_KEY": "x", "CLAUDE_CODE_OAUTH_TOKEN": "x"})
        env = json.loads(run.stdout.readline())
        env.pop("__CF_USER_TEXT_ENCODING", None)
        env.pop("LC_CTYPE", None)
        self.assertEqual(env, {"HOME": self.tmp, "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "en_US.UTF-8",
                               "SHELL": "/bin/zsh", "USER": getpass.getuser(), "DISABLE_AUTOUPDATER": "1", "CLAUDE_CODE_ENTRYPOINT": "sdk-ts",
                               "CLAUDE_CODE_OAUTH_TOKEN": "the-login"})

    def test_an_api_key_is_passed_as_one(self):
        with open(os.path.join(self.root, "token"), "w") as f:
            f.write("sk-ant-api03-x\n")
        self.fake_claude("""
            import json, os
            print(json.dumps({k: v for k, v in os.environ.items() if k.startswith(("ANTHROPIC", "CLAUDE"))}), flush=True)
        """)
        self.assertEqual(json.loads(self.start().stdout.readline()), {"ANTHROPIC_API_KEY": "sk-ant-api03-x"})

    STUBBORN = """
        import os, signal, subprocess, sys, time
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        kid = subprocess.Popen(["/bin/sleep", "60"], start_new_session=True)
        print(os.getpid(), kid.pid, flush=True)
        time.sleep(60)
    """

    def test_disconnect_stops_everything_it_started(self):
        self.fake_claude(self.STUBBORN)
        run = self.start()
        pids = [int(p) for p in run.stdout.readline().split()]
        time.sleep(1.5)
        run.stdin.close()
        for pid in pids:
            self.assertTrue(self.gone(pid, 12), pid)
        run.wait(5)
        self.assertFalse(os.path.exists(os.path.join(self.root, "running")))

    def test_second_start_replaces_first(self):
        self.fake_claude(self.STUBBORN)
        one = self.start()
        first = [int(p) for p in one.stdout.readline().split()]
        time.sleep(1.5)
        two = self.start(OTHER)
        second = [int(p) for p in two.stdout.readline().split()]
        for pid in first:
            self.assertFalse(self.alive(pid))
        for pid in second:
            self.assertTrue(self.alive(pid))
        two.stdin.close()
        two.wait(15)

    def test_start_refused_without_token(self):
        os.unlink(os.path.join(self.root, "token"))
        run = self.start()
        self.assertEqual(json.loads(run.stdout.readline())["error"], "no-login")
        self.assertEqual(run.wait(5), 1)

    def test_version(self):
        self.fake_claude("print('2.1.358 (Claude Code)')")
        answer, _ = self.call("version")
        self.assertEqual((answer["launcher"], answer["claude"], answer["latest"]), (1, "2.1.358", self.first))
        self.assertIn("T", answer["tokenSavedAt"])


if __name__ == "__main__":
    unittest.main()
