// Sync the overlay's copy of Path of Building 2 with your installed PoB2.
//
//   node tools/sync-pob.mjs            copy if the installed version is newer, verify, switch over
//   node tools/sync-pob.mjs --check    only report versions
//   node tools/sync-pob.mjs --force    sync even if the versions match
//   node tools/sync-pob.mjs --dry-run  build and check the new copy, but don't switch over
//   node tools/sync-pob.mjs --pob "D:\Some\Other\PoB2 folder"
//   --from <dir> / --dest <dir>        folders holding the current pob2/ + runtime/ and
//                                      where to put the new ones (default: vendor/)
//
// The app's "Update" button in Settings runs this too (in the exe with --dest in userData).
//
// Everything is built in vendor/*.new first and checked with a real character load and
// item comparison. Only if that passes are the old folders moved to vendor/*.old and the
// new ones put in place, so a bad update can never leave the overlay broken.
import { spawn, execFileSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync, mkdirSync, copyFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const vendor = opt("--dest") ?? join(root, "vendor");
const from = opt("--from") ?? vendor;
const pobInstall = opt("--pob") ?? join(process.env.APPDATA ?? "", "Path of Building Community (PoE2)");

// What we take from the PoB2 install. Everything else there (exe, graphics DLLs) is not needed headless.
const POB_DIRS = ["Classes", "Modules", "Data", "TreeData", "lua", "Assets"];
// Tree/item art is never drawn headless and is most of the size.
const IMAGES = /\.(zst|png|jpg|webp)$/i;
const POB_FILES = ["Launch.lua", "GameVersions.lua", "UpdateCheck.lua", "manifest.xml", "LICENSE.md"];
// lua51/lua-utf8 link against the Visual C++ runtime. PoB ships it next to its exe (app-local)
// rather than relying on the system having it, so we do the same: the release must start on a
// PC without the VC++ redistributable installed.
const RUNTIME_DLLS = ["lua51.dll", "lua-utf8.dll", "vcruntime140.dll", "vcruntime140_1.dll"];
// Headless stubs are not shipped in the installer; fetched from GitHub for the matching version.
const HEADLESS_FILES = ["HeadlessWrapper.lua", "_SimpleGraphic.def.lua"];

const VERSION_SYM = /luaJIT_version_2_1_\d+/g;

function say(msg) {
  console.log(msg);
}
function die(msg) {
  console.error(`\n✖ ${msg}`);
  process.exit(1);
}

// Anything unexpected (missing file, full disk): one readable line, no stack trace.
process.on("uncaughtException", (err) => die(`Update stopped, the current copy is unchanged.\n${err.message}`));

function pobVersion(dir) {
  try {
    const xml = readFileSync(join(dir, "manifest.xml"), "utf8");
    return xml.match(/<Version[^>]*number="([^"]+)"/)?.[1];
  } catch {
    return undefined;
  }
}

function versionSymbols(file) {
  return [...new Set(readFileSync(file).toString("latin1").match(VERSION_SYM) ?? [])];
}

function overlayBridgeRunning() {
  try {
    const out = execFileSync("powershell.exe", [
      "-NoProfile",
      "-Command",
      "Get-CimInstance Win32_Process -Filter \"Name='luajit.exe'\" | Select-Object -ExpandProperty ExecutablePath",
    ]).toString();
    const ours = join(vendor, "runtime", "luajit.exe").toLowerCase();
    return out.split(/\r?\n/).some((p) => p.trim().toLowerCase() === ours);
  } catch {
    return false;
  }
}

async function fetchHeadlessFiles(version, destDir, fallbackDir) {
  for (const f of HEADLESS_FILES) {
    let got = false;
    const existing = existsSync(join(fallbackDir, f));
    // Without a file for this exact version, a copy known to work beats whatever master has.
    for (const ref of existing ? [`v${version}`] : [`v${version}`, "master"]) {
      const url = `https://raw.githubusercontent.com/PathOfBuildingCommunity/PathOfBuilding-PoE2/${ref}/src/${f}`;
      try {
        const res = await fetch(url);
        if (res.ok) {
          writeFileSync(join(destDir, f), Buffer.from(await res.arrayBuffer()));
          say(`  ${f}: downloaded (${ref})`);
          got = true;
          break;
        }
      } catch {
        /* offline: fall through */
      }
    }
    if (!got) {
      if (!existing) die(`Could not download ${f} and there is no existing copy to reuse.`);
      copyFileSync(join(fallbackDir, f), join(destDir, f));
      say(`  ${f}: kept existing copy (download failed)`);
    }
  }
}

