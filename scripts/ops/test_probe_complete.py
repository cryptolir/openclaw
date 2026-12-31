#!/usr/bin/env python3
"""The remote probe parses, and a probe that stops part-way is reported
(agents_server_diagnostic.sh).

The probe is a here-document sent to each host over ssh, so `bash -n` on the script never
parses it, and its stderr is dropped. From 2026-10-14 to 2026-12-04 seven lines of it read
`<<< "$logs\" \\`: a syntax error at the first of them. Every host ran the server-health
section and nothing after it (no agent status, no secrets containment, no env source), and
the report looked normal because some lines did come back.

Run: python3 scripts/ops/test_probe_complete.py
"""
import os
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "agents_server_diagnostic.sh")
STOPPED = "Scan stopped part-way"


def probe():
    with open(SCRIPT, encoding="utf-8") as f:
        text = f.read()
    start = text.index("<<'REMOTE'")
    return text[text.index("\n", start) + 1:text.index("\nREMOTE\n", start) + 1]


def scan(probe_output):
    """Run the whole script for one host with an `ssh` that prints probe_output."""
    with tempfile.TemporaryDirectory() as d:
        with open(os.path.join(d, "ssh"), "w", encoding="utf-8") as f:
            f.write("#!/bin/sh\ncat >/dev/null\ncat \"$(dirname \"$0\")/out\"\n")
        os.chmod(os.path.join(d, "ssh"), 0o755)
        with open(os.path.join(d, "out"), "w", encoding="utf-8") as f:
            f.write(probe_output)
        r = subprocess.run(["bash", SCRIPT, "--no-write", "dev"], capture_output=True, text=True,
                           env={"PATH": d + os.pathsep + os.environ["PATH"], "HOME": d, "TMPDIR": d,
                                "MODEL_ISSUES_FILE": os.path.join(d, "none"), "DEPS_ISSUES_FILE": os.path.join(d, "none")})
    assert r.returncode == 0, r.stderr
    return r.stdout


class ProbeComplete(unittest.TestCase):
    def test_the_probe_parses(self):
        r = subprocess.run(["bash", "-n"], input=probe(), capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_the_probe_is_the_whole_here_document(self):
        body = probe()
        self.assertIn('H="${HOST_NAME:-?}"', body)
        self.assertTrue(body.rstrip().endswith('em "METRIC|$H|reachable|yes|ok"'), body[-200:])

    def test_a_probe_that_reached_its_last_line_is_quiet(self):
        out = scan("METRIC|dev|load_1m|0.1|ok\nMETRIC|dev|reachable|yes|ok\n")
        self.assertNotIn(STOPPED, out)

    def test_a_probe_that_stopped_part_way_is_a_p0(self):
        out = scan("METRIC|dev|load_1m|0.1|ok\n")
        self.assertIn(f"P0  [dev/-] {STOPPED}", out)

    def test_a_host_that_gave_nothing_is_still_unreachable_only(self):
        out = scan("")
        self.assertIn("Host unreachable", out)
        self.assertNotIn(STOPPED, out)


if __name__ == "__main__":
    unittest.main()
