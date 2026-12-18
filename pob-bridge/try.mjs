// Quick manual test for the PoB bridge.
//   node pob-bridge/try.mjs <item.txt> [skillIndex ...] [--char <characterJson>]
// --char defaults to the file PoB2 writes after an import.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const charFlag = args.indexOf("--char");
const charArg = charFlag >= 0 ? args.splice(charFlag, 2)[1] : undefined;
const [itemPath, ...skillArgs] = args;
if (!itemPath) {
  console.error("usage: node pob-bridge/try.mjs <item.txt> [skillIndex ...] [--char <characterJson>]");
  process.exit(1);
}
const charPath = charArg || join(process.env.APPDATA, "Path of Building Community (PoE2)", "poe_api_response.json");
const skills = skillArgs.map(Number);

// Don't let a system-wide Lua install's search paths leak into PoB.
const env = { ...process.env };
for (const k of Object.keys(env)) if (/^LUA_(C?PATH|INIT)/i.test(k)) delete env[k];

const child = spawn(join(root, "vendor", "runtime", "luajit.exe"), [join(root, "pob-bridge", "bridge.lua")], {
  cwd: join(root, "vendor", "pob2"),
  stdio: ["pipe", "pipe", "pipe"],
  env,
});
let stderrTail = "";
child.stderr.on("data", (d) => (stderrTail = (stderrTail + d).slice(-2000)));
child.on("exit", (code) => {
  if (code) {
    console.error(`PoB bridge exited with code ${code}. Last output:\n${stderrTail}`);
    process.exit(1);
  }
});
const watchdog = setTimeout(() => {
  console.error(`Timed out waiting for PoB. Last output:\n${stderrTail}`);
  child.kill();
  process.exit(1);
}, 30000);

const pending = new Map();
let nextId = 1;
const call = (cmd, args = {}) =>
  new Promise((res) => {
    const id = nextId++;
    pending.set(id, res);
    child.stdin.write(JSON.stringify({ id, cmd, ...args }) + "\n");
  });

const fmt = (n) => Math.round(n).toLocaleString();
const sign = (d) => (d > 0 ? "+" : "") + fmt(d);

createInterface({ input: child.stdout }).on("line", async (line) => {
  const msg = JSON.parse(line);
  if (msg.event === "fatal") return fail(msg);
  if (msg.event === "ready") {
    const t0 = Date.now();
    const loaded = await call("load", { path: charPath });
    if (!loaded.ok) return fail(loaded);
    console.log(`Loaded ${loaded.character.name} (level ${loaded.character.level}) in ${Date.now() - t0} ms`);
    for (const s of loaded.skills) console.log(`  [${s.index}] ${s.label}${s.isMain ? " (main)" : ""}: ${fmt(s.dps)} DPS`);

    const cmp = await call("compare", { itemText: readFileSync(itemPath, "utf8"), skills });
    if (!cmp.ok) return fail(cmp);
    console.log(`\n${cmp.item.name}  (compare took ${cmp.ms} ms)`);
    for (const slot of cmp.slots) {
      console.log(`\n== ${slot.label}${slot.replacing ? ` (replacing ${slot.replacing.name})` : ""}`);
      for (const s of slot.skills) {
        const pct = s.before ? ((s.after / s.before - 1) * 100).toFixed(1) : "n/a";
        console.log(`  ${s.label}: ${fmt(s.before)} -> ${fmt(s.after)} DPS (${pct}%)`);
      }
      for (const c of slot.core) if (Math.abs(c.after - c.before) > 0.5) console.log(`  ${c.label}: ${sign(c.after - c.before)}`);
    }
    clearTimeout(watchdog);
    child.stdin.end();
  } else if (pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
  }
});

function fail(msg) {
  console.error("Error:", msg.error);
  child.kill();
  process.exit(1);
}
