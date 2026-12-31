// Checks that previewing a weapon matches really equipping it: off-hand kept or dropped, and
// each weapon set calculated on its own.
//   node pob-bridge/test-weapons.mjs [bridge.lua]
// Uses the character PoB2 last imported, with its weapons replaced by made-up ones.
import { constants, setPriority } from "node:os";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Whatever you're doing (playing) goes first. Programs started from here inherit this.
setPriority(constants.priority.PRIORITY_BELOW_NORMAL);

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bridge = resolve(process.argv[2] ?? join(root, "pob-bridge", "bridge.lua"));
const imported = readFileSync(process.env.TEST_CHARACTER || join(process.env.APPDATA, "Path of Building Community (PoE2)", "poe_api_response.json"), "utf8");

const item = (id, base, name, mods) => ({
  id: `test-${id}-${name}`, inventoryId: id, name, typeLine: base, baseType: base, rarity: "Rare", frameType: 2,
  ilvl: 80, identified: true, w: 2, h: 3, x: 0, y: 0,
  // PoB assumes 20% quality on anything pasted, so the "really equipped" items have it too.
  properties: [{ name: "[Quality]", values: [["+20%", 1]], displayMode: 0, type: 6 }], explicitMods: mods.map((description) => ({ description })),
});
const text = (i) => [`Rarity: Rare`, i.name, i.baseType, "--------", "Item Level: 80", "--------", ...i.explicitMods.map((m) => m.description)].join("\n");
const SHIELD = ["+74 to maximum Life", "+19 to maximum Energy Shield", "+9% to Fire Resistance", "+16% to Lightning Resistance"];
const oldSceptre = item("Weapon", "Rattling Sceptre", "Corpse Knell", ["+10 to maximum Mana"]);
const shield = item("Offhand", "Splintered Tower Shield", "Eagle Rook", SHIELD);
const character = (weapon, offhand) => {
  const data = JSON.parse(imported);
  const c = data.character ?? data;
  c.equipment = [...c.equipment.filter((i) => !/^(Weapon|Offhand)/.test(i.inventoryId)), weapon, ...(offhand ? [offhand] : [])];
  return JSON.stringify(data);
};

const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^LUA_(C?PATH|INIT)/i.test(k)));
const child = spawn(join(root, "vendor", "runtime", "luajit.exe"), [bridge], { cwd: join(root, "vendor", "pob2"), stdio: ["pipe", "pipe", "ignore"], env });
const watchdog = setTimeout(() => { console.error("timed out"); child.kill(); process.exit(1); }, 90_000);
const waiting = [];
let started;
const ready = new Promise((res) => (started = res));
createInterface({ input: child.stdout }).on("line", (l) => {
  const m = JSON.parse(l);
  if (m.event) started(m);
  else waiting.shift()(m);
});
const call = (cmd, args) => new Promise((res, rej) => {
  waiting.push((m) => (m.ok ? res(m) : rej(new Error(m.error))));
  child.stdin.write(JSON.stringify({ id: 1, cmd, ...args }) + "\n");
});

