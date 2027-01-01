// Checks how the price check reads items (pricing.lua) and what it would search for. No network access.
//   node pob-bridge/test-pricing.mjs
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { constants, setPriority, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

// Whatever you're doing (playing) goes first. Programs started from here inherit this.
setPriority(constants.priority.PRIORITY_BELOW_NORMAL);

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^LUA_(C?PATH|INIT)/i.test(k)));
const child = spawn(join(root, "vendor", "runtime", "luajit.exe"), [join(root, "pob-bridge", "bridge.lua")], { cwd: join(root, "vendor", "pob2"), stdio: ["pipe", "pipe", "ignore"], env });
const watchdog = setTimeout(() => { console.error("timed out"); child.kill(); process.exit(1); }, 60_000);
const waiting = [];
let started;
const ready = new Promise((res) => (started = res));
createInterface({ input: child.stdout }).on("line", (l) => { const m = JSON.parse(l); m.event ? started() : waiting.shift()(m); });
const call = (cmd, args) => new Promise((res) => { waiting.push(res); child.stdin.write(JSON.stringify({ id: 1, cmd, ...args }) + "\n"); });

const dir = mkdtempSync(join(tmpdir(), "price-test-"));
const { buildSync } = createRequire(join(root, "app", "package.json"))("esbuild");
const load = (name, folder = join("main", "trade")) => {
  buildSync({ entryPoints: [join(root, "app", "src", folder, `${name}.ts`)], bundle: true, format: "esm", platform: "node", outfile: join(dir, `${name}.mjs`) });
  return import(pathToFileURL(join(dir, `${name}.mjs`)));
};
let failed = 0;
const check = (name, ok, extra = "") => { console.log(ok ? "PASS" : "FAIL", name, extra); if (!ok) failed++; };

/** The same item as the game copies it, and as the trade site lists it. */
const gear = {
  sword: { kind: "Two Hand Swords", name: "Doom Edge", base: "Lithe Blade", mods: ["168% increased Physical Damage", "Adds 40 to 71 Physical Damage", "25% increased Attack Speed", "+3 to Level of all Melee Skills", "+100 to Strength"] },
  boots: { kind: "Boots", name: "Foe Stride", base: "Wrapped Sandals", mods: ["35% increased Movement Speed", "+70 to maximum Energy Shield", "90% increased Energy Shield", "+150 to maximum Life", "+40% to Fire Resistance", "+18% to Chaos Resistance"] },
  ring: { kind: "Rings", name: "Storm Loop", base: "Ruby Ring", mods: ["+90 to maximum Life", "+30% to Cold Resistance", "+14% to all Elemental Resistances", "+16% to Fire and Chaos Resistances"] },
  weak: { kind: "Rings", name: "Dull Loop", base: "Ruby Ring", mods: ["+15 to maximum Life", "+7% to Cold Resistance"] },
  unique: { kind: "Rings", rarity: "Unique", name: "Blackheart", base: "Iron Ring", mods: ["Adds 5 to 9 Chaos Damage to Attacks", "4 Life Regeneration per second"] },
  andvarius: { kind: "Rings", rarity: "Unique", name: "Andvarius", base: "Gold Ring", implicits: ["12% increased Rarity of Items found"], mods: ["66% increased Rarity of Items found", "+10 to Dexterity", "-20% to all Elemental Resistances"] },
  jewel: { kind: "Jewels", name: "Viper Solace", base: "Emerald", mods: ["6% increased Accuracy Rating", "10% increased Evasion Rating"] },
  targe: { kind: "Shields", name: "Corpse Guard", base: "Baroque Targe", mods: ["25% increased Block chance", "+104 to maximum Life"] },
  mitts: { kind: "Gloves", name: "Test Mitts", base: "Vaal Mitts", mods: ["Adds 1 to 56 Lightning damage to Attacks", "Gain 36 Mana per enemy killed", "Adds 12 to 19 Physical Damage to Attacks", "7% increased Attack Speed", "+150 to Armour", "60% increased Armour", "+30% to Fire Resistance"] },
  normal: { kind: "Two Hand Swords", rarity: "Normal", base: "Lithe Blade", mods: [] },
};
const copied = (g) => [`Item Class: ${g.kind}`, `Rarity: ${g.rarity ?? "Rare"}`, g.name, g.base, "--------", "Item Level: 81", ...(g.implicits ? ["--------", ...g.implicits.map((m) => `${m} (implicit)`)] : []), ...(g.mods.length ? ["--------", ...g.mods] : [])].filter(Boolean).join("\n");
const listed = (g) => ({ id: "x", listing: {}, item: { name: g.name ?? "", typeLine: g.base, baseType: g.base, rarity: g.rarity ?? "Rare", ilvl: 81, ...(g.implicits ? { implicitMods: g.implicits.map((description) => ({ description })) } : {}), explicitMods: g.mods.map((description) => ({ description })) } });

