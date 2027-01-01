import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openshellBrowserArgs } from "./chrome.openshell.js";

const FIXED = ["--no-sandbox", "--disable-setuid-sandbox", "--no-zygote"];

describe("openshellBrowserArgs", () => {
  it("adds nothing outside OpenShell", () => {
    expect(openshellBrowserArgs({})).toEqual([]);
    expect(openshellBrowserArgs({ NODE_EXTRA_CA_CERTS: "/x" })).toEqual([]);
  });

  it("accepts only OpenShell's own key, and no certificate when it can't be read", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ca-"));
    try {
      const [key, ca] = [path.join(dir, "k.pem"), path.join(dir, "ca.crt")];
      const ssl = (...args: string[]) =>
        execFileSync("openssl", args, { stdio: ["ignore", "pipe", "ignore"] });
      ssl(
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-subj",
        "/CN=t",
        "-keyout",
        key,
        "-out",
        ca,
      );
      const want = execFileSync("openssl", ["dgst", "-sha256", "-binary"], {
        input: ssl("pkey", "-in", key, "-pubout", "-outform", "DER"),
      }).toString("base64");
      expect(openshellBrowserArgs({ OPENSHELL_SANDBOX: "1", NODE_EXTRA_CA_CERTS: ca })).toEqual([
        ...FIXED,
        `--ignore-certificate-errors-spki-list=${want}`,
      ]);
      fs.writeFileSync(ca, "broken");
      for (const file of [ca, undefined]) {
        expect(openshellBrowserArgs({ OPENSHELL_SANDBOX: "1", NODE_EXTRA_CA_CERTS: file })).toEqual(
          FIXED,
        );
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