let failed = 0;
const check = (name, ok, extra = "") => { console.log(ok ? "PASS" : "FAIL", name, extra); if (!ok) failed++; };
try {
  const { event, error } = await ready;
  if (event !== "ready") throw new Error(error);
  const swap = async (label, next, offhand, keeps) => {
    // What it's really like: the new weapon equipped, with or without the off-hand.
    await call("load", { json: character(next, keeps ? offhand : undefined) });
    const real = (await call("compare", { itemText: text(next) })).slots.find((s) => s.slot === "Weapon 1");
    await call("load", { json: character(oldSceptre, offhand) });
    const { slots } = await call("compare", { itemText: text(next) });
    const preview = slots.find((s) => s.slot === "Weapon 1");
    const off = preview.core.flatMap((c, i) => (Math.abs(c.after - real.core[i].before) > 0.5 ? [`${c.label}: preview ${c.after}, equipped ${real.core[i].before}`] : []));
    check(label, off.length === 0, off.join("; "));
    const life = preview.core.find((c) => c.key === "Life");
    check(`  off-hand life ${keeps ? "kept" : "lost"}`, keeps ? life.after === life.before : life.after < life.before, `${life.before} -> ${life.after}`);
  };
  // Not covered: a sceptre in the main hand. PoB itself drops the off-hand from that preview
  // (PathOfBuilding-PoE2 issue 3101).
  await swap("wand keeps a shield", item("Weapon", "Withered Wand", "Test Wand", ["+30 to maximum Mana"]), shield, true);
  await swap("mace keeps a shield", item("Weapon", "Wooden Club", "Test Mace", ["+30 to maximum Mana"]), shield, true);
  await swap("staff drops a shield", item("Weapon", "Ashen Staff", "Test Staff", ["+30 to maximum Mana"]), shield, false);
  await swap("bow drops a shield", item("Weapon", "Crude Bow", "Test Bow", ["+30 to maximum Mana"]), shield, false);

  // PoB's own choice is the skill with the most gems, not one granted by the tree.
  const { skills } = await call("load", { json: imported });
  const main = skills.find((k) => k.isMain);
  check("the main skill does damage", main?.dps > 0, main ? `${main.label} ${Math.round(main.dps)}` : "none");

  // --- two two-handers (Giant's Blood)
  const GIANTS_BLOOD = 32349;
  const { passives } = JSON.parse(imported).character ?? JSON.parse(imported);
  if (passives.hashes.includes(GIANTS_BLOOD)) {
    const big = (id, name, mods) => item(id, "Greatsword", name, mods);
    const main = big("Weapon", "Old Main", ["+11 to maximum Life"]);
    const off = big("Offhand", "Old Off", ["+22 to maximum Life"]);
    const next = ["80% increased Physical Damage", "+40 to maximum Life"];
    await call("load", { json: character(main, off) });
    const { slots } = await call("compare", { itemText: text(big("Weapon", "New", next)), weaponSets: "all", autoSkills: true });
    for (const [slot, old, json] of [
      ["Weapon 1", /Old Main/, character(big("Weapon", "New", next), off)],
      ["Weapon 2", /Old Off/, character(main, big("Offhand", "New", next))],
    ]) {
      const preview = slots.find((s) => s.slot === slot);
      check(`${slot} holds its two-hander`, old.test(preview?.replacing?.name), preview?.replacing?.name ?? "empty");
      await call("load", { json });
      const real = (await call("compare", { itemText: text(main), weaponSets: "all", autoSkills: true })).slots.find((s) => s.slot === slot);
      const diff = preview.core.flatMap((c, i) => (Math.abs(c.after - real.core[i].before) > 0.5 ? [`${c.label}: preview ${c.after}, equipped ${real.core[i].before}`] : []));
      for (const k of preview.skills) {
        const now = real.skills.find((x) => x.label === k.label)?.before ?? 0;
        if (Math.abs(now - k.after) > 0.5) diff.push(`${k.label}: preview ${k.after}, equipped ${now}`);
      }
      check(`  ${slot} preview matches really equipping it`, diff.length === 0 && preview.skills.length > 0, diff.join("; "));
    }
  } else console.log("(this character doesn't have Giant's Blood: skipping two two-handers)");

  // --- weapon sets: 1 = sword, 2 = sceptre + shield, 3 = talisman (Master at Arms only)
  const inSet = (i, set) => ({ ...i, id: i.id + set, inventoryId: i.inventoryId + (set > 1 ? set : "") });
  // Runes on the active set's weapon must not end up on an item compared with another set.
  const sword = { ...item("Weapon", "Shortsword", "Test Sword", ["+11 to maximum Life"]),
    sockets: [{ group: 0, type: "rune", item: "rune" }],
    socketedItems: [{ typeLine: "Lesser Iron Rune", baseType: "Lesser Iron Rune", socket: 0 }],
    runeMods: ["14% increased [Physical] Damage"] };
  const talisman = item("Weapon", "Changeling Talisman", "Old Fang", ["+22 to maximum Life"]);
  const newTalisman = item("Weapon", "Changeling Talisman", "New Fang", ["60% increased Physical Damage", "+40 to maximum Life"]);
  const sets = (first, third) => {
    const data = JSON.parse(imported);
    const c = data.character ?? data;
    c.equipment = [...c.equipment.filter((i) => !/^(Weapon|Offhand)/.test(i.inventoryId)), first, inSet(oldSceptre, 2), inSet(shield, 2), ...(third ? [inSet(third, 3)] : [])];
    return JSON.stringify(data);
  };
  const compare = (i, weaponSets, more = {}) => call("compare", { itemText: text(i), weaponSets, autoSkills: true, ...more });
  const labels = (c) => c.slots.map((s) => s.label).join(", ");
  const same = (a, b) => JSON.stringify(a.slots) === JSON.stringify(b.slots);

  const before = await call("load", { json: sets(sword, talisman) });
  const all = await compare(newTalisman, "all");
  const three = all.slots.some((s) => s.weaponSet === 3);
  if (!three) console.log("(this character has no third weapon set: skipping those checks)");
  check("all sets are shown and labelled", labels(all).startsWith("Weapon 1 (Set 1), Weapon 1 (Set 2)"), labels(all));
  const swordMatch = await compare(sword, "match");
  check("a sword is compared with the sword set only", swordMatch.slots.every((s) => s.weaponSet === 1) && swordMatch.slots.length > 0, labels(swordMatch));
  check("a shield is compared with the shield set only", labels(await compare(shield, "match")) === "Weapon 2 (Set 2)");
  const none = await compare(item("Weapon", "Withered Wand", "Test Wand", ["+30 to maximum Mana"]), "match");
  check("no set with that type: all are shown", new Set(none.slots.map((s) => s.weaponSet)).size === (three ? 3 : 2), labels(none));
  check("a ring is not multiplied by weapon sets", labels(await compare({ ...item("Ring", "Iron Ring", "Test Ring", ["+30 to maximum Life"]) }, "all")) === "Ring 1, Ring 2");
  if (three) {
    const match = await compare(newTalisman, "match");
    check("a talisman is compared with the talisman set only", labels(match) === "Weapon 1 (Set 3)", labels(match));
    check("  replacing that set's talisman", /Old Fang/.test(match.slots[0].replacing?.name));
    check("  same numbers as in the all-sets view", JSON.stringify(match.slots[0]) === JSON.stringify(all.slots.find((s) => s.weaponSet === 3)));
    console.log("  skills:", match.slots[0].skills.map((k) => `${k.label} ${Math.round(k.before)} -> ${Math.round(k.after)}`).join(", ") || "none");
    const ticked = await compare(newTalisman, "match", { autoSkills: false, skills: before.skills.filter((k) => /sword/i.test(k.label)).map((k) => k.key) });
    check("  ticked skills that don't work there fall back to that set's own", JSON.stringify(ticked.slots[0].skills) === JSON.stringify(match.slots[0].skills));
  }
  check("asking again gives the same answer", same(all, await compare(newTalisman, "all")));
  const after = await call("skills");
  check("comparing leaves the skill list alone", JSON.stringify(after.skills) === JSON.stringify(before.skills));
  // Really equip it in set 1, then in set 3.
  for (const [set, json] of [[1, sets(newTalisman, talisman)], ...(three ? [[3, sets(sword, newTalisman)]] : [])]) {
    await call("load", { json });
    const real = (await compare(newTalisman, "all")).slots.find((s) => s.weaponSet === set);
    const preview = all.slots.find((s) => s.weaponSet === set);
    const off = preview.core.flatMap((c, i) => (Math.abs(c.after - real.core[i].before) > 0.5 ? [`${c.label}: preview ${c.after}, equipped ${real.core[i].before}`] : []));
    for (const k of preview.skills.filter((k) => k.after > 0)) {
      const now = real.skills.find((x) => x.label === k.label)?.before ?? 0;
      if (Math.abs(now - k.after) > 0.5) off.push(`${k.label}: preview ${k.after}, equipped ${now}`);
    }
    check(`set ${set} preview matches really equipping it`, off.length === 0, off.join("; "));
  }
} catch (err) {
  check("test run", false, err.stack);
}
clearTimeout(watchdog);
child.kill();
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
