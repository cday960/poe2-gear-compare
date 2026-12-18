// Bundles main, preload and renderer code with esbuild and copies static files.
import { build } from "esbuild";
import { cpSync, mkdirSync, rmSync } from "node:fs";

rmSync("dist", { recursive: true, force: true });

const common = { bundle: true, sourcemap: true, logLevel: "info", target: "es2023" };

await Promise.all([
  build({
    ...common,
    entryPoints: ["src/main/index.ts"],
    outfile: "dist/main/index.js",
    platform: "node",
    format: "cjs",
    // Native modules and Electron itself must be loaded at runtime, not bundled.
    external: ["electron", "uiohook-napi", "koffi"],
  }),
  build({
    ...common,
    entryPoints: ["src/preload/preload.ts"],
    outfile: "dist/preload/preload.js",
    platform: "node",
    format: "cjs",
    external: ["electron"],
  }),
  build({
    ...common,
    entryPoints: ["src/renderer/popup.ts", "src/renderer/settings.ts"],
    outdir: "dist/renderer",
    platform: "browser",
    format: "iife",
  }),
]);

mkdirSync("dist/renderer", { recursive: true });
for (const f of ["popup.html", "popup.css", "settings.html", "settings.css"]) {
  cpSync(`src/renderer/${f}`, `dist/renderer/${f}`);
}
