// Sceptre in the main hand, shield in the off-hand: does previewing a new item keep the shield?
// Every preview is checked against really equipping the item, with and without the shield, for both
// ways of previewing: Ctrl+G / the addon ("compare") and Find upgrades ("rateListings").
// The two Ctrl+G sceptre checks fail because of PoB (PathOfBuilding-PoE2 issue 3101). They're meant to
// stay red until PoB fixes it, so don't hide them.
//   node pob-bridge/test-sceptre-shield.mjs
import { constants, setPriority } from "node:os";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { character, item, listing, sceptre, shield } from "./sceptre-character.mjs";

setPriority(constants.priority.PRIORITY_BELOW_NORMAL);

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^LUA_(C?PATH|INIT)/i.test(k)));
const child = spawn(join(root, "vendor", "runtime", "luajit.exe"), [join(root, "pob-bridge", "bridge.lua")], { cwd: join(root, "vendor", "pob2"), stdio: ["pipe", "pipe", "ignore"], env });
const watchdog = setTimeout(() => { console.error("timed out"); child.kill(); process.exit(1); }, 110_000);
const waiting = [];
let started;
const ready = new Promise((res) => (started = res));
createInterface({ input: child.stdout }).on("line", (l) => { const m = JSON.parse(l); m.event ? started(m) : waiting.shift()(m); });
const call = (cmd, args) => new Promise((res, rej) => {
  waiting.push((m) => (m.ok ? res(m) : rej(new Error(m.error))));
  child.stdin.write(JSON.stringify({ id: 1, cmd, ...args }) + "\n");
});
let failed = 0, known = 0;
const check = (name, ok, extra = "", pob = false) => { console.log(ok ? "PASS" : pob ? "FAIL (known PoB bug 3101)" : "FAIL", name, extra); if (!ok) { failed++; if (pob) known++; } };

// Plain gear, so no runes or anoints get copied from the imported character's own items.
const worn = {
  "Weapon 1": sceptre,
  Helmet: item("Helm", "Rusted Greathelm", "Old Helmet", ["+20 to maximum Life"]),
  "Body Armour": item("BodyArmour", "Rusted Cuirass", "Old Body", ["+20 to maximum Life"]),
  Gloves: item("Gloves", "Stocky Mitts", "Old Gloves", ["+20 to maximum Life"]),
  Boots: item("Boots", "Rough Greaves", "Old Boots", ["+20 to maximum Life"]),
  Amulet: item("Amulet", "Crimson Amulet", "Old Amulet", ["+20 to maximum Life"]),
  "Ring 1": item("Ring", "Iron Ring", "Old Ring", ["+20 to maximum Life"]),
  Belt: item("Belt", "Rawhide Belt", "Old Belt", ["+20 to maximum Life"]),
};
const GRANTS = "Level 10 Skeletal Warrior Minion";
const next = (slot, mods) => ({ ...worn[slot], id: `new-${slot}`, name: "New Item", explicitMods: mods.map((description) => ({ description })) });
const wearing = (slot, it, offhand = shield) => {
  const data = JSON.parse(character(sceptre, offhand));
  const c = data.character ?? data;
  const gear = { ...worn, ...(slot ? { [slot]: it } : {}) };
  const ids = new Set(Object.values(gear).map((i) => i.inventoryId));
  c.equipment = [...c.equipment.filter((i) => !ids.has(i.inventoryId)), ...Object.values(gear)];
  return JSON.stringify(data);
};
const paste = (it) => ["Rarity: Rare", it.name, it.baseType, "--------", "Quality: +20%", "--------", "Item Level: 80", "--------",
  ...(it.grantedSkills ? [`Grants Skill: ${GRANTS}`, "--------"] : []), ...it.explicitMods.map((m) => m.description)].join("\n");

const KEYS = ["Life", "Int", "Armour", "TotalEHP"];
const pick = (core, when) => Object.fromEntries(KEYS.map((k) => [k, core.find((c) => c.key === k)[when]]));
const same = (a, b) => KEYS.every((k) => Math.abs(a[k] - b[k]) <= 0.5);
const show = (o) => KEYS.map((k) => `${k} ${Math.round(o[k])}`).join(", ");
const isWarrior = (s) => /^Skeletal Warrior/.test(s.label);
/** Stats and minion damage with this really worn. */
const equipped = async (json) => {
  const { skills } = await call("load", { json });
  const { slots } = await call("compare", { itemText: paste(worn.Belt) });
  return { ...pick(slots.find((s) => s.slot === "Belt").core, "before"), dps: skills.find(isWarrior)?.dps ?? 0 };
};

try {
  await ready;
  const now = await equipped(wearing());
  const bare = await equipped(wearing(null, null, null));
  check("the shield gives stats to lose", now.Life - bare.Life > 50 && now.TotalEHP > bare.TotalEHP, `\n       with it: ${show(now)}\n       without: ${show(bare)}`);

  const cases = [
    ["Weapon 1", "sceptre with more minion damage", ["Minions deal 80% increased Damage"]],
    ["Weapon 1", "sceptre with increased damage", ["80% increased Spell Damage"]],
    ...["Helmet", "Body Armour", "Gloves", "Boots", "Amulet", "Ring 1", "Belt"].map((s) => [s, s.toLowerCase(), ["+60 to maximum Life"]]),
  ];
  for (const [slot, what, mods] of cases) {
    const it = next(slot, mods);
    const real = await equipped(wearing(slot, it));
    const noShield = await equipped(wearing(slot, it, null));
    const { skills } = await call("load", { json: wearing() });
    const key = skills.find(isWarrior).key;
    const verdict = (r) => {
      const got = pick(r.core, "after"), dps = r.skills[0]?.after ?? 0;
      const lost = same(got, noShield) && !same(got, real);
      return [same(got, real) && Math.abs(dps - real.dps) < 0.1,
        `\n       preview:  ${show(got)}, minion DPS ${dps.toFixed(1)}\n       equipped: ${show(real)}, minion DPS ${real.dps.toFixed(1)}${lost ? "\n       => exactly the numbers without the shield" : ""}`];
    };
    const { slots } = await call("compare", { itemText: paste(it), skills: [key] });
    const [okC, exC] = verdict(slots.find((s) => s.slot === slot));
    // Only losing the shield is the known bug; other wrong numbers are something new.
    check(`Ctrl+G, ${what}`, okC, okC ? "" : exC, slot === "Weapon 1" && /without the shield/.test(exC));
    if (slot === "Weapon 1" && okC) console.log("  PoB seems to have fixed issue 3101: remove the known issue from the release notes.");
    const { results: [r] } = await call("rateListings", { slot, skills: [key], goal: "both", listings: [listing(it)] });
    if (r.error) { check(`Find upgrades, ${what}`, false, r.error); continue; }
    const [okF, exF] = verdict(r);
    check(`Find upgrades, ${what}`, okF, okF ? "" : exF);
  }
} catch (err) {
  check("test run", false, err.stack);
}
clearTimeout(watchdog);
child.kill();
console.log(failed ? `\n${failed} failed, ${known} of them the known PoB bug (issue 3101), ${failed - known} new` : "\nall passed");
process.exit(failed ? 1 : 0);