try {
  const { ladder, buildPriceSearch, defaultWishes } = await load("price-query");
  const { ratesFrom, pricesFrom } = await load("rates");
  const { compare, estimate } = await load("estimate");
  await ready;
  const items = {};
  for (const [name, g] of Object.entries(gear)) {
    const item = await call("priceItem", { itemText: copied(g) });
    if (!item.ok) { check(`${name} can be read`, false, item.error); continue; }
    item.traits = (Array.isArray(item.traits) ? item.traits : []).map((t) => ({ ...t, ids: Array.isArray(t.ids) ? t.ids : [] }));
    items[name] = item;
    console.log("  ", name, item.ms, "ms:", item.traits.map((t) => `${t.value ?? ""} ${t.text} (${t.weight.toFixed(1)}${t.tier ? ` T${t.tier}/${t.tiers}` : ""})`).join(", "));
  }
  const trait = (name, key) => items[name].traits.find((t) => t.key === key);
  const text = (name, re) => items[name].traits.find((t) => re.test(t.text));

  check("weapon damage affixes are one total", trait("sword", "pdps")?.value > 500 && !text("sword", /increased Physical Damage|Attack Speed/) && !trait("sword", "edps"), trait("sword", "pdps")?.value);
  check("armour affixes are one total", trait("boots", "es")?.value > 150 && !text("boots", /increased Energy Shield|to maximum Energy Shield/), trait("boots", "es")?.value);
  check("resistances are one total each, from every kind of affix", trait("ring", "elemental")?.value === 30 + 42 + 16 && trait("ring", "chaos")?.value === 16, `${trait("ring", "elemental")?.value} ${trait("ring", "chaos")?.value}`);
  check("better rolls count for more", text("ring", /maximum Life/).weight > text("weak", /maximum Life/).weight + 1 && text("ring", /maximum Life/).tier < text("weak", /maximum Life/).tier);
  check("the best movement speed is tier 1", text("boots", /Movement Speed/).tier === 1);

  const { results } = await call("priceListings", { listings: Object.values(gear).map(listed) });
  const same = Object.keys(gear).filter((name, i) => {
    const theirs = Array.isArray(results[i].traits) ? results[i].traits : [];
    return theirs.length === items[name].traits.length && items[name].traits.every((t) => { const o = theirs.find((x) => x.key === t.key); return o && Math.abs((o.value ?? 0) - (t.value ?? 0)) < 0.01; });
  });
  check("a listing reads the same as the item in the game", same.length === Object.keys(gear).length, `${same}`);
  const used = items.sword.traits;
  check("and is as good as itself", compare(used, [], results[0].traits).relation === "same" && compare(used, [], results[0].traits).similarity > 0.999);

  // What gets searched for.
  const searches = (name) => { const w = defaultWishes(items[name]); return ladder(items[name], w).map((r) => buildPriceSearch(items[name], w, r, "securable").body.query); };
  const sword = searches("sword");
  check("weapon: total damage is a filter of its own", sword[0].filters.equipment_filters.filters.pdps.min > 500 && sword[0].type === "Lithe Blade" && !sword[1].type && sword[1].filters.type_filters.filters.category.option === "weapon.twosword", JSON.stringify(sword[0].filters));
  const boots = searches("boots");
  check("armour: only the same kind, or enough of its defence", boots.slice(1).every((q) => (q.filters.equipment_filters ? q.filters.equipment_filters.filters.es && !q.filters.req_filters : JSON.stringify(q.filters.req_filters.filters) === JSON.stringify({ str: { max: 1 }, dex: { max: 1 }, int: { min: 1 } }))));
  // The gloves the site refused: Armour already says what kind they are.
  const mitts = (rung, lean) => { const w = defaultWishes(items.mitts); return buildPriceSearch(items.mitts, w, ladder(items.mitts, w)[rung], "securable", lean); };
  const size = (s) => s.body.query.stats.flatMap((g) => g.filters).length + Object.values(s.body.query.filters).flatMap((f) => Object.keys(f.filters)).length;
  check("a minimum for Armour leaves out the attribute requirements", mitts(1).body.query.filters.equipment_filters?.filters.ar && !mitts(1).body.query.filters.req_filters, JSON.stringify(mitts(1).body.query.filters));
  const leaner = [0, 1, 2, 3].map((lean) => mitts(1, lean));
  check("too complex: every try is as small or smaller, and says what's left out", leaner.every((s, i) => !i || size(s) <= size(leaner[i - 1])) && !leaner[0].asked.dropped.length && leaner[3].asked.all.length === 2 && leaner[3].asked.dropped.length === defaultWishes(items.mitts).filter((x) => x.use === "nice").length - 2, leaner.map(size).join(" "));
  const demands = (q) => q.stats.reduce((n, g) => n + (g.type === "and" ? g.filters.length : g.value.min), 0) + Object.keys(q.filters.equipment_filters?.filters ?? {}).length;
  check("every step asks for as much or less than the one before", Object.keys(gear).every((name) => searches(name).every((q, i, all) => !i || demands(q) <= demands(all[i - 1]))), boots.map(demands).join(" "));
  check("no step asks for more of a group than it has", Object.keys(gear).every((name) => searches(name).every((q) => q.stats.every((g) => g.type !== "count" || (g.value.min >= 1 && g.value.min <= g.filters.length)))));
  const targe = searches("targe");
  check("a targe is a shield, not a focus", targe.every((q) => q.filters.type_filters.filters.category.option === "armour.shield") && JSON.stringify(targe[1].filters.req_filters.filters) === JSON.stringify({ str: { min: 1 }, dex: { min: 1 }, int: { max: 1 } }), JSON.stringify(targe[1].filters));
  const unique = searches("unique");
  check("unique: by name, down to any copy", unique.every((q) => q.name === "Blackheart" && q.type === "Iron Ring") && demands(unique.at(-1)) === 0);
  // What the user can type.
  const w = defaultWishes(items.ring).map((x) => (x.key === "elemental" ? { ...x, use: "must", min: 70, max: 90 } : x.use === "nice" && x.key !== "chaos" ? { ...x, use: "must", max: 95 } : x));
  const typed = ladder(items.ring, w).map((r) => buildPriceSearch(items.ring, w, r, "securable").body.query.stats[0].filters.map((f) => JSON.stringify(f.value)));
  check("typed limits are in every search as they are", typed.every((f) => f.includes('{"min":70,"max":90}') && f.includes('{"max":95}')), JSON.stringify(typed[0]));
  const soft = defaultWishes(items.ring).map((x) => (x.key === "elemental" ? { ...x, min: 50 } : x));
  check("a nice-to-have keeps its typed minimum too", ladder(items.ring, soft).every((r) => { const f = buildPriceSearch(items.ring, soft, r, "securable").body.query.stats.flatMap((g) => g.filters).find((x) => /elemental/.test(x.id)); return !f || f.value.min === 50; }));
  const amulet = await call("priceItem", { itemText: copied({ kind: "Amulets", name: "Carrion Scarab", base: "Gold Amulet", implicits: ["18% increased Rarity of Items found"], mods: ["+29 to Strength", "+89 to maximum Mana"] }) });
  const own = amulet.traits.find((t) => t.implicit);
  check("the base's own affix is listed, but not asked for", own?.value === 18 && /^implicit\./.test(own.ids[0]) && defaultWishes({ ...amulet, traits: amulet.traits }).find((x) => x.key === own.key).use === "off", JSON.stringify(own));

  // Stats the user adds. The item from the report: rarity from its base, which only Gold Amulets have there.
  const { groupStats, findStats, addedTrait, withAdded, measure } = await load("price-stats", "shared");
  const lists = (x) => ({ ...x, traits: x.traits.map((t) => ({ ...t, ids: Array.isArray(t.ids) ? t.ids : [] })), parts: x.parts.map((p) => ({ ...p, keys: Array.isArray(p.keys) ? p.keys : [] })) });
  const stats = groupStats((await call("priceStats", {})).stats);
  const gold = lists(amulet);
  const anywhere = findStats(stats, "rarity of items found", "", gold.parts)[0];
  check("rarity from any source can be picked, with what the item has", anywhere.stat.kind === "any" && anywhere.value === 18 && ["explicit", "implicit"].every((k) => anywhere.stat.ids.includes(`${k}.stat_3917489142`)), JSON.stringify(anywhere));
  const more = addedTrait(anywhere.stat, gold);
  const withMore = { ...gold, traits: [...gold.traits, more] };
  const must = [...defaultWishes(gold), { key: more.key, use: "must" }];
  const asked = ladder(withMore, must).slice(1).map((r) => buildPriceSearch(withMore, must, r, "securable").body.query);
  check("and isn't tied to a base", asked.length > 0 && asked.every((q) => !q.type && q.stats.some((g) => g.type === "count" && g.value.min === 1 && g.filters.length === more.ids.length && g.filters.every((f) => f.value.min === 16.2))), JSON.stringify(asked[0].stats.at(-1)));
  const least = buildPriceSearch(withMore, must, ladder(withMore, must)[1], "securable", 2).body.query.stats.find((g) => g.type === "count" && g.value.min === 1);
  check("too complex: any source becomes the usual one and the item's own", ["explicit", "implicit"].every((k) => least.filters.some((f) => f.id === `${k}.stat_3917489142`)) && least.filters.length === 2, JSON.stringify(least));
  const other = { kind: "Amulets", name: "Doom Charm", base: "Jade Amulet", implicits: ["+12 to Dexterity"], mods: ["18% increased Rarity of Items found", "+29 to Strength", "+89 to maximum Mana"] };
  const jade = lists((await call("priceListings", { listings: [listed(other)] })).results[0]);
  const counted = [...gold.traits.filter((t) => !t.implicit), more], rest = gold.traits.filter((t) => t.implicit);
  check("the same rarity as an affix is as good", compare(counted, rest, withAdded(jade.traits, jade.parts, counted)).relation === "same", JSON.stringify(compare(counted, rest, withAdded(jade.traits, jade.parts, counted)).diffs));
  const total = (item, name) => measure([`pseudo.pseudo_${name}`], item.parts)?.value;
  const sums = lists((await call("priceListings", { listings: [listed({ ...gear.ring, mods: ["+30% to Fire Resistance", "+10% to all Elemental Resistances", "+16% to Chaos Resistance", "+20 to Strength", "+5 to all Attributes", "+90 to maximum Life"] })] })).results[0]);
  const got = Object.fromEntries(["total_life", "total_strength", "total_attributes", "total_all_attributes", "total_fire_resistance", "total_elemental_resistance", "total_all_elemental_resistances", "total_resistance", "total_chaos_resistance", "count_resistances"].map((n) => [n, total(sums, n)]));
  check("pseudo totals add up", JSON.stringify(got) === JSON.stringify({ total_life: 90, total_strength: 25, total_attributes: 35, total_all_attributes: 5, total_fire_resistance: 40, total_elemental_resistance: 60, total_all_elemental_resistances: 10, total_resistance: 76, total_chaos_resistance: 16, count_resistances: 4 }), JSON.stringify(got));
  check("every total has a stat on the site", stats.filter((s) => s.kind === "pseudo").length > 20 && sums.parts.flatMap((p) => p.ids).filter((x) => x.startsWith("pseudo.")).every((x) => stats.some((s) => s.ids.includes(x))));

  // One of every type PoB knows, as the game copies it.
  const bases = join(root, "vendor", "pob2", "Data", "Bases");
  const types = new Map();
  for (const file of readdirSync(bases)) for (const [, id, body] of readFileSync(join(bases, file), "utf8").matchAll(/^itemBases\["([^"]+)"\] = \{\r?\n([\s\S]*?)^\}/gm)) {
    const base = /^\s*name = "([^"]+)"/m.exec(body)?.[1] ?? id;
    const type = /^\s*type = "([^"]+)"/m.exec(body)?.[1];
    if (type && !types.has(type)) types.set(type, base);
  }
  const NOT_PRICED = ["Flask", "Charm", "Transcendent Limb", "Prospero's Coin"];
  const categories = {}, wrong = [];
  for (const [type, base] of types) {
    const r = await call("priceItem", { itemText: copied({ kind: type, name: "Doom Test", base, mods: ["+20 to Strength"] }) });
    categories[type] = r.ok ? r.query : r.error;
    if (r.ok === NOT_PRICED.includes(type) || (r.ok && !/^(weapon|armour|accessory|jewel)/.test(r.query))) wrong.push(`${type}: ${categories[type]}`);
  }
  check("every type of gear can be price checked", types.size > 30 && !wrong.length, wrong.join("; ") || JSON.stringify(categories));
  const sceptre = lists(await call("priceItem", { itemText: ["Item Class: Sceptres", "Rarity: Rare", "Doom Song", "Rattling Sceptre", "--------", "Spirit: 100", "--------", "Item Level: 80", "--------", "Grants Skill: Level 18 Skeletal Warrior Minion", "--------", "Allies in your Presence deal 60% increased Damage", "+20 to Strength", "50% increased Spirit", "+90 to maximum Mana"].join("\n") }));
  const song = sceptre.ok ? ladder(sceptre, defaultWishes(sceptre)).map((r) => buildPriceSearch(sceptre, defaultWishes(sceptre), r, "securable").body.query) : [];
  check("a sceptre: its affixes and skill, in the sceptre category", song.length > 1 && song.every((q) => q.filters.type_filters.filters.category.option === "weapon.sceptre") && sceptre.traits.some((t) => t.key === "skill"), sceptre.error ?? sceptre.traits.map((t) => `${t.value} ${t.text} (${t.weight.toFixed(1)})`).join(", "));

  // A unique's affixes are always the same: only the rolls count.
  const RARITY = "stat_3917489142";
  const ring = searches("andvarius");
  const asks = (q) => Object.fromEntries(q.stats.flatMap((g) => g.filters).map((f) => [f.id, f.value?.min]));
  check("unique: searches for its rolls, not for what every copy has", JSON.stringify(asks(ring[0])) === JSON.stringify({ ["explicit." + RARITY]: 66, ["implicit." + RARITY]: 12 }), JSON.stringify(ring.map(asks)));
  check("a drawback is never searched for as a bonus", ring.every((q) => !JSON.stringify(q).includes("resistance")));
  const copy = (roll, base = 12) => ({ ...gear.andvarius, implicits: [`${base}% increased Rarity of Items found`], mods: [`${roll}% increased Rarity of Items found`, ...gear.andvarius.mods.slice(1)] });
  const rolled = (await call("priceListings", { listings: [66, 70, 60, 50, 78].map((r) => listed(copy(r))) })).results;
  const wanted = items.andvarius.traits.filter((t) => t.weight > 0);
  const [mine, best, low, worst, quality] = rolled.map((r) => compare(wanted, [], r.traits));
  check("a low roll of a unique is a weaker item", mine.relation === "same" && best.relation === "better" && quality.relation === "better" && low.relation === "worse" && worst.similarity < 0.65 && low.similarity < 0.9, [mine, best, low, worst].map((c) => `${c.relation} ${c.similarity.toFixed(2)}`).join(", "));
  const perfect = await call("priceItem", { itemText: copied(copy(70, 15)) });
  check("a perfect roll says more", perfect.traits[0].weight > items.andvarius.traits[0].weight + 1, `${items.andvarius.traits[0].weight.toFixed(1)} -> ${perfect.traits[0].weight.toFixed(1)}`);
  const normal = searches("normal");
  check("normal item: by its base", normal.length === 1 && normal[0].type === "Lithe Blade" && normal[0].filters.type_filters.filters.rarity.option === "normal", JSON.stringify(normal));
  check("jewel: in the jewel category", searches("jewel")[0].filters.type_filters.filters.category.option === "jewel");
  check("normal items of one base are alike", compare([], items.normal.traits, items.normal.traits).similarity === 1);
  const gem = await call("priceItem", { itemText: "Item Class: Skill Gems\nRarity: Gem\nLeap Slam" });
  check("a gem: says it can't, without a file path", !gem.ok && !/lua/.test(gem.error), gem.error);

  // Rates by way of another currency, and only for this league.
  const id = (x) => `Metadata/Items/Currency/${x}`;
  const market = (league, a, b, x, y) => ({ league, market_pair: [id(a), id(b)], lowest_ratio: { [id(a)]: x, [id(b)]: y } });
  const sold = (a, b, va, vb, low, high) => ({ league: "A", market_pair: [a, b].map((x) => `Metadata/Items/Currency/${x}`), ...Object.fromEntries([["volume_traded", [va, vb]], ["lowest_ratio", low], ["highest_ratio", high]].map(([k, v]) => [k, { [`Metadata/Items/Currency/${a}`]: v[0], [`Metadata/Items/Currency/${b}`]: v[1] }])) });
  const averaged = ratesFrom([sold("CurrencyModValues", "CurrencyAddModToRare", 1000, 328_000, [1, 50], [1, 344]), sold("CurrencyCorrupt", "CurrencyModValues", 1, 1, [1, 1], [1, 1]), sold("CurrencyCorrupt", "CurrencyAddModToRare", 5000, 16_400, [1, 3], [1, 4])], "A");
  check("rates are the average of everything traded, from the biggest market", Math.abs(1 / averaged.get("exalted") - 328) < 0.01 && Math.abs(averaged.get("vaal") - 0.01) < 1e-6, JSON.stringify([...averaged]));
  // Real markets of 2026-12-31. In the game, 24 of the first and 8 of the second went for 1 exalted.
  const goods = (item, currency, sold, paid, low, high, forSale, offered) => { const [a, b] = [item, `Metadata/Items/Currency/${currency}`]; return { league: "A", market_pair: [a, b], volume_traded: { [a]: sold, [b]: paid }, lowest_ratio: { [a]: low[0], [b]: low[1] }, highest_ratio: { [a]: high[0], [b]: high[1] }, highest_stock: { [a]: forSale, [b]: offered } }; };
  const [EX, C, D] = ["CurrencyAddModToRare", "CurrencyRerollRare", "CurrencyModValues"];
  const inDivine = new Map([["divine", 1], ["exalted", 0.003], ["chaos", 0.055]]);
  const priced = pricesFrom([[
    goods("Body", EX, 534, 128, [1, 1], [29, 1], 4611, 50), goods("Body", C, 102, 11, [8, 1], [12, 1], 1778, 12), goods("Body", D, 42, 1, [42, 1], [42, 1], 607, 0),
    goods("Grounding", EX, 536, 615, [1, 2], [8, 1], 1024, 207), goods("Grounding", C, 294, 36, [5, 1], [35, 1], 1861, 6), goods("Grounding", D, 84, 2, [42, 1], [42, 1], 1203, 3),
    goods("Haste", EX, 915, 8052, [1, 14], [1, 8], 526, 27834), goods("Haste", D, 280, 11, [25, 1], [28, 1], 1512, 13),
    goods("Ice", EX, 116, 23, [5, 1], [10, 1], 2447, 0), goods("Ice", C, 161, 11, [14, 1], [15, 1], 1169, 0),
  ]], "A", inDivine);
  const forOne = (item) => 0.003 / priced.get(item).worth;
  check("things nobody wants cost what the cheapest go for, not what one buyer overpaid", forOne("Body") > 18 && forOne("Body") < 30 && forOne("Grounding") > 4 && forOne("Grounding") < 9 && forOne("Ice") > 8, ["Body", "Grounding", "Ice"].map((x) => forOne(x).toFixed(1)).join(" "));
  check("things in demand cost the average", Math.abs(1 / forOne("Haste") - 8.8) < 0.1, 1 / forOne("Haste"));
  const rates = ratesFrom([market("A", "CurrencyModValues", "CurrencyAddModToRare", 1, 200), market("A", "CurrencyRerollRare", "CurrencyAddModToRare", 1, 10), market("B", "CurrencyModValues", "CurrencyAddModToRare", 1, 5), { league: "A" }], "A");
  check("exchange rates, also without a direct market", Math.abs(rates.get("exalted") - 0.005) < 1e-9 && Math.abs(rates.get("chaos") - 0.05) < 1e-9, JSON.stringify([...rates]));
  const few = [{ id: "a", similarity: 0.9, relation: "same", quality: 1 }];
  check("no price from a single listing", estimate(few, new Map([["a", 5]]), "divine") === undefined);
  const { fitting } = await load("money", "shared");
  const worths = { divine: 1, exalted: 0.01, chaos: 0.05 };
  const shown = (amount, currency, listed = [], known = worths) => { const m = fitting({ amount, currency }, known, listed); return `${Math.round(m.amount * 100) / 100} ${m.currency}`; };
  const cases = [
    [shown(0.85, "divine"), "0.85 divine"], [shown(0.84, "divine", ["chaos"]), "16.8 chaos"], [shown(0.84, "divine", ["chaos", "exalted", "exalted"]), "84 exalted"],
    [shown(90, "exalted"), "0.9 divine"], [shown(17, "chaos"), "0.85 divine"], [shown(3, "exalted", ["chaos"]), "3 exalted"], [shown(6, "chaos", ["exalted", "exalted", "chaos"]), "30 exalted"],
    [shown(2, "mirror", [], { ...worths, mirror: 900 }), "2 mirror"], [shown(0.3, "divine", ["chaos"], { divine: 1 }), "0.3 divine"], [shown(5, "exalted", [], { exalted: 1 }), "5 exalted"],
  ];
  const misfits = cases.filter(([got, want]) => got !== want);
  check("prices from 0.85 divine are in divine, others in what listings use", !misfits.length, JSON.stringify(misfits));
} finally {
  clearTimeout(watchdog);
  child.kill();
  rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
