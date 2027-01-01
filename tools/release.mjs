// Build a shareable release into app/release/<version>/:
//   PoE2-Gear-Compare-<version>-Setup.exe     installer (recommended)
//   PoE2-Gear-Compare-<version>-portable.zip  one folder, PoeGearComparison: extract-and-run
//   PoE2-Gear-Compare-<version>-firefox-addon.zip  trade site addon (unsigned)
//   PoE2-Gear-Compare-<version>-chrome-addon.zip   the same for Chrome: one folder to load
//   SHA256SUMS.txt                            checksums of the four
//   RELEASE_NOTES.md                          paste into the GitHub release
//
// Usage (in app/):  npm run release            build
//                   npm run release -- --allow-dirty   build with uncommitted changes
//                   npm run release -- --folder=<name>   use release/<name>/ instead
// Bump "version" in app/package.json first for a new release.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { buildChromeAddon } from "./chrome-addon.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const appDir = join(root, "app");
const { version } = JSON.parse(readFileSync(join(appDir, "package.json"), "utf8"));
const folderName = process.argv.find((a) => a.startsWith("--folder="))?.slice(9) || version;
const outDir = join(appDir, "release", folderName);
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
const addonVersion = JSON.parse(readFileSync(join(root, "addon", "manifest.json"), "utf8")).version;
if (addonVersion !== version) fail(`addon/manifest.json is version ${addonVersion}, the app is ${version}. Make them match.`);
const tag = `v${version}`;
if (git("tag", "--list", tag) && git("rev-list", "-n", "1", tag) !== git("rev-parse", "HEAD")) {
  fail(`Tag ${tag} already exists on another commit. Bump "version" in app/package.json.`);
}

// A file that's open elsewhere (7-Zip, say) can't be replaced. Better to know before building.
for (const f of existsSync(outDir) ? readdirSync(outDir) : []) {
  try {
    closeSync(openSync(join(outDir, f), "r+"));
  } catch (err) {
    if (err.code === "EBUSY" || err.code === "EPERM") fail(`${f} is open in another program. Close it there, or pass --folder=<name>.`);
  }
}

// 2. Build -------------------------------------------------------------------------
// electron-builder writes into a staging folder in %TEMP%: inside the project, freshly
// extracted exe files get locked (indexing/antivirus/Explorer) while electron-builder is
// still editing them (EBUSY). The finished files are then moved into release/<version>/.
console.log(`Building PoE2 Gear Compare ${version} → ${outDir}`);
const staging = join(tmpdir(), `poe2-gear-compare-build-${Date.now()}`);
const run = (script, args = []) => {
  const r = spawnSync(process.execPath, [script, ...args], { cwd: appDir, stdio: "inherit" });
  if (r.status !== 0) fail(`${script} ${args.join(" ")} failed`);
};
run("build.mjs");
run(join(appDir, "node_modules", "electron-builder", "cli.js"), [
  "--win", "nsis", "zip", `-c.directories.output=${staging}`,
]);

