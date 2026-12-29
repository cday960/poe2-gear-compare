// Writes pob-bridge/affix-weights.lua: how often each affix tier appears, for the price check.
// The game's own files no longer say (PoB only has 1 or 0), so these are poe2db.tw's estimates.
// Run by hand after a new league:  node tools/affix-weights.mjs
// One page every 2 seconds, about 50 pages.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SITE = "https://poe2db.tw/us/";
const armour = (type, kinds = ["str", "dex", "int", "str_dex", "str_int", "dex_int"]) => Object.fromEntries(kinds.map((k) => [`${type}_${k}`, `${type === "Body_Armours" ? "Body Armour" : type === "Helmets" ? "Helmet" : type}/${k}`]));
/** Page -> PoB's name for the item type, and for armour the attributes it needs. */
const PAGES = {
  Claws: "Claw", Daggers: "Dagger", Wands: "Wand", One_Hand_Swords: "One Hand Sword", One_Hand_Axes: "One Hand Axe", One_Hand_Maces: "One Hand Mace",
  Sceptres: "Sceptre", Spears: "Spear", Flails: "Flail", Bows: "Bow", Staves: "Staff", Two_Hand_Swords: "Two Hand Sword", Two_Hand_Axes: "Two Hand Axe",
  Two_Hand_Maces: "Two Hand Mace", Quarterstaves: "Quarterstaff", Crossbows: "Crossbow", Talismans: "Talisman",
  Amulets: "Amulet", Rings: "Ring", Belts: "Belt", Quivers: "Quiver", Foci: "Focus", Bucklers: "Buckler",
  Tower_Shields: "Tower Shield", Targes: "Targe", Crest_Shields: "Crest Shield",
  ...armour("Gloves"), ...armour("Boots"), ...armour("Helmets"), ...armour("Body_Armours", ["str", "dex", "int", "str_dex", "str_int", "dex_int", "str_dex_int"]),
  Ruby: "Jewel/Ruby", Emerald: "Jewel/Emerald", Sapphire: "Jewel/Sapphire", Diamond: "Jewel/Diamond",
};

/** The object passed to `new ModsView(`. */
function modsOf(html) {
  const start = html.indexOf("new ModsView(") + 13;
  if (start < 13) throw new Error("no affix table on the page");
  let depth = 0, quoted = false, end = start;
  for (; end < html.length; end++) {
    const c = html[end];
    if (quoted) { if (c === "\\") end++; else if (c === '"') quoted = false; }
    else if (c === '"') quoted = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) break;
  }
  return JSON.parse(html.slice(start, end + 1));
}

const out = {};
for (const [page, type] of Object.entries(PAGES)) {
  const res = await fetch(SITE + page, { headers: { "User-Agent": "item-compare-overlay/1.0" } });
  if (res.status === 404) { console.log(page, "doesn't exist"); continue; }
  // Refused or broken: stop, don't keep trying.
  if (!res.ok) throw new Error(`${page}: ${res.status}`);
  const weights = {};
  for (const m of modsOf(await res.text()).normal ?? []) {
    const weight = Number(m.DropChance);
    // 1 stands for unknown there.
    if (weight > 1) weights[`${m.Name}|${m.Level}`] = Math.max(weight, weights[`${m.Name}|${m.Level}`] ?? 0);
  }
  out[type] = weights;
  console.log(page, Object.keys(weights).length);
  await new Promise((r) => setTimeout(r, 2000));
}

const quote = (s) => JSON.stringify(s);
const lines = Object.entries(out).map(([type, w]) => {
  // By weight, which is much shorter.
  const by = {};
  for (const [k, v] of Object.entries(w)) (by[v] ??= []).push(k);
  return `\t[${quote(type)}] = {\n${Object.entries(by).map(([v, keys]) => `\t\t[${v}] = { ${keys.sort().map(quote).join(", ")} },`).join("\n")}\n\t},`;
});
writeFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "pob-bridge", "affix-weights.lua"),
  `-- How often affix tiers appear, by item type: weight -> "affix name|required level".\n-- Estimates from poe2db.tw, ${new Date().toISOString().slice(0, 10)}. Written by tools/affix-weights.mjs.\nreturn {\n${lines.join("\n")}\n}\n`);