/** Copy luajit.exe and point its LuaJIT version import at the one PoB's lua51.dll exports. */
function buildRuntime(destDir) {
  mkdirSync(destDir, { recursive: true });
  for (const dll of RUNTIME_DLLS) {
    const src = join(pobInstall, dll);
    if (!existsSync(src)) die(`${dll} not found in the PoB2 install (${pobInstall}).`);
    copyFileSync(src, join(destDir, dll));
  }

  const exeSrc = [join(from, "runtime", "luajit.exe"), join(process.env.LOCALAPPDATA ?? "", "Programs", "LuaJIT", "bin", "luajit.exe")]
    .find(existsSync);
  if (!exeSrc) die("No luajit.exe found (neither vendor/runtime nor a LuaJIT install).");
  const exe = readFileSync(exeSrc);

  const [dllSym, ...extra] = versionSymbols(join(destDir, "lua51.dll"));
  if (!dllSym || extra.length) die(`Could not identify the LuaJIT version in PoB's lua51.dll (${[dllSym, ...extra].join(", ")}).`);
  const exeSyms = versionSymbols(exeSrc);
  if (exeSyms.length !== 1) die(`Could not identify the LuaJIT version import in ${exeSrc}.`);
  const exeSym = exeSyms[0];

  if (exeSym === dllSym) {
    say(`  luajit.exe: already matches ${dllSym}`);
    writeFileSync(join(destDir, "luajit.exe"), exe);
  } else {
    if (exeSym.length !== dllSym.length) die(`Version names differ in length (${exeSym} vs ${dllSym}); can't patch safely.`);
    const patched = Buffer.from(exe.toString("latin1").replace(exeSym, dllSym), "latin1");
    writeFileSync(join(destDir, "luajit.exe"), patched);
    say(`  luajit.exe: import patched ${exeSym} → ${dllSym}`);
  }
}

/** Boot the staged PoB, load a character, compare the test helmet. */
function verify(runtimeDir, pobDir) {
  const candidates = [
    join(process.env.APPDATA ?? "", "poe2-gear-compare", "last-character.json"),
    join(pobInstall, "poe_api_response.json"),
  ];
  const charFile = candidates.find((f) => {
    try {
      const d = JSON.parse(readFileSync(f, "utf8"));
      return Array.isArray((d.character ?? d).equipment);
    } catch {
      return false;
    }
  });
  const itemFile = join(root, "pob-bridge", "test-items", "helmet.txt");

  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^LUA_(C?PATH|INIT)/i.test(k)) delete env[k];

  return new Promise((resolvePromise, rejectPromise) => {
    let child;
    const reject = (e) => {
      clearTimeout(timer);
      child?.kill();
      rejectPromise(e);
    };
    child = spawn(join(runtimeDir, "luajit.exe"), [join(root, "pob-bridge", "bridge.lua")], { cwd: pobDir, env });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-3000)));
    var timer = setTimeout(() => reject(new Error(`timed out. Last output:\n${stderr}`)), 90_000);
    const send = (o) => child.stdin.write(JSON.stringify(o) + "\n");
    const result = { version: undefined, character: undefined, compare: undefined };

    child.on("exit", (code) => {
      clearTimeout(timer);
      if (result.version && (!charFile || result.compare)) resolvePromise(result);
      else reject(new Error(`PoB exited (code ${code}) before the check finished. Last output:\n${stderr}`));
    });
    child.on("error", (e) => reject(e));

    createInterface({ input: child.stdout }).on("line", (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.event === "fatal") return reject(new Error(msg.error));
      if (msg.event === "ready") {
        result.version = msg.version;
        if (!charFile) return child.stdin.end();
        return send({ id: 1, cmd: "load", path: charFile });
      }
      if (!msg.ok) return reject(new Error(`${msg.id === 1 ? "load" : "compare"} failed: ${msg.error}`));
      if (msg.id === 1) {
        result.character = msg.character;
        // Check against the strongest skill; PoB's default main skill may do no damage.
        const top = [...msg.skills].sort((x, y) => y.dps - x.dps)[0];
        send({ id: 2, cmd: "compare", itemText: readFileSync(itemFile, "utf8"), skills: top ? [top.index] : [] });
      } else if (msg.id === 2) {
        result.compare = msg;
        child.stdin.end();
      }
    });
  });
}

