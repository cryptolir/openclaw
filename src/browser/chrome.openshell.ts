import { X509Certificate, createHash } from "node:crypto";
import fs from "node:fs";

/**
 * AgentGlob: what the browser needs inside OpenShell, and nothing elsewhere.
 * - Its helper process ("zygote") can't start there, and the browser stops with it. Without that helper it has no
 *   sandbox of its own: OpenShell is the one around it.
 * - OpenShell reads every call with a certificate of its own, made new at each start. Programs find it by a variable;
 *   the browser only looks in a database we can't write. So it is told to accept a server that sends this key's
 *   certificate. The browser does not check that the key signed the rest: fine only while OpenShell reads every HTTPS
 *   call itself, so never allow an address there that OpenShell passes on unread.
 */
export function openshellBrowserArgs(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.OPENSHELL_SANDBOX !== "1") {
    return [];
  }
  const args = ["--no-sandbox", "--disable-setuid-sandbox", "--no-zygote"];
  try {
    const own = new X509Certificate(fs.readFileSync(env.NODE_EXTRA_CA_CERTS ?? ""));
    const key = own.publicKey.export({ type: "spki", format: "der" });
    args.push(
      `--ignore-certificate-errors-spki-list=${createHash("sha256").update(key).digest("base64")}`,
    );
  } catch {
    // Without it pages show a certificate error: safe, and seen at once.
  }
  return args;
}
