#!/usr/bin/env python3
"""The diagnostic's D5 block: every bind mount still has its host path
(agents_server_diagnostic.sh, the PYMNT block).

Runs the block's real code, cut out of the script, against a stubbed `docker` that answers
`ps` and `inspect` from a fixture, with real folders on disk as the mount sources.

Run: python3 scripts/ops/test_mount_source_check.py
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "agents_server_diagnostic.sh")

STUB = r'''#!/usr/bin/env python3
import json, os, sys
fx = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixture.json")))
a = sys.argv[1:]
if a[0] == "ps":
    print("\n".join(fx["containers"]))
    sys.exit(fx.get("ps_exit", 0))
elif a[0] == "inspect":
    if fx.get("inspect_garbage"):
        print("not json")
        sys.exit(1)
    gone = [i for i in a[1:] if fx["containers"][i] is None]
    print(json.dumps([fx["containers"][i] for i in a[1:] if fx["containers"][i] is not None]))
    sys.exit(1 if gone else 0)
'''

MISSING = "Container mounts a host path that no longer exists"
IN_TREE = "Container mounts a path inside a git worktree"
COUNT = "containers checked for missing or worktree bind-mount sources"


def check_code():
    with open(SCRIPT, encoding="utf-8") as f:
        text = f.read()
    start = text.index("<<'PYMNT'")
    return text[text.index("\n", start) + 1:text.index("\nPYMNT\n", start)]


def container(name, sources, status="running", policy="no", kind="bind"):
    return {"Name": "/" + name, "State": {"Status": status},
            "HostConfig": {"RestartPolicy": {"Name": policy}},
            "Mounts": [{"Type": kind, "Source": s, "Destination": "/x"} for s in sources]}


def run(containers, **fixture):
    """containers: id -> a `docker inspect` object, or None for one that went away after `ps`."""
    with tempfile.TemporaryDirectory() as d:
        stub = os.path.join(d, "docker")
        with open(stub, "w", encoding="utf-8") as f:
            f.write(STUB)
        os.chmod(stub, 0o755)
        with open(os.path.join(d, "fixture.json"), "w", encoding="utf-8") as f:
            json.dump(dict(fixture, containers=containers), f)
        r = subprocess.run([sys.executable, "-", "test"], input=check_code(), capture_output=True, text=True,
                           env={"PATH": d + os.pathsep + os.environ["PATH"]})
    assert r.returncode == 0, r.stderr
    return r.stdout


class MountSources(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.d = os.path.realpath(self._tmp.name)
        # a repo's own checkout, and a linked worktree of it
        self.repo = os.path.join(self.d, "repo")
        os.makedirs(os.path.join(self.repo, ".git", "worktrees", "wt-topic"))
        self.tree = os.path.join(self.d, "wt-topic")
        os.makedirs(os.path.join(self.tree, "services", "proxy"))
        with open(os.path.join(self.tree, ".git"), "w") as f:
            f.write(f"gitdir: {self.repo}/.git/worktrees/wt-topic\n")
        self.plain = os.path.join(self.d, "opt", "stack")
        os.makedirs(self.plain)

    def file(self, *parts):
        p = os.path.join(*parts)
        open(p, "w").close()
        return p

    def issues(self, out):
        return [l for l in out.splitlines() if l.startswith("ISSUE|")]

    def test_sources_outside_any_worktree_are_quiet(self):
        out = run({"a": container("stack-proxy", [self.file(self.plain, "Caddyfile"), self.plain]),
                   "b": container("in-repo", [self.file(self.repo, "compose.yml")])})
        self.assertEqual(self.issues(out), [], out)
        self.assertIn(f"METRIC|test|mount-sources|2 {COUNT}|ok", out)

    def test_a_missing_source_is_p1_and_names_the_container_and_the_path(self):
        gone = os.path.join(self.d, "removed-wt", "Caddyfile")
        out = run({"a": container("stack-proxy", [gone], policy="unless-stopped")})
        self.assertEqual(len(self.issues(out)), 1, out)
        self.assertIn(f"ISSUE|P1|test|host|{MISSING}|stack-proxy (running, restart policy unless-stopped) mounts {gone},", out)

    def test_the_check_creates_nothing_at_a_missing_source(self):
        gone = os.path.join(self.d, "removed-wt", "Caddyfile")
        run({"a": container("stack-proxy", [gone])})
        self.assertFalse(os.path.exists(os.path.dirname(gone)))

    def test_a_file_inside_a_linked_worktree_is_p2(self):
        src = self.file(self.tree, "services", "proxy", "Caddyfile")
        out = run({"a": container("stack-proxy", [src])})
        self.assertEqual(len(self.issues(out)), 1, out)
        self.assertIn(f"ISSUE|P2|test|host|{IN_TREE}|stack-proxy mounts {src} from the worktree {self.tree}.", out)

    def test_a_directory_inside_a_linked_worktree_is_p2(self):
        out = run({"a": container("stack-proxy", [os.path.join(self.tree, "services")])})
        self.assertIn(f"|{IN_TREE}|", out)

    def test_several_sources_in_one_worktree_are_one_finding(self):
        srcs = [self.file(self.tree, f"f{i}") for i in range(5)]
        out = run({"a": container("stack-proxy", srcs)})
        self.assertEqual(len(self.issues(out)), 1, out)
        self.assertIn("and 2 more", out)

    def test_a_submodule_is_not_a_worktree(self):
        sub = os.path.join(self.repo, "vendor", "lib")
        os.makedirs(sub)
        with open(os.path.join(sub, ".git"), "w") as f:
            f.write("gitdir: ../../.git/modules/vendor/lib\n")
        out = run({"a": container("stack-proxy", [self.file(sub, "conf")])})
        self.assertEqual(self.issues(out), [], out)

    def test_named_volumes_are_not_checked(self):
        out = run({"a": container("db", ["/var/lib/docker/volumes/gone/_data"], kind="volume")})
        self.assertEqual(self.issues(out), [], out)

    def test_a_stopped_one_off_is_skipped(self):
        gone = os.path.join(self.d, "gone")
        out = run({"a": container("old-job", [gone], status="exited")})
        self.assertEqual(self.issues(out), [], out)
        self.assertIn(f"|0 {COUNT}|ok", out)

    def test_a_stopped_container_docker_restarts_is_checked(self):
        gone = os.path.join(self.d, "gone")
        for policy in ("always", "unless-stopped"):
            out = run({"a": container("stack-proxy", [gone], status="exited", policy=policy)})
            self.assertIn(f"|{MISSING}|stack-proxy (exited, restart policy {policy})", out)

    def test_a_pipe_in_a_name_or_path_cannot_break_the_line(self):
        odd = os.path.join(self.d, "a|b")
        out = run({"a": container("stack|proxy", [odd])})
        line = self.issues(out)[0]
        self.assertEqual(line.count("|"), 5, line)

    def test_a_container_that_went_away_is_reported_as_unchecked(self):
        out = run({"a": container("stack-proxy", [self.plain]), "b": None})
        self.assertIn(f"|1 {COUNT}|warn", out)
        self.assertIn("ISSUE|P2|test|host|Mount source check failed|", out)
        self.assertIn("for 1 of 2 containers", out)

    def test_a_failed_docker_ps_is_a_finding(self):
        out = run({}, ps_exit=1)
        self.assertIn("ISSUE|P2|test|host|Mount source check failed|docker ps exited 1", out)

    def test_unreadable_inspect_output_is_a_finding_not_a_crash(self):
        out = run({"a": container("stack-proxy", [self.plain])}, inspect_garbage=True)
        self.assertIn("for 0 of 1 containers", out)

    def test_no_containers_is_quiet(self):
        out = run({})
        self.assertEqual(self.issues(out), [], out)
        self.assertIn(f"|0 {COUNT}|ok", out)


if __name__ == "__main__":
    unittest.main()
