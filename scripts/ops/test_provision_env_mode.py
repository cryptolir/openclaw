#!/usr/bin/env python3
"""provision-agent.sh creates a new Agent's docker.env readable by its owner only (mode 600).

Runs the real script against a temp folder, with ssh, docker, chown and sleep replaced by stubs,
under the loose umask (022) the servers use.

Run: python3 scripts/ops/test_provision_env_mode.py
"""
import os
import stat
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "provision-agent.sh")

STUBS = {
    "ssh": 'shift; exec "$@"',
    # At `compose up` the file must already be private: record its mode then, too.
    "docker": 'case "$1" in inspect) echo running;; compose) stat -c %a "$MODE_OF" > "$MODE_AT_UP";; esac',
    "chown": "exit 0",
    "sleep": "exit 0",
}


class ProvisionEnvMode(unittest.TestCase):
    def test_new_docker_env_is_600(self):
        with tempfile.TemporaryDirectory() as d:
            agents, compose, stubs = (os.path.join(d, n) for n in ("agents", "compose", "bin"))
            for p in (os.path.join(agents, "sibling"), compose, stubs):
                os.makedirs(p)
            with open(os.path.join(agents, "sibling", "docker.env"), "w") as f:
                f.write("OPENCLAW_GATEWAY_PORT=18789\nOPENCLAW_BRIDGE_PORT=18790\nOPENCLAW_IMAGE=img:1\n")
            with open(os.path.join(compose, ".env"), "w") as f:
                f.write("OPENAI_API_KEY=fake-key\n")
            for name, body in STUBS.items():
                p = os.path.join(stubs, name)
                with open(p, "w") as f:
                    f.write("#!/usr/bin/env bash\n" + body + "\n")
                os.chmod(p, 0o755)

            with open(SCRIPT, encoding="utf-8") as f:
                text = f.read()
            for old, new in (('AGENTS_DIR="/root/.openclaw/agents"', f'AGENTS_DIR="{agents}"'),
                             ('COMPOSE_DIR="/opt/openclaw"', f'COMPOSE_DIR="{compose}"')):
                self.assertEqual(text.count(old), 1, old)
                text = text.replace(old, new)
            script = os.path.join(d, "provision.sh")
            with open(script, "w", encoding="utf-8") as f:
                f.write(text)

            env_file = os.path.join(agents, "newone", "docker.env")
            at_up = os.path.join(d, "mode-at-up")
            r = subprocess.run(["bash", script, "newone", "1stclaw"], capture_output=True, text=True, umask=0o022,
                               env={"PATH": stubs + os.pathsep + os.environ["PATH"], "MODE_OF": env_file,
                                    "MODE_AT_UP": at_up})
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
            self.assertEqual(stat.S_IMODE(os.stat(env_file).st_mode), 0o600)
            with open(at_up) as f:
                self.assertEqual(f.read().strip(), "600")
            with open(env_file) as f:
                body = f.read()
            self.assertIn("OPENAI_API_KEY=fake-key\n", body)
            self.assertIn("OPENCLAW_IMAGE=img:1\n", body)


if __name__ == "__main__":
    unittest.main()
