#!/usr/bin/env python3
"""Private servers are in the daily checks, and a list that could not be read is said out loud.
No network, no SSH. Run: python3 scripts/ops/test_private_servers.py"""
import os
import re
import subprocess
import tempfile
import unittest

import private_servers as ps

HERE = os.path.dirname(os.path.abspath(__file__))
A, B = "ps-" + "a" * 16, "ps-" + "b" * 16


def server(name, ip="192.0.2.7", label=None):
    return {"name": name, "labels": {ps.LABEL: name if label is None else label}, "public_net": {"ipv4": ip and {"ip": ip}}}


def run(script, listing, rc=0, args=()):
    """Run a script with a private_servers.py that prints `listing`, and an ssh that logs its arguments."""
    with tempfile.TemporaryDirectory() as d:
        with open(os.path.join(d, script), "w", encoding="utf-8") as f, open(os.path.join(HERE, script), encoding="utf-8") as src:
            f.write(src.read())
        with open(os.path.join(d, "private_servers.py"), "w", encoding="utf-8") as f:
            f.write(f"import sys\nprint({listing!r}, end='')\nsys.exit({rc})\n")
        with open(os.path.join(d, "ssh"), "w", encoding="utf-8") as f:
            f.write('#!/bin/sh\necho "$@" | head -1 >> "$(dirname "$0")/log"\n')
        os.chmod(os.path.join(d, "ssh"), 0o755)
        r = subprocess.run(["bash", os.path.join(d, script), *args], capture_output=True, text=True, stdin=subprocess.DEVNULL,
                           env={"PATH": d + os.pathsep + os.environ["PATH"], "HOME": d, "TMPDIR": d})
        log = os.path.join(d, "log")
        return r.stdout, open(log, encoding="utf-8").read() if os.path.exists(log) else ""


class TheList(unittest.TestCase):
    def test_only_servers_our_dashboard_made(self):
        found = ps.servers_from({"servers": [server(A), server(B, label="other"), server("web"), server("ps-short"), server(B, ip=None)]})
        self.assertEqual(found, {A: "192.0.2.7"})

    def test_an_address_that_is_not_one_is_refused(self):
        with self.assertRaises(ValueError):
            ps.servers_from({"servers": [server(A, ip="1.2.3.4; reboot")]})

    def test_no_token_is_no_servers_and_no_error(self):
        r = subprocess.run(["python3", os.path.join(HERE, "private_servers.py")], capture_output=True, text=True,
                           env={**os.environ, "PRIVATE_SERVERS_TOKEN_FILE": "/nonexistent"})
        self.assertEqual((r.returncode, r.stdout), (0, ""))

    def test_no_answer_is_an_error_without_the_token(self):
        with tempfile.NamedTemporaryFile("w", suffix="tok") as f:
            f.write("sekret"), f.flush()
            r = subprocess.run(["python3", os.path.join(HERE, "private_servers.py")], capture_output=True, text=True,
                               env={**os.environ, "PRIVATE_SERVERS_TOKEN_FILE": f.name, "HTTPS_PROXY": "http://127.0.0.1:9", "https_proxy": "http://127.0.0.1:9"})
        self.assertEqual((r.returncode, r.stdout), (1, ""))
        self.assertNotIn("sekret", r.stderr)


class TheScan(unittest.TestCase):
    SCRIPT = "agents_server_diagnostic.sh"

    def test_each_private_server_is_probed_under_its_own_host_key(self):
        out, log = run(self.SCRIPT, f"{A} 192.0.2.7\n{B} 192.0.2.8\n", args=["--no-write"])
        self.assertIn(f"Hosts:eu us dev team1 {A} {B} ", out.replace("    ", " "))
        self.assertIn(f"HostKeyAlias={A} root@192.0.2.7", log)
        self.assertIn(f"HostKeyAlias={B} root@192.0.2.8", log)
        self.assertIn("HostKeyAlias=89.167.70.46 root@89.167.70.46", log)
        self.assertNotIn("Private servers not checked", out)

    def test_no_private_server_leaves_the_scan_as_it_was(self):
        out, log = run(self.SCRIPT, "", args=["--no-write"])
        self.assertIn("Hosts:eu us dev team1 ", out.replace("    ", " "))
        self.assertNotIn("Private servers not checked", out)
        self.assertEqual(len(set(re.findall(r"root@\S+", log))), 4)

    def test_a_list_that_failed_is_an_issue(self):
        out, _ = run(self.SCRIPT, "", rc=1, args=["--no-write"])
        self.assertIn("Private servers not checked", out)


class TheCron(unittest.TestCase):
    def test_both_loops_reach_every_server(self):
        with open(os.path.join(HERE, "diagnostic-cron.sh"), encoding="utf-8") as f:
            text = f.read()
        part = text[text.index("PRUNE_REPORT=\"\"\n"):text.index("# 2. Run the scan")] + text[text.index("# 2.5 "):text.index("# 3. Commit")]
        with tempfile.TemporaryDirectory() as d:
            ops = os.path.join(d, "scripts", "ops")
            os.makedirs(ops)
            open(os.path.join(ops, "prune-gateway-images.sh"), "w").close()
            with open(os.path.join(ops, "private_servers.py"), "w", encoding="utf-8") as f:
                f.write(f"print('{A} 192.0.2.7')\n")
            script = f"REPO={d}; SSH_KEY=k; warn_sync() {{ echo \"WARN $1\"; }}\nssh() {{ cat >/dev/null; echo \"$9 ${{10}} ${{11}}\" >> {d}/log; }}\n" + part
            r = subprocess.run(["bash", "-uo", "pipefail", "-c", script], capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)
            with open(os.path.join(d, "log"), encoding="utf-8") as f:
                log = f.read()
        for name, ip in (("89.167.70.46",) * 2, ("5.161.84.219",) * 2, ("2.31.40.68",) * 2, (A, "192.0.2.7")):
            self.assertEqual(log.count(f"HostKeyAlias={name} root@{ip}"), 2, log)


if __name__ == "__main__":
    unittest.main()
