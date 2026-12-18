// Build a shareable release into app/release/<version>/:
//   PoE2-Gear-Compare-<version>-Setup.exe     installer (recommended)
//   PoE2-Gear-Compare-<version>-portable.zip  extract-and-run
//   SHA256SUMS.txt                            checksums of the two
//   RELEASE_NOTES.md                          paste into the GitHub release
//
// Usage (in app/):  npm run release            build
//                   npm run release -- --allow-dirty   build with uncommitted changes
// Bump "version" in app/package.json first for a new release.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const appDir = join(root, "app");
const { version } = JSON.parse(readFileSync(join(appDir, "package.json"), "utf8"));
const outDir = join(appDir, "release", version);
const allowDirty = process.argv.includes("--allow-dirty");

const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const fail = (msg) => {
  console.error(`\n✖ ${msg}`);
  process.exit(1);
};

// 1. Preconditions -----------------------------------------------------------------
if (!existsSync(join(root, "vendor", "pob2", "HeadlessWrapper.lua"))) {
  fail("vendor/pob2 is missing. Run `npm run sync-pob` first.");
}
const dirty = git("status", "--porcelain");
if (dirty && !allowDirty) {
  fail(`Uncommitted changes, so the release wouldn't match a commit:\n${dirty}\nCommit first, or pass --allow-dirty.`);
}
const tag = `v${version}`;
if (git("tag", "--list", tag) && git("rev-list", "-n", "1", tag) !== git("rev-parse", "HEAD")) {
  fail(`Tag ${tag} already exists on another commit. Bump "version" in app/package.json.`);
}

// 2. Build --------------------------------------------------------------------------
console.log(`Building PoE2 Gear Compare ${version} → ${outDir}`);
rmSync(outDir, { recursive: true, force: true });
// Run both with this same Node, no shell needed.
const run = (script, args = []) => {
  const r = spawnSync(process.execPath, [script, ...args], { cwd: appDir, stdio: "inherit" });
  if (r.status !== 0) fail(`${script} ${args.join(" ")} failed`);
};
run("build.mjs");
run(join(appDir, "node_modules", "electron-builder", "cli.js"), ["--win", "nsis", "zip"]);

// 3. Tidy: keep only what gets uploaded (plus win-unpacked for a quick local test) ---
const setup = `PoE2-Gear-Compare-${version}-Setup.exe`;
const portable = `PoE2-Gear-Compare-${version}-portable.zip`;
for (const f of [setup, portable]) if (!existsSync(join(outDir, f))) fail(`expected ${f} was not built`);
for (const f of readdirSync(outDir)) {
  // auto-update metadata and builder debug files: not used, not uploaded
  if (/\.blockmap$|^latest\.yml$|^builder-(debug|effective-config)\.ya?ml$|^\.icon-ico$/.test(f)) {
    rmSync(join(outDir, f), { recursive: true, force: true });
  }
}

// 4. Checksums + notes -----------------------------------------------------------------
const sha = (f) => createHash("sha256").update(readFileSync(join(outDir, f))).digest("hex");
writeFileSync(join(outDir, "SHA256SUMS.txt"), [setup, portable].map((f) => `${sha(f)}  ${f}`).join("\n") + "\n");

let prevTag = "";
try {
  prevTag = execFileSync("git", ["describe", "--tags", "--abbrev=0", "HEAD^"], {
    cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  }).trim();
} catch {
  /* first release */
}
const changes = prevTag
  ? git("log", "--pretty=format:- %s", `${prevTag}..HEAD`)
  : "- First release.";
const pobVersion = (readFileSync(join(root, "vendor", "pob2", "manifest.xml"), "utf8").match(/<Version[^>]*number="([^"]+)"/) ?? [])[1] ?? "?";
const mb = (f) => `${(statSync(join(outDir, f)).size / 1048576).toFixed(0)} MB`;

writeFileSync(
  join(outDir, "RELEASE_NOTES.md"),
  `## PoE2 Gear Compare ${version}

Hover an item in Path of Exile 2, press **Ctrl+G**, and see the DPS / life / resistance change
against what you have equipped, calculated by Path of Building 2 (engine v${pobVersion} bundled).

### Download
- **${setup}** (${mb(setup)}): installer, recommended
- **${portable}** (${mb(portable)}): no install, extract the whole folder and run \`PoE2 Gear Compare.exe\`

Windows may show "Windows protected your PC" because the app isn't code-signed: **More info → Run anyway**.

### Before first use
1. Install [Path of Building 2](https://github.com/PathOfBuildingCommunity/PathOfBuilding-PoE2/releases).
2. In PoB2: **Import/Export Build** → log in → pick your character → **Import**. The overlay reads that import; it never logs in to your account itself.
3. Start PoE2 Gear Compare: it sits in the system tray (gold diamond). Click it for Settings.

### Hotkeys
| | |
|---|---|
| **Ctrl+G** over an item | compare; press again for PoB's full stat list |
| hold **Ctrl** | drag the popup |
| **Ctrl+Shift+G** | sync your character from PoB2 (press twice if it's stale to bring PoB2 forward) |
| **Ctrl+Shift+S** | Settings as an in-game overlay (Windowed/Borderless mode); Esc to go back |

### Changes
${changes}

### Checksums (SHA-256)
\`\`\`
${readFileSync(join(outDir, "SHA256SUMS.txt"), "utf8").trim()}
\`\`\`
`,
);

console.log(`
✔ Release ${version} ready in ${outDir}
  Upload to the GitHub release ${tag}:
    ${setup}  (${mb(setup)})
    ${portable}  (${mb(portable)})
    SHA256SUMS.txt
  Release text: RELEASE_NOTES.md${dirty ? "\n  ⚠ built with uncommitted changes (--allow-dirty)" : ""}`);
