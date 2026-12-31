#!/usr/bin/env python3
"""The diagnostic's config-lock check (agents_server_diagnostic.sh; dashboard plan config-lock.md K18).

Runs the block's real code against a real folder. `docker` is a stand-in that runs the probe on the
host as uid 1000. Needs root, to make root-owned files; without it the test is skipped.

Run: sudo python3 scripts/ops/test_config_lock_check.py
"""
import os
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
DOCKER = """#!/usr/bin/env python3
import os, sys
if sys.argv[1] == "ps":
    print("bob-openclaw-gateway-1")
elif os.environ.get("EXEC_FAILS"):
    sys.exit(1)
else:
    assert sys.argv[2:4] == ["-u", "1000"], sys.argv
    os.setgroups([]); os.setgid(1000); os.setuid(1000)
    os.execvp(sys.argv[5], sys.argv[5:])
"""


def block():
    with open(os.path.join(HERE, "agents_server_diagnostic.sh"), encoding="utf-8") as f:
        text = f.read()
    start = text.index("# >>> config-lock")
    return text[start:text.index("# <<< config-lock", start)]


@unittest.skipUnless(os.geteuid() == 0, "needs root")
class ConfigLock(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        os.chmod(self.tmp.name, 0o755)
        self.bin = os.path.join(self.tmp.name, "bin")
        self.root = os.path.join(self.tmp.name, "agents", "bob")
        self.ws = os.path.join(self.root, "workspace")
        os.makedirs(self.bin)
        os.makedirs(self.ws)
        docker = os.path.join(self.bin, "docker")
        with open(docker, "w") as f:
            f.write(DOCKER)
        os.chmod(docker, 0o755)
        self.mark("OPENCLAW_CONFIG_LOCKED=1\n")
        self.put(os.path.join(self.root, "openclaw.json"), 0o640)
        self.put(os.path.join(self.root, ".env"), 0o640)
        self.folder(os.path.join(self.root, "hooks"), 0o755, 0)
        self.folder(os.path.join(self.ws, "skills"), 0o755, 0)
        for n in "AGENTS SOUL TOOLS IDENTITY USER HEARTBEAT BOOTSTRAP MEMORY memory".split():
            self.put(os.path.join(self.ws, n + ".md"), 0o644)
        self.folder(self.ws, 0o1775, 1000)
        self.folder(self.root, 0o1775, 1000)

    def mark(self, text):
        with open(os.path.join(self.root, "docker.env"), "w") as f:
            f.write(text)

    def put(self, path, mode, uid=0):
        open(path, "a").close()
        os.chown(path, uid, 1000)
        os.chmod(path, mode)

    def folder(self, path, mode, gid):
        os.makedirs(path, exist_ok=True)
        os.chown(path, 0, gid)
        os.chmod(path, mode)

    def run_block(self, **env):
        code = "H=test\nem(){ printf '%s\\n' \"$*\"; }\n" + block()
        r = subprocess.run(["bash", "-c", code], capture_output=True, text=True, env={
            "PATH": self.bin + ":" + os.environ["PATH"], "CONFIG_LOCK_ROOT": self.root,
            "CONFIG_LOCK_AGENTS": os.path.dirname(self.root), **env})
        self.assertEqual(r.stderr, "")
        return r.stdout

    def finding(self, *texts):
        out = self.run_block()
        self.assertEqual(out.count("ISSUE|P1|test|bob|"), 1, out)
        for t in texts:
            self.assertIn(t, out)

    def test_a_healthy_lock_is_quiet(self):
        self.assertEqual(self.run_block(), "")
        self.mark("OPENCLAW_CONFIG_LOCKED=1\nOPENCLAW_WORKSPACE_LOCKED=1\n")
        self.assertEqual(self.run_block(), "")

    def test_an_agent_without_the_mark_is_not_checked(self):
        self.mark("OTHER=1\n")
        os.chown(self.root, 1000, 1000)
        self.assertEqual(self.run_block(), "")

    def test_a_config_the_agent_owns(self):
        self.put(os.path.join(self.root, "openclaw.json"), 0o600, uid=1000)
        self.finding("openclaw.json is owner:mode 1000:600")

    def test_a_group_writable_config(self):
        self.put(os.path.join(self.root, "openclaw.json"), 0o660)
        self.finding("openclaw.json is owner:mode 0:660")

    def test_a_folder_without_the_sticky_bit(self):
        os.chmod(self.root, 0o775)
        self.finding("is owner:mode 0:775")

    def test_a_missing_and_a_linked_path(self):
        os.remove(os.path.join(self.root, ".env"))
        self.finding(".env is missing")
        os.symlink("/dev/null", os.path.join(self.root, ".env"))
        self.finding(".env is a symlink")

    def test_a_late_instruction_file(self):
        self.put(os.path.join(self.ws, "USER.md"), 0o644, uid=1000)
        self.assertEqual(self.run_block(), "")
        self.mark("OPENCLAW_CONFIG_LOCKED=1\nOPENCLAW_WORKSPACE_LOCKED=1\n")
        self.finding("USER.md is owner:mode 1000:644")

    def test_an_agent_that_keeps_its_memory(self):
        self.put(os.path.join(self.ws, "MEMORY.md"), 0o644, uid=1000)
        self.mark("OPENCLAW_CONFIG_LOCKED=1\nOPENCLAW_WORKSPACE_LOCKED=1\n")
        self.finding("MEMORY.md")
        self.mark("OPENCLAW_CONFIG_LOCKED=1\nOPENCLAW_WORKSPACE_LOCKED=keep-memory\n")
        self.assertEqual(self.run_block(), "")

    def test_stage_two(self):
        plugin = os.path.join(self.root, "extensions", "mcp-bridge")
        approvals = os.path.join(self.root, "exec-approvals.json")
        self.folder(plugin, 0o755, 0)
        self.folder(os.path.dirname(plugin), 0o755, 0)
        self.put(os.path.join(plugin, "index.js"), 0o644, uid=1000)
        self.put(approvals, 0o600, uid=1000)
        self.assertEqual(self.run_block(), "")
        self.mark("OPENCLAW_CONFIG_LOCKED=1\nOPENCLAW_CONFIG_LOCK=1\n")
        self.finding("exec-approvals.json is owner:mode 1000:600", "index.js is not only root's")
        os.remove(approvals)  # fs.protected_regular=2 refuses root's open of it in the sticky folder
        self.put(approvals, 0o640)
        self.put(os.path.join(plugin, "index.js"), 0o644)
        os.symlink("index.js", os.path.join(plugin, "bin"))
        self.assertEqual(self.run_block(), "")

    def test_a_failed_probe_is_not_silence(self):
        self.assertIn("ISSUE|P2|test|bob|Config lock probe failed", self.run_block(EXEC_FAILS="1"))

    def test_the_probe_changes_nothing(self):
        before = subprocess.run(["find", self.root, "-printf", "%p %u %m %T@\n"], capture_output=True).stdout
        self.run_block()
        after = subprocess.run(["find", self.root, "-printf", "%p %u %m %T@\n"], capture_output=True).stdout
        self.assertEqual(before, after)


class MarksAreHostOnly(unittest.TestCase):
    """A healthy locked Agent must not be reported as "Key in docker.env never reaches the container"."""

    def missing_keys(self, env):
        with open(os.path.join(HERE, "agents_server_diagnostic.sh"), encoding="utf-8") as f:
            text = f.read()
        ignore = next(l for l in text.splitlines() if l.startswith("ENV_FORWARD_IGNORE="))
        start = text.index("  # ── env forwarding:")
        body = text[start:text.index("  # ── per-agent disk:", start)]
        with tempfile.TemporaryDirectory() as tmp:
            docker = os.path.join(tmp, "docker")
            with open(docker, "w") as f:
                f.write("#!/bin/sh\necho PATH=/bin\n")
            os.chmod(docker, 0o755)
            envf = os.path.join(tmp, "docker.env")
            with open(envf, "w") as f:
                f.write(env)
            code = f"H=test agent=bob cname=bob-openclaw-gateway-1 envf={envf}\n{ignore}\nem(){{ printf '%s\\n' \"$*\"; }}\n{body}"
            r = subprocess.run(["bash", "-c", code], capture_output=True, text=True,
                               env={"PATH": tmp + ":" + os.environ["PATH"]})
        self.assertEqual(r.stderr, "")
        return r.stdout

    def test_the_marks_are_not_reported(self):
        self.assertEqual(self.missing_keys("OPENCLAW_CONFIG_LOCKED=1\nOPENCLAW_WORKSPACE_LOCKED=1\n"), "")
        self.assertIn("NEW_KEY", self.missing_keys("OPENCLAW_CONFIG_LOCKED=1\nNEW_KEY=1\n"))


class ConfigPathPinned(unittest.TestCase):
    """K9: both compose services set the path, so no .env file the Agent writes can move it."""

    def test_both_services(self):
        with open(os.path.join(HERE, "..", "..", "docker-compose.yml"), encoding="utf-8") as f:
            text = f.read()
        self.assertEqual(text.count("      OPENCLAW_CONFIG_PATH: /home/node/.openclaw/openclaw.json\n"), 2)
        self.assertEqual(text.count("      OPENCLAW_STATE_DIR: /home/node/.openclaw\n"), 2)

    def test_the_stage_two_switch(self):
        """K11: named even when empty, so no .env file can set it."""
        with open(os.path.join(HERE, "..", "..", "docker-compose.yml"), encoding="utf-8") as f:
            text = f.read()
        self.assertEqual(text.count("      OPENCLAW_CONFIG_LOCK: ${OPENCLAW_CONFIG_LOCK:-}\n"), 2)


if __name__ == "__main__":
    unittest.main()
