"""deploy.sh and the key guard: runs the real script, with ssh, docker and sleep pretended."""
import os, pathlib, subprocess, tempfile, unittest

SCRIPT = pathlib.Path(__file__).with_name("deploy.sh")
OLD = "OPENCLAW_IMAGE=old\n"


class DeployKeyGuard(unittest.TestCase):
    def roll(self, look, ask="true"):
        """look: the exit code of the look into the image. ask: runs before ssh asks if an Agent is guarded. Answers (output, exit code, {agent: docker.env})."""
        with tempfile.TemporaryDirectory() as d:
            root = pathlib.Path(d)
            for a in ("free", "guarded"):
                (root / "agents" / a).mkdir(parents=True)
                (root / "agents" / a / "docker.env").write_text(OLD)
            (root / "key-guard/agents").mkdir(parents=True)
            (root / "key-guard/agents/guarded.env").write_text("venice=agkg_x\n")
            (root / "compose").mkdir()
            ops, bin_ = root / "ops", root / "bin"
            ops.mkdir(), bin_.mkdir()
            text = SCRIPT.read_text()
            for a, b in (("/root/.openclaw/agents", root / "agents"), ("/root/.openclaw/key-guard", root / "key-guard"), ("/opt/openclaw", root / "compose")):
                self.assertIn(a, text)
                text = text.replace(a, str(b))
            (ops / "deploy.sh").write_text(text)
            (ops / "prune-gateway-images.sh").write_text("true\n")
            fakes = {
                # `ssh <server> <command…>`: run it here.
                "ssh": f'shift; [[ "$1" != *"echo guarded"* ]] || {ask} || exit 255; if [ $# = 1 ]; then exec bash -c "$1"; else exec "$@"; fi',
                "docker": f'echo "$@" >> {root}/calls; case "$1" in run) exit {look};; inspect) echo running;; esac',
                "sleep": "exit 0",
            }
            for name, body in fakes.items():
                (bin_ / name).write_text(f"#!/bin/bash\n{body}\n")
                (bin_ / name).chmod(0o755)
            r = subprocess.run(["bash", str(ops / "deploy.sh"), "v1", "1stclaw"], capture_output=True, text=True,
                               env={**os.environ, "PATH": f"{bin_}:{os.environ['PATH']}"}, timeout=60)
            self.calls = (root / "calls").read_text()
            return r.stdout + r.stderr, r.returncode, {a: (root / "agents" / a / "docker.env").read_text() for a in ("free", "guarded")}

    def test_an_image_that_knows_the_guard_goes_to_every_agent(self):
        out, code, env = self.roll(0)
        self.assertEqual(code, 0, out)
        self.assertIn("2 rolled, 0 failed, 0 skipped", out)
        self.assertNotIn(OLD, env.values())
        self.assertIn("All deployments succeeded", out)
        look = next(c for c in self.calls.splitlines() if c.startswith("run "))
        self.assertRegex(look, r"--init --name (key-guard-look-\d+) --pull never --network none .*--entrypoint grep \S+:v1 -rqsF venice\.key-guard:8787 /app/dist$")
        self.assertRegex(self.calls, r"(?m)^rm -f key-guard-look-\d+$")

    def test_a_guarded_agent_is_skipped_and_the_roll_goes_on(self):
        for look in (1, 2, 124):  # not there, no answer, too slow
            out, code, env = self.roll(look)
            self.assertEqual(code, 0, out)
            self.assertIn("1 rolled, 0 failed, 1 skipped", out)
            self.assertIn("SKIPPED: guarded is behind the key guard", out)
            self.assertEqual(env["guarded"], OLD)
            self.assertNotEqual(env["free"], OLD)
            self.assertNotIn("All deployments succeeded", out)

    def test_an_unanswered_question_skips_and_says_so(self):
        out, code, env = self.roll(1, ask="false")
        self.assertEqual((code, set(env.values())), (0, {OLD}), out)
        self.assertIn("could not check if free is behind", out)
        self.assertNotIn("free is behind the key guard and", out)


if __name__ == "__main__":
    unittest.main()
