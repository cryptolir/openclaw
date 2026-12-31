#!/usr/bin/env python3
"""Failed model calls reach the daily report, with the reason (model_failures.py). All lines are made up.

Run: python3 scripts/ops/test_model_failures.py
"""
import contextlib
import io
import os
import subprocess
import tempfile
import unittest

import model_failures as mf

HERE = os.path.dirname(os.path.abspath(__file__))


def attempt(error, session="agent:main:main"):
    """What one failed attempt logs: a line for the global lane and one for the session lane."""
    end = f'durationMs=9 error="FailoverError: {error}"'
    return [f"2026-01-01T00:00:00.000Z [diagnostic] lane task error: lane=main {end}",
            f"2026-01-01T00:00:00.001Z [diagnostic] lane task error: lane=session:{session} {end}"]


LIMIT = attempt("⚠️ API rate limit reached. Please try again later.")


def report(*rows):
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        mf.report(rows)
    return out.getvalue().splitlines()


class Read(unittest.TestCase):
    def reasons(self, *errors):
        found, _ = mf.openclaw_failures(sum((attempt(e) for e in errors), []), "openai-codex")
        return dict(found)

    def test_one_failed_attempt_counts_once(self):
        self.assertEqual(dict(mf.openclaw_failures(LIMIT * 3, "openai-codex")[0]), {("openai-codex", "rate limit"): 3})

    def test_each_reason(self):
        for error, reason in [
            ("⚠️ Venice returned a billing error — your API key has run out of credits", "no credit"),
            ("HTTP 402: This request requires more credits", "no credit"),
            ("OAuth token refresh failed for openai-codex: try again", "sign-in or key refused"),
            ("LLM request unauthorized.", "sign-in or key refused"),
            ("Unknown model: openai-codex/gpt-0", "model not found"),
            ("LLM request timed out.", "timeout"),
            ("The AI service is temporarily unavailable (HTTP 503).", "provider down"),
            ("LLM request failed.", "other error"),
        ]:
            self.assertEqual(self.reasons(error), {("openai-codex", reason): 1}, error)

    def test_the_provider_in_the_line_wins_over_the_first_choice(self):
        self.assertEqual(self.reasons("Unknown model: venice/x"), {("venice", "model not found"): 1})

    def test_a_cooldown_has_the_reason_of_the_failure_before_it(self):
        wait = "No available auth profile for openai-codex (all in cooldown or unavailable)."
        self.assertEqual(self.reasons("LLM request timed out.", wait), {("openai-codex", "timeout"): 2})

    def test_other_lines_are_not_failures(self):
        lines = ["2026-01-01T00:00:00.429Z [ws] res chat.send 402ms", "- rate limit 429 in a message",
                 '2026-01-01T00:00:00Z [diagnostic] lane task error: lane=session:a durationMs=1 error="Error: 401"']
        self.assertEqual(mf.openclaw_failures(lines, "venice"), ({}, 0))

    def test_a_reply_that_failed_on_every_model_is_counted(self):
        self.assertEqual(mf.openclaw_failures(["x Embedded agent failed before reply: All models failed (2): a | b"], "venice")[1], 1)

    def test_hermes_counts_attempts_inside_the_window(self):
        line = "2026-01-0%d 10:00:00,1 WARNING [s] agent.conversation_loop: API call failed (attempt 1/3) provider=openai-codex model=m summary=HTTP 429: The usage limit has been reached"
        found = mf.hermes_failures([line % 1, line % 2, "  more text", line % 3], "2026-01-02 00:00:00", "2026-01-02 23:59:59")
        self.assertEqual(dict(found), {("openai-codex", "rate limit"): 1})


class Report(unittest.TestCase):
    def test_no_fallback_is_a_p1(self):
        (line,) = report("MODELFAIL|us|pm|openai-codex|rate limit|39|0|0")
        self.assertTrue(line.startswith("ISSUE|P1|us|pm|openai-codex: rate limit|"), line)
        self.assertIn("pm 39, no fallback", line)

    def test_with_a_fallback_it_is_a_p2_and_a_blip_is_quiet(self):
        self.assertTrue(report("MODELFAIL|eu|a|venice|timeout|3|1|0")[0].startswith("ISSUE|P2|eu|a|"))
        self.assertEqual(report("MODELFAIL|eu|a|venice|timeout|2|1|0"), [])

    def test_a_dead_sign_in_or_no_credit_is_a_p1_from_the_first_call(self):
        for reason in ("sign-in or key refused", "no credit"):
            self.assertTrue(report(f"MODELFAIL|eu|a|venice|{reason}|1|2|0")[0].startswith("ISSUE|P1|"), reason)

    def test_failed_on_every_model_is_a_p1(self):
        self.assertTrue(report("MODELFAIL|eu|a|venice|timeout|3|1|2")[0].startswith("ISSUE|P1|"))

    def test_agents_that_fail_together_share_one_line(self):
        (line,) = report("MODELFAIL|dev|a|openai-codex|rate limit|12|2|0", "MODELFAIL|us|b|openai-codex|rate limit|9|0|0")
        self.assertTrue(line.startswith("ISSUE|P1|fleet|openai-codex|"), line)
        self.assertIn("a 12; b 9, no fallback", line)

    def test_an_agent_that_could_not_be_read_is_named(self):
        self.assertIn("a, b", report("MODELFAIL_UNREAD|eu|a, b")[0])


class Diagnostic(unittest.TestCase):
    def scan(self, answer):
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "ssh"), "w") as f:
                f.write('#!/bin/sh\ncat >/dev/null\ncase "$*" in *" collect"*) cat "$(dirname "$0")/fails" ;; '
                        '*) echo "METRIC|dev|reachable|yes|ok" ;; esac\n')
            os.chmod(os.path.join(d, "ssh"), 0o755)
            with open(os.path.join(d, "fails"), "w") as f:
                f.write(answer)
            r = subprocess.run(["bash", os.path.join(HERE, "agents_server_diagnostic.sh"), "--no-write", "dev"], capture_output=True, text=True,
                               env={"PATH": d + os.pathsep + os.environ["PATH"], "HOME": d, "TMPDIR": d,
                                    "MODEL_ISSUES_FILE": d + "/none", "DEPS_ISSUES_FILE": d + "/none"})
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout

    def test_the_failures_are_in_the_report(self):
        out = self.scan("MODELFAIL|dev|pm|openai-codex|rate limit|39|0|0\nMODELFAIL_END|dev\n")
        self.assertIn("P1  [dev/pm] openai-codex: rate limit", out)
        self.assertNotIn("did not finish", out)

    def test_a_scan_that_did_not_finish_is_reported(self):
        self.assertIn("P2  [dev/-] Model failure scan did not finish", self.scan(""))


if __name__ == "__main__":
    unittest.main()
