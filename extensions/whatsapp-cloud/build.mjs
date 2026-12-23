// Builds the folder an Agent gets in ~/.openclaw/extensions/whatsapp-cloud: one index.js, package.json
// and openclaw.plugin.json. No node_modules: the gateway itself provides openclaw/plugin-sdk.
//   node extensions/whatsapp-cloud/build.mjs [output folder]
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "tsdown";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(process.argv[2] ?? path.join(here, "dist"));

await build({
  config: false,
  entry: { index: path.join(here, "index.ts") },
  outDir: out,
  platform: "node",
  format: "esm",
  fixedExtension: false,
  external: [/^openclaw\//],
  dts: false,
  clean: false,
});
const { name, version, description, type, openclaw } = JSON.parse(
  await readFile(path.join(here, "package.json"), "utf8"),
);
const manifest = {
  name,
  version,
  private: true,
  description,
  type,
  openclaw: { ...openclaw, extensions: ["./index.js"] },
};
await mkdir(out, { recursive: true });
await writeFile(path.join(out, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
await copyFile(path.join(here, "openclaw.plugin.json"), path.join(out, "openclaw.plugin.json"));
