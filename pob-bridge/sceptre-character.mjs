// A made-up minion setup for tests: the character PoB2 last imported, with other weapons.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const imported = readFileSync(process.env.TEST_CHARACTER || join(process.env.APPDATA, "Path of Building Community (PoE2)", "poe_api_response.json"), "utf8");

/** An item the way the game's API sends it. granted: e.g. "Level 10 Skeletal Warrior Minion". */
export const item = (id, base, name, mods, granted) => ({
  id: `test-${id}-${name}`, inventoryId: id, name, typeLine: base, baseType: base, rarity: "Rare", frameType: 2,
  ilvl: 80, identified: true, w: 2, h: 3, x: 0, y: 0,
  // PoB assumes 20% quality on anything pasted, so the "really equipped" items have it too.
  properties: [{ name: "[Quality]", values: [["+20%", 1]], displayMode: 0, type: 6 }],
  explicitMods: mods.map((description) => ({ description })),
  ...(granted ? { grantedSkills: [{ name: "Grants Skill", values: [[granted, 25]], displayMode: 0 }] } : {}),
});

/** The intelligence is for the granted skill's level. */
export const shield = item("Offhand", "Splintered Tower Shield", "Old Shield", ["+74 to maximum Life", "+20 to Intelligence"]);
export const sceptre = item("Weapon", "Rattling Sceptre", "Old Sceptre", ["+10 to maximum Mana"], "Level 10 Skeletal Warrior Minion");

export function character(weapon = sceptre, offhand = shield) {
  const data = JSON.parse(imported);
  const c = data.character ?? data;
  c.equipment = [...c.equipment.filter((i) => !/^(Weapon|Offhand)/.test(i.inventoryId)), weapon, ...(offhand ? [offhand] : [])];
  return JSON.stringify(data);
}

/** The same item as a trade site listing. */
export const listing = ({ name, baseType, explicitMods, grantedSkills, properties }) => ({
  id: name, listing: { price: { amount: 1, currency: "divine", type: "~price" }, account: { name: "a" } },
  item: { rarity: "Rare", name, typeLine: baseType, baseType, ilvl: 80, explicitMods, properties, ...(grantedSkills ? { grantedSkills } : {}) },
});
