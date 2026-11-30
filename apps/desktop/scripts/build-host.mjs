import { execFileSync } from "node:child_process";
import { build } from "esbuild";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { childPluginNames } from "./plugin-files.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = join(here, "..");
const repoRoot = join(desktopRoot, "..", "..");
const outDir = join(desktopRoot, "build", "host");
const childPluginDir = join(repoRoot, "packages", "transport-dsh", "dist");

const external = [
  "electron",
  "@deepseek-ai/dsh-sdk-client",
  "@deepseek-ai/dsh",
  "@deepseek-ai/dsh-llm",
  "@deepseek-ai/dsh-session",
  // The model editor uses dsh's own provider catalog and file-lock writer;
  // resolve the pinned packages from app.asar/node_modules instead of baking a
  // multi-megabyte catalog into the host bundle.
  "@deepseek-ai/dsh-atomic-write",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-ai/*",
  "dotenv",
];

if (!existsSync(childPluginDir)) {
  throw new Error(`missing ${childPluginDir}; run the root build before build:host`);
}
const plugins = childPluginNames(await readdir(childPluginDir));
if (plugins.length === 0) {
  throw new Error(`no *-plugin.js in ${childPluginDir}; run the root build before build:host`);
}

await build({
  entryPoints: [join(desktopRoot, "src", "server", "host-main.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  outfile: join(outDir, "host.mjs"),
  external,
  banner: {
    js: "import { createRequire as __gpsCreateRequire } from 'module'; process.argv[1]=''; const require = __gpsCreateRequire(import.meta.url);",
  },
});
for (const name of plugins) {
  await build({
    entryPoints: [join(childPluginDir, name)],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    outfile: join(outDir, name),
  });
}
for (const name of ["host.mjs", ...plugins]) {
  execFileSync(process.execPath, ["--check", join(outDir, name)], { stdio: "inherit" });
}
console.log(`[desktop] host bundle + ${plugins.length} child plugins -> ${outDir}`);
