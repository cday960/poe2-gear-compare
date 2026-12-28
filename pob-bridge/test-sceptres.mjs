// Checks the upgrade finder's item type and base choices, and that rating a listing matches really
// equipping it: granted skills come, go and change level, and a sceptre keeps the off-hand.
//   node pob-bridge/test-sceptres.mjs
import { constants, setPriority } from "node:os";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { character, item, listing, sceptre, shield } from "./sceptre-character.mjs";

// Whatever you're doing (playing) goes first. Programs started from here inherit this.
setPriority(constants.priority.PRIORITY_BELOW_NORMAL);

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^LUA_(C?PATH|INIT)/i.test(k)));
const child = spawn(join(root, "vendor", "runtime", "luajit.exe"), [join(root, "pob-bridge", "bridge.lua")], { cwd: join(root, "vendor", "pob2"), stdio: ["pipe", "pipe", "ignore"], env });
const watchdog = setTimeout(() => { console.error("timed out"); child.kill(); process.exit(1); }, 90_000);
const waiting = [];
let started;
const ready = new Promise((res) => (started = res));
createInterface({ input: child.stdout }).on("line", (l) => { const m = JSON.parse(l); m.event ? started(m) : waiting.shift()(m); });
const call = (cmd, args) => new Promise((res, rej) => {
  waiting.push((m) => (m.ok ? res(m) : rej(new Error(m.error))));
  child.stdin.write(JSON.stringify({ id: 1, cmd, ...args }) + "\n");
});
let failed = 0;
const check = (name, ok, extra = "") => { console.log(ok ? "PASS" : "FAIL", name, extra); if (!ok) failed++; };

try {
  await ready;
  const isWarrior = (s) => /^Skeletal Warrior/.test(s.label);
  const key = (await call("load", { json: character() })).skills.find(isWarrior).key;
  const { slots, types, affixes } = await call("upgradeSlots");
  const main = slots.find((s) => s.slot === "Weapon 1");
  const off = slots.find((s) => s.slot === "Weapon 2");
  check("weapon slots offer the types that fit", ["Sceptre", "Two Hand Sword", "One Hand Mace", "Wand", "Bow"].every((t) => main.types.includes(t)) && off.types.includes("Sceptre") && !off.types.includes("Bow"), off.types.join(", "));
  check("every type has affixes and bases", main.types.every((t) => affixes[types[t].category].length > 5 && types[t].bases.length > 5));
  check("other slots keep their type", slots.filter((s) => !s.weaponSet).every((s) => s.types.length === 1));
  const bases = types.Sceptre.bases;
  check("sceptres are listed with their skill", main.grants === "Skeletal Warrior Minion" && bases.some((b) => b.name === "Rattling Sceptre" && b.grants === main.grants) && types.Sceptre.grants.includes("Discipline"), types.Sceptre.grants.join(", "));

  const plan = async (args) => {
    const start = await call("upgradePlan", { slot: "Weapon 1", skills: [key], goal: "damage", attributes: "ignore", ...args });
    let step;
    do step = await call("upgradeStep"); while (!step.done);
    return { ...start, ...step };
  };
  const fails = (args) => plan(args).then(() => "", (e) => e.message);
  const any = await plan({ grants: "Skeletal Warrior Minion" });
  check("a granted skill becomes a trade filter", /^skill\./.test(any.grants.id) && !any.baseType && any.query === "weapon.sceptre" && any.sets[0].score > 1, any.wanted);
  const one = await plan({ base: "Hallowed Sceptre" });
  check("one base is searched by name", one.baseType === "Hallowed Sceptre" && !one.grants && one.sets[0].score > 1);
  check("a base that needs too much of an attribute is explained", /needs 108 Intelligence/.test(await fails({ base: "Hallowed Sceptre", attributes: "need" })), await fails({ base: "Hallowed Sceptre", attributes: "need" }));
  const shrine = await plan({ base: "Shrine Sceptre", grants: "Purity of Ice", goal: "defence" });
  check("bases with the same name are told apart by skill", !shrine.baseType && shrine.grants.text === "Purity of Ice", shrine.wanted);
  const wand = await plan({ itemType: "Wand", goal: "defence" });
  check("another item type has its own category", wand.query === "weapon.wand" && wand.wanted === "Wand");
  check("a base without the skill you compare with is explained", /do no damage with Stoic Sceptre/.test(await fails({ base: "Stoic Sceptre" })), await fails({ base: "Stoic Sceptre" }));
  check("a type that doesn't fit is refused", /^that item type can't go in this slot$/.test(await fails({ itemType: "Belt" })));

  const sc = (name, granted, mods = ["+10 to maximum Mana"], base = "Rattling Sceptre") => item("Weapon", base, name, mods, granted);
  for (const [what, next, twoHand] of [
    ["the same level", sc("Same", "Level 10 Skeletal Warrior Minion")],
    ["a lower level", sc("Low", "Level 3 Skeletal Warrior Minion")],
    ["a better sceptre", sc("Better", "Level 20 Skeletal Warrior Minion", ["Minions deal 80% increased Damage", "+50 to Intelligence"], "Hallowed Sceptre")],
    ["another skill", sc("Other", "Level 12 Malice", undefined, "Omen Sceptre")],
    ["a mace", item("Weapon", "Wooden Club", "Mace", ["+30 to maximum Mana"])],
    ["a staff", item("Weapon", "Ashen Staff", "Staff", ["+30 to maximum Mana"]), true],
  ]) {
    await call("load", { json: character() });
    const { results: [r] } = await call("rateListings", { slot: "Weapon 1", skills: [key], goal: "damage", listings: [listing(next)] });
    if (r.error) { check(what, false, r.error); continue; }
    const real = (await call("load", { json: character(next, twoHand ? null : shield) })).skills.find(isWarrior)?.dps ?? 0;
    const self = await call("rateListings", { slot: "Weapon 1", goal: "defence", listings: [listing(next)] });
    const now = Object.fromEntries((self.results[0].core ?? []).map((c) => [c.key, c.before]));
    const wrong = r.core.filter((c) => Math.abs(c.after - now[c.key]) > 0.5).map((c) => `${c.key} ${c.after}, equipped ${now[c.key]}`);
    check(`${what}: rated as if equipped`, Object.keys(now).length > 5 && Math.abs(r.skills[0].after - real) < 0.1 && !wrong.length, `${r.skills[0].before.toFixed(1)} -> ${r.skills[0].after.toFixed(1)}, equipped ${real.toFixed(1)} ${wrong.join("; ")}`);
    if (what === "another skill") check("  says which skill comes and which goes", r.gains[0] === "Malice" && /Skeletal Warrior/.test(r.loses[0]));
  }
  // The corrections are only for the finder's own calculations.
  await call("load", { json: character() });
  const paste = { itemText: ["Rarity: Rare", "New", "Rattling Sceptre", "--------", "Item Level: 80", "--------", "+10 to maximum Mana"].join("\n"), skills: [key] };
  const before = JSON.stringify((await call("compare", paste)).slots);
  await call("rateListings", { slot: "Weapon 1", skills: [key], goal: "both", listings: [listing(sceptre), listing(sc("Other", "Level 12 Malice", undefined, "Omen Sceptre"))] });
  check("Ctrl+G comparisons are unchanged by a search", JSON.stringify((await call("compare", paste)).slots) === before);
} catch (err) {
  check("test run", false, err.stack);
}
clearTimeout(watchdog);
child.kill();
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