/** Rename, waiting out short locks (antivirus and indexing like freshly copied files). */
function move(src, dst) {
  for (let i = 0; ; i++) {
    try {
      return renameSync(src, dst);
    } catch (err) {
      if (i === 10) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    }
  }
}

/** Put the staged folders in place; if any step fails, put the old ones back. */
function swapIn(names) {
  const undo = [];
  try {
    for (const name of names) {
      const live = join(vendor, name);
      const old = join(vendor, `${name}.old`);
      rmSync(old, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
      if (existsSync(live)) {
        move(live, old);
        undo.unshift(() => move(old, live));
      }
      move(join(vendor, `${name}.new`), live);
      undo.unshift(() => move(live, join(vendor, `${name}.new`)));
    }
  } catch (err) {
    for (const step of undo) step();
    die(`Could not replace the old copy, so it was kept.\n${err.message}`);
  }
}

// ---------------------------------------------------------------------------
const installed = pobVersion(pobInstall);
const current = pobVersion(join(from, "pob2"));
if (!installed) die(`No PoB2 install found at ${pobInstall} (use --pob <folder>).`);

say(`Installed PoB2:   v${installed}   (${pobInstall})`);
say(`Overlay's copy:   ${current ? "v" + current : "none"}`);

if (flag("--check")) {
  say(installed === current ? "\nUp to date." : "\nAn update is available: run without --check to sync.");
  process.exit(0);
}
if (installed === current && !flag("--force")) {
  say("\nAlready up to date (use --force to sync anyway).");
  process.exit(0);
}
const dryRun = flag("--dry-run");
if (!dryRun && overlayBridgeRunning()) die("The overlay is running. Quit it from its tray icon, then run this again.");

const stagedPob = join(vendor, "pob2.new");
const stagedRuntime = join(vendor, "runtime.new");
rmSync(stagedPob, { recursive: true, force: true });
rmSync(stagedRuntime, { recursive: true, force: true });

say("\nCopying PoB2 files…");
mkdirSync(stagedPob, { recursive: true });
for (const d of POB_DIRS) cpSync(join(pobInstall, d), join(stagedPob, d), {
  recursive: true,
  filter: (src) => !IMAGES.test(src),
});
for (const f of POB_FILES) cpSync(join(pobInstall, f), join(stagedPob, f));

say("Fetching headless stubs…");
await fetchHeadlessFiles(installed, stagedPob, join(from, "pob2"));

say("Preparing runtime…");
buildRuntime(stagedRuntime);

say("Checking the new copy (boot, load character, compare test helmet)…");
let check;
try {
  check = await verify(stagedRuntime, stagedPob);
} catch (err) {
  die(`Check failed, nothing was changed. The staged files are in vendor/*.new for inspection.\n${err.message}`);
}
if (check.character) {
  const slot = check.compare.slots[0];
  const skill = slot?.skills[0];
  say(`  PoB v${check.version} loaded ${check.character.name} (level ${check.character.level} ${check.character.class})`);
  if (skill) say(`  test helmet: ${skill.label} ${Math.round(skill.before)} → ${Math.round(skill.after)} DPS (${check.compare.ms} ms)`);
} else {
  say(`  PoB v${check.version} booted (no character file found, so no comparison was checked)`);
}

if (dryRun) {
  rmSync(stagedPob, { recursive: true, force: true });
  rmSync(stagedRuntime, { recursive: true, force: true });
  say(`\n✔ Dry run passed: PoB2 v${installed} works with the overlay. Nothing was changed.`);
  process.exit(0);
}

swapIn(["pob2", "runtime"]);
say(`\n✔ Overlay now uses PoB2 v${installed}. The previous copy is in vendor/pob2.old and vendor/runtime.old.`);