// 3. Move the results into release/<version>/ ------------------------------------
const setup = `PoE2-Gear-Compare-${version}-Setup.exe`;
const portable = `PoE2-Gear-Compare-${version}-portable.zip`;
for (const f of [setup, portable]) if (!existsSync(join(staging, f))) fail(`expected ${f} was not built`);
const addon = `PoE2-Gear-Compare-${version}-firefox-addon.zip`;
const chromeAddon = `PoE2-Gear-Compare-${version}-chrome-addon.zip`;
const tryRm = (p) => {
  try {
    rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    return true;
  } catch {
    return false;
  }
};
mkdirSync(outDir, { recursive: true });
for (const f of [setup, portable, addon, chromeAddon, "SHA256SUMS.txt", "RELEASE_NOTES.md"]) tryRm(join(outDir, f));
const move = (from, to) => {
  try {
    renameSync(from, to);
  } catch {
    copyFileSync(from, to); // different drive
    rmSync(from, { force: true });
  }
};
move(join(staging, setup), join(outDir, setup));
// electron-builder puts the files at the top level of its zip. Pack them again inside one folder,
// so extracting never scatters them.
const folder = "PoeGearComparison";
const zipTool = join(appDir, "node_modules", "electron-winstaller", "vendor", "7z-x64.exe");
execFileSync(zipTool, ["x", "-y", `-o${join(staging, folder)}`, join(staging, portable)], { stdio: "ignore" });
execFileSync(zipTool, ["a", "-tzip", "-mx=7", join(staging, "packed.zip"), folder], { cwd: staging, stdio: "ignore" });
move(join(staging, "packed.zip"), join(outDir, portable));
// manifest.json has to sit at the top level of the zip.
const psQuote = (s) => `'${s.replaceAll("'", "''")}'`;
execFileSync("powershell.exe", [
  "-NoProfile", "-Command",
  `Compress-Archive -Path ${psQuote(join(root, "addon", "*"))} -DestinationPath ${psQuote(join(outDir, addon))} -ErrorAction Stop`,
]);
// Chrome loads a folder, so this zip has one in it.
const chromeFolder = "PoeGearCompareChromeAddon";
buildChromeAddon(join(staging, chromeFolder));
execFileSync(zipTool, ["a", "-tzip", join(outDir, chromeAddon), chromeFolder], { cwd: staging, stdio: "ignore" });
// The unpacked folder stays out of the project (test the Setup.exe or zip instead).
tryRm(staging);
// Leftovers from older layouts: unpacked builds, auto-update metadata, builder debug files.
for (const f of readdirSync(outDir)) {
  if (/\.blockmap$|^latest\.yml$|^builder-|^\.icon-ico$|^win-unpacked$/.test(f)) tryRm(join(outDir, f));
}
for (const d of readdirSync(join(appDir, "release"))) if (d.startsWith(".staging-") || d === ".icon-ico") tryRm(join(appDir, "release", d));

// 4. Checksums + notes -----------------------------------------------------------------
const sha = (f) => createHash("sha256").update(readFileSync(join(outDir, f))).digest("hex");
writeFileSync(join(outDir, "SHA256SUMS.txt"), [setup, portable, addon, chromeAddon].map((f) => `${sha(f)}  ${f}`).join("\n") + "\n");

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
- **${portable}** (${mb(portable)}): no install, extract it and run \`PoE2 Gear Compare.exe\` in the \`PoeGearComparison\` folder
- **${addon}** or **${chromeAddon}**: optional browser addon that adds a Compare button to pathofexile.com/trade2 and pathofexile2.com/trade (setup below)

Windows may show "Windows protected your PC" because the app isn't code-signed: **More info → Run anyway**.

### Before first use
1. Install [Path of Building 2](https://github.com/PathOfBuildingCommunity/PathOfBuilding-PoE2/releases).
2. In PoB2: **Import/Export Build** → log in → pick your character → **Import**. The overlay reads that import; it never logs in to your account itself.
3. Start PoE2 Gear Compare: it sits in the system tray (gold diamond). Click it for Settings.

### Trade site addon
1. Load it in your browser:
   - **Firefox:** open \`about:debugging#/runtime/this-firefox\` → **Load Temporary Add-on…** → pick the Firefox addon zip.
   - **Chrome:** extract the Chrome addon zip somewhere it can stay, open \`chrome://extensions\`, switch on **Developer mode** → **Load unpacked** → pick the \`${chromeFolder}\` folder. Reload any trade page that's already open.
2. In the app's Settings, under **Trade site addon**, tick the box and click **Pair addon**, then type the code into the addon's setup page.

The addon isn't signed by Mozilla yet, so Firefox removes it when it closes. Chrome keeps it as long as the folder stays where it is.

### Hotkeys
| | |
|---|---|
| **Ctrl+G** over an item | compare; press again for PoB's full stat list |
| **Ctrl+Shift+D** over an item | price check: similar items for sale, and what yours may be worth |
| **Ctrl+Shift+V** with a special stash tab open | read the tab and add it to the Stash list with prices |
| hold **Ctrl** | drag the popup |
| **Ctrl+Shift+G** | sync your character from PoB2 (press twice if it's stale to bring PoB2 forward) |
| **Ctrl+Shift+S** | Settings as an in-game overlay (Windowed/Borderless mode); Esc to go back |

### Changes
${changes}

This product isn't affiliated with or endorsed by Grinding Gear Games in any way.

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
    ${addon}
    ${chromeAddon}
    SHA256SUMS.txt
  Release text: RELEASE_NOTES.md${dirty ? "\n  ⚠ built with uncommitted changes (--allow-dirty)" : ""}`);
