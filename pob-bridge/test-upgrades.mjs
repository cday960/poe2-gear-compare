// Checks the upgrade finder's calculations (upgrades.lua) with the character PoB2 last imported.
//   node pob-bridge/test-upgrades.mjs [slot]
import { constants, setPriority } from "node:os";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Whatever you're doing (playing) goes first. Programs started from here inherit this.
setPriority(constants.priority.PRIORITY_BELOW_NORMAL);

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const character = process.env.TEST_CHARACTER || join(process.env.APPDATA, "Path of Building Community (PoE2)", "poe_api_response.json");
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^LUA_(C?PATH|INIT)/i.test(k)));
const child = spawn(join(root, "vendor", "runtime", "luajit.exe"), [join(root, "pob-bridge", "bridge.lua")], { cwd: join(root, "vendor", "pob2"), stdio: ["pipe", "pipe", "pipe"], env });
let stderr = "";
child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-1500)));
const watchdog = setTimeout(() => { console.error("timed out", stderr); child.kill(); process.exit(1); }, 90_000);
const waiting = [];
let started;
const ready = new Promise((res) => (started = res));
createInterface({ input: child.stdout }).on("line", (l) => { const m = JSON.parse(l); m.event ? started(m) : waiting.shift()(m); });
const call = (cmd, args) => new Promise((res, rej) => {
  waiting.push((m) => (m.ok ? res(m) : rej(new Error(m.error))));
  child.stdin.write(JSON.stringify({ id: 1, cmd, ...args }) + "\n");
});
const fails = (p) => p.then(() => null, (e) => e.message);
const plan = async (args) => {
  const start = await call("upgradePlan", args);
  return { ...start, ...(await steps()) };
};
const steps = async () => {
  const t = Date.now();
  let step, longest = 0;
  do { const s = Date.now(); step = await call("upgradeStep"); longest = Math.max(longest, Date.now() - s); } while (!step.done);
  return { ...step, seconds: (Date.now() - t) / 1000, longest };
};

let failed = 0;
const check = (name, ok, extra = "") => { console.log(ok ? "PASS" : "FAIL", name, extra); if (!ok) failed++; };
const pct = (r) => `${r >= 1 ? "+" : ""}${((r - 1) * 100).toFixed(1)}%`;
try {
  await ready;
  const { skills } = await call("load", { path: character });
  const { slots, affixes, types } = await call("upgradeSlots");
  console.log("  slots:", slots.map((s) => `${s.label} = ${s.type}`).join(", "));
  check("weapons and armour are offered", slots.length > 3 && slots.every((s) => /Shield|Targe|Buckler/.test(s.type) || affixes[types[s.type].category]?.length > 5));
  const main = skills.find((k) => k.isMain);
  const target = slots.find((s) => s.slot === process.argv[2]) ?? slots.find((s) => s.weaponSet === 1) ?? slots[0];
  const args = { slot: target.slot, skills: [main.key] };

  const p = await plan(args);
  console.log(`  ${target.label} for ${p.skills}: ${p.evaluations} calculations in ${p.seconds.toFixed(1)} s, longest step ${p.longest} ms; limits`, p.limits);
  for (const w of p.weights.slice(0, 6)) console.log("   ", w.text, pct(1 + w.gain));
  for (const s of p.sets) console.log("   set", pct(s.score), "|", s.affixes.map((a) => a.name).join(" | "));
  check("combinations found, best first", p.sets.length > 0 && p.sets.every((s, i) => !i || s.score <= p.sets[i - 1].score));
  check("steps are short enough to compare in between", p.longest < 1500, `${p.longest} ms`);

  // Must-have: every set has to contain it.
  const want = p.weights[1] ?? p.weights[0];
  const locked = await plan({ ...args, mustHave: [{ id: want.id, min: 1 }] });
  check("must-have affix is in every set", locked.sets.length > 0 && locked.sets.every((s) => s.stats.some((x) => x.id === want.id && x.required === 1)), want.text);
  check("an affix from another item type is refused", /can't appear/.test(await fails(plan({ ...args, mustHave: [{ id: "explicit.stat_1", min: 1 }] }))));
  // Totals: from any affixes together.
  const COLD = "pseudo.pseudo_total_cold_resistance", LIFE = "pseudo.pseudo_total_life";
  const round = slots.find((s) => s.type === "Ring");
  if (round) {
    const list = affixes[types.Ring.category];
    const cold = list.find((a) => a.id === COLD), plain = list.find((a) => a.text === "#% to Cold Resistance" || a.text === "+#% to Cold Resistance");
    console.log("  totals for rings:", list.filter((a) => a.total).map((a) => `${a.text} ${a.min}-${a.max}`).join(", "));
    check("totals can be must-haves, and reach further than one affix", list.filter((a) => a.total).length >= 10 && list[0].total && cold?.max > plain?.max, `${plain?.max} -> ${cold?.max}`);
    const ask = (mustHave) => plan({ slot: round.slot, skills: [main.key], goal: "both", resists: "ignore", attributes: "ignore", mustHave });
    const sum = await ask([{ id: COLD, min: 50 }, { id: LIFE, min: 80 }]);
    const names = sum.sets.map((s) => s.affixes.map((a) => a.name).join(" | "));
    check("they're in every set as asked", sum.sets.length > 0 && sum.sets.every((s) => s.stats.some((x) => x.id === COLD && x.required === 50) && s.stats.some((x) => x.id === LIFE && x.required === 80)), names[0]);
    check("and not suggested once more as an affix", !names.some((n) => /\+\d+% to Cold Resistance|\+\d+ to maximum Life/.test(n)), names.join("; "));
    const both = await ask([{ id: plain.id, min: 30 }, { id: COLD, min: 50 }]);
    check("an affix and a total of the same can go together", both.sets.every((s) => s.stats.some((x) => x.id === COLD && x.required === 50) && s.stats.some((x) => x.id === plain.id && x.required === 30)));
    const boots = slots.find((s) => s.type === "Gloves");
    if (boots) check("50% total cold on gloves works out too", (await plan({ slot: boots.slot, skills: [main.key], goal: "defence", resists: "keep", mustHave: [{ id: COLD, min: 50 }] })).sets.length > 0);
  }
  // Shown to the user as they are, so without the "file:line:" Lua puts in front.
  const messages = [await fails(plan({ ...args, mustHave: [{ id: "explicit.stat_1", min: 1 }] })), await fails(call("upgradePlan", { ...args, slot: "Nowhere" })), await fails(call("compare", { itemText: "not an item" }))];
  check("error messages have no file path", messages.every((m) => m && !/\.lua/.test(m)), messages.join(" / "));

  // The rating has to agree with Ctrl+G. Listings are written the way the trade API sends them.
  const listing = (mods, more = {}) => ({ id: "x", listing: { price: { amount: 1, currency: "divine", type: "~price" }, account: { name: "a" } },
    item: { rarity: "Rare", name: "Test Listing", typeLine: target.type === "Two Hand Sword" ? "Greatsword" : more.base, baseType: more.base, ilvl: 80, explicitMods: mods.map((description) => ({ description })), ...more } });
  const base = { "Two Hand Sword": "Greatsword", Ring: "Iron Ring" };
  for (const [slot, type, mods] of [[target, target.type, ["120% increased Physical Damage", "Adds 20 to 40 Physical Damage", "+40 to maximum Life"]], [slots.find((s) => s.type === "Ring"), "Ring", ["+50 to maximum Life", "+20 to Strength", "Adds 5 to 9 Physical Damage to Attacks"]]]) {
    if (!slot || !base[type]) continue;
    const entry = listing(mods, { base: base[type], typeLine: base[type] });
    const { results: [rated] } = await call("rateListings", { slot: slot.slot, skills: [main.key], listings: [entry] });
    const text = ["Rarity: Rare", "Test Listing", base[type], "--------", "Item Level: 80", "--------", ...mods].join("\n");
    const same = (await call("compare", { itemText: text, skills: [main.key], weaponSets: "all" })).slots.find((s) => s.slot === slot.slot);
    const diff = rated.error ?? [
      ...rated.core.filter((c, i) => same.core[i] && Math.abs(c.after - same.core[i].after) > 0.5).map((c) => c.label),
      ...rated.skills.filter((k) => Math.abs(k.after - same.skills.find((x) => x.key === k.key)?.after) > 0.5).map((k) => k.label),
    ].join();
    check(`${slot.label}: a listing is rated like Ctrl+G`, diff === "", diff || `${pct(rated.score)}`);
  }

  // Requirements: just within the limits fits, one more doesn't.
  if (target.type === "Two Hand Sword") {
    const reqs = (str) => listing(["100% increased Physical Damage"], { base: "Greatsword", typeLine: "Greatsword", requirements: [{ name: "Level", values: [["1", 0]] }], str });
    const { results } = await call("rateListings", { slot: target.slot, skills: [main.key], listings: [reqs(0)] });
    const fits = p.limits.str >= 114 && p.limits.dex >= 41;
    check("attribute shortage is reported", (results[0].missing.length === 0) === fits, JSON.stringify(results[0].missing));
  }
  const { results: bad } = await call("rateListings", { slot: target.slot, skills: [main.key], listings: [{ item: {} }, listing(["+10 to maximum Life"], { base: "Iron Ring", typeLine: "Iron Ring" })] });
  check("unreadable or unsuitable listings don't stop the rest", bad.length === 2 && bad.every((r) => r.error || target.type === "Ring"), bad.map((r) => r.error).join(" / "));
  // Defence goals.
  const resistOf = (c, el) => c.find((x) => x.key === `${el}Resist`);
  for (const s of slots.filter((x) => ["Belt", "Ring", "Gloves", "Body Armour", "Boots", "Helmet", "Amulet"].includes(x.type) && x.label !== "Ring 2")) {
    const goal = ["Ring", "Gloves", "Amulet"].includes(s.type) ? "both" : "defence";
    const d = await plan({ slot: s.slot, skills: [main.key], goal, resists: "keep" });
    console.log(`  ${s.label} (${goal}): ${d.evaluations} calculations, ${d.seconds.toFixed(1)} s, needs`, (Array.isArray(d.needs) ? d.needs : []).map((n) => `${n.min} ${n.text}`).join(", ") || "nothing");
    for (const x of d.sets) console.log("   set", pct(x.score), "|", x.affixes.map((a) => a.name).join(" | "));
    check(`${s.label}: has combinations that help`, d.sets.length > 0 && d.sets[0].score > 0.5 && d.weights.some((w) => w.gain > 0.0005));
  }
  const ring = slots.find((s) => s.type === "Ring");
  if (ring) {
    const rateRing = async (mods, more) => (await call("rateListings", { slot: ring.slot, skills: [main.key], listings: [listing(mods, { base: "Iron Ring", typeLine: "Iron Ring" })], ...more })).results[0];
    const none = await rateRing(["+10 to maximum Life"], { goal: "defence", resists: "ignore" });
    const lots = await rateRing(["+10 to maximum Life", "+60% to Fire Resistance", "+60% to Cold Resistance", "+60% to Lightning Resistance"], { goal: "defence", resists: "keep" });
    const keep = await rateRing(["+10 to maximum Life"], { goal: "defence", resists: "keep" });
    console.log("  plain ring: effective HP", Math.round(none.ehp.before), "->", Math.round(none.ehp.now), "as is,", Math.round(none.ehp.after), "evened out; net resistance", none.resists.net);
    const loses = ["Fire", "Cold", "Lightning", "Chaos"].some((el) => resistOf(keep.core, el).after < resistOf(keep.core, el).before);
    check("losing a resistance is noticed when keeping them", keep.resists.kept === !loses && Math.abs(keep.ehp.after - keep.ehp.now) < 1);
    check("a ring with 60% of everything keeps the elements", ["Fire", "Cold", "Lightning"].every((el) => resistOf(lots.core, el).after >= resistOf(lots.core, el).before));
    // Evened out, only the total matters, not which element it is.
    const fire = await rateRing(["+45% to Fire Resistance"], { goal: "defence", resists: "total" });
    const cold = await rateRing(["+45% to Cold Resistance"], { goal: "defence", resists: "total" });
    check("shuffling: fire and cold resistance count the same", Math.abs(fire.ehp.after - cold.ehp.after) < 1 && fire.resists.net === cold.resists.net, `${Math.round(fire.ehp.after)} / ${Math.round(cold.ehp.after)}, as is ${Math.round(fire.ehp.now)} / ${Math.round(cold.ehp.now)}`);
    check("shuffling: evened out is never below as is without a gain in total", none.resists.net > 0 || none.ehp.after >= none.ehp.now - 1);
    const both = await rateRing(["+100 to maximum Life", "Adds 10 to 18 Physical Damage to Attacks"], { goal: "both", resists: "ignore" });
    check("both: the average of damage and effective HP", Math.abs(both.score - (both.damage + both.defence) / 2) < 1e-9, `${pct(both.damage)} ${pct(both.defence)}`);
    // An item with exactly what's asked for has to pass.
    const need = await call("upgradePlan", { slot: ring.slot, skills: [main.key], goal: "defence", resists: "keep" });
    const names = { fire: "Fire", cold: "Cold", lightning: "Lightning", chaos: "Chaos" };
    const list = Array.isArray(need.needs) ? need.needs : [];
    const exact = list.map((n) => { const m = n.id.match(/total_(\w+)_resistance/); return m ? `+${n.min}% to ${names[m[1]]} Resistance` : `+${n.min} to ${n.text}`; });
    const enough = await rateRing([...exact, "+10 to maximum Life"], { goal: "defence", resists: "keep" });
    check("exactly what the search asks for is enough", enough.resists.kept && !(enough.missing?.length), exact.join(", ") || "nothing needed");
    if (exact.length) {
      const short = await rateRing([exact[0].replace(/\d+/, (n) => Math.max(0, n - 2)), ...exact.slice(1), "+10 to maximum Life"], { goal: "defence", resists: "keep" });
      check("a bit less isn't", !short.resists.kept || short.missing?.length > 0);
    }
  }

  // What gets searched for: an item with just those affixes and rolls has to be an upgrade, whichever
  // of the alternatives it has. Otherwise the cheapest listings found are all worse.
  let better = 0;
  for (const s of slots.filter((x) => ["Two Hand Sword", "Belt", "Gloves", "Boots", "Helmet", "Amulet"].includes(x.type) && x.weaponSet !== 2)) {
    const goal = s.weaponSet ? "damage" : "defence";
    const p = await plan({ slot: s.slot, skills: [main.key], goal, resists: "ignore", attributes: "ignore" });
    const texts = Object.fromEntries(p.weights.map((w) => [w.id, w.text]));
    const atLeast = ({ id, min }) => {
      const nums = texts[id].match(/\d+(\.\d+)?/g).map(Number);
      const share = min / (/\d+ to \d+/.test(texts[id]) ? (nums[0] + nums[1]) / 2 : nums[0]);
      return texts[id].replace(/\d+(\.\d+)?/g, (n) => Math.ceil(n * share));
    };
    for (const [what, f] of [["searched for", p.focus], ["when there's plenty", p.strict]]) {
      if (!f || f.score < 1.02) continue;
      const core = Array.isArray(f.core) ? f.core : [];
      if (!f.any.length || [...core, ...f.any].some((x) => !texts[x.id])) { console.log(`  ${s.label}: not checked, no text for an affix`); continue; }
      const listings = f.any.map((a) => ["Rarity: Rare", "Test Listing", s.item.split(", ").at(-1), "--------", "Item Level: 80", "--------", ...[...core, a].map(atLeast)].join("\n"));
      const { results } = await call("rateListings", { slot: s.slot, skills: [main.key], goal, resists: "ignore", attributes: "ignore", asText: true, listings });
      better++;
      check(`${s.label}, ${what}: every match is an upgrade`, results.every((r) => r.score > 1.005), `${core.map(atLeast).join(" + ")} + 1 of ${f.any.length}: ${results.map((r) => r.error ?? pct(r.score)).join(" ")}`);
    }
  }
  check("searches were checked", better >= 4, `${better}`);
  // Chaos resistance that the item has to keep is asked for already, so it's no improvement. Otherwise it is one.
  for (const s of slots.filter((x) => x.type === "Amulet")) {
    const chaos = async (resists) => {
      const p = await plan({ slot: s.slot, skills: [main.key], goal: "defence", resists, attributes: "ignore" });
      return { blank: p.blank, needs: (Array.isArray(p.needs) ? p.needs : []).some((n) => /chaos/.test(n.id)) };
    };
    const [keep, ignore] = [await chaos("keep"), await chaos("ignore")];
    check(`${s.label}: chaos resistance is in place only when it's kept`, keep.needs ? keep.blank > ignore.blank + 0.005 : Math.abs(keep.blank - ignore.blank) < 0.005, `needed ${keep.needs}, ${pct(keep.blank)} / ${pct(ignore.blank)}`);
  }

  // Another of the sets, or without some of its affixes. Both count from 1.
  const refine = async (set, off) => { await call("upgradeRefine", { set, off }); return steps(); };
  const ids = (f) => [...(Array.isArray(f?.core) ? f.core : []), ...(Array.isArray(f?.any) ? f.any : [])].map((x) => x.id);
  for (const s of slots.filter((x) => x === target || x.type === "Belt")) {
    const goal = s === target ? "damage" : "defence";
    const p = await plan({ slot: s.slot, skills: [main.key], goal, resists: "ignore", attributes: "ignore" });
    const same = await refine(1, []);
    check(`${s.label}: the first set with everything is what was searched for`, JSON.stringify([same.focus, same.strict]) === JSON.stringify([p.focus, p.strict]));
    let clean = true, longest = 0;
    for (const [n, set] of p.sets.entries()) for (const [i, a] of set.affixes.entries()) {
      const id = p.weights.find((w) => w.text === a.name)?.id;
      // Another affix of the set that's still on can add to the same stat.
      const words = a.name.replace(/[\d.+%]+/g, "").trim();
      if (!id || set.affixes.length < 2 || set.affixes.some((b) => b !== a && b.name.replace(/[\d.+%]+/g, "").includes(words))) continue;
      const r = await refine(n + 1, [i + 1]);
      longest = Math.max(longest, r.longest);
      if (!ids(r.focus).length || ids(r.focus).includes(id) || ids(r.strict).includes(id)) { clean = false; console.log("   still there:", a.name); }
    }
    check(`${s.label}: an affix that's off isn't searched for`, clean && longest < 1500, `longest step ${longest} ms`);
    check(`${s.label}: at least one affix is needed`, /at least one/.test(await fails(refine(1, p.sets[0].affixes.map((_, i) => i + 1)))));
    if (s.type === "Belt") {
      const mana = p.sets.flatMap((x) => x.affixes).find((a) => /Mana before Life/.test(a.name));
      if (mana) check("Belt: a Breach affix is marked, life isn't", mana.special === true && p.sets.flatMap((x) => x.affixes).filter((a) => /maximum Life/.test(a.name)).every((a) => !a.special));
    } else {
      const w = p.weights[1];
      const must = await plan({ ...args, mustHave: [{ id: w.id, min: 1 }] });
      const all = must.sets[0].affixes;
      check("must-haves are marked, and enough by themselves", all.filter((a) => a.required).length === 1 && !(await refine(1, all.map((_, i) => i + 1))).focus);
    }
  }

  // Rarity: one unique by name, normal and magic items.
  const boots = slots.find((s) => s.type === "Boots");
  if (boots) {
    const { uniques } = types.Boots;
    check("uniques of the type are offered, once each", uniques.length > 10 && new Set(uniques.map((u) => u.name + u.base)).size === uniques.length && uniques.every((u) => u.name && u.base && !/[{:]/.test(u.name + u.base)), `${uniques.length}: ${uniques.slice(0, 3).map((u) => `${u.name} (${u.base})`).join(", ")}`);
    const all = Object.values(types).flatMap((t) => (Array.isArray(t.uniques) ? t.uniques : []));
    console.log("   ", all.length, "uniques in", Object.keys(types).length, "types");
    const step = uniques.find((u) => u.name === "Atziri's Step") ?? uniques[0];
    const q = { slot: boots.slot, skills: [main.key], goal: "defence", resists: "keep", attributes: "need" };
    const p = await call("upgradePlan", { ...q, unique: step });
    check("one unique needs no planning", p.plain === true && p.unique.name === step.name && p.wanted === step.name);
    const copy = (life) => ({ item: { rarity: "Unique", name: step.name, typeLine: step.base, baseType: step.base, ilvl: 80, explicitMods: ["30% increased Movement Speed", `+${life} to maximum Life`].map((description) => ({ description })) } });
    const { results: [low, high] } = await call("rateListings", { ...q, listings: [copy(70), copy(100)] });
    check("copies of a unique are told apart", !low.error && !high.error && high.score > low.score, `${low.error ?? pct(low.score)} / ${high.error ?? pct(high.score)}`);
    check("an unknown unique is refused", /doesn't know/.test(await fails(call("upgradePlan", { ...q, unique: { name: "Nothing", base: step.base } }))));
    check("normal items are searched without affixes", (await call("upgradePlan", { ...q, rarity: "normal" })).plain === true);
    const magic = await plan({ ...q, resists: "ignore", attributes: "ignore", rarity: "magic" });
    check("magic items: two affixes at most", magic.sets.length > 0 && magic.sets.every((x) => x.affixes.length <= 2), magic.sets.map((x) => x.affixes.map((a) => a.name).join(" + ")).join(" | "));
  }

  // Kinds of armour.
  for (const s of slots.filter((x) => ["Boots", "Gloves", "Helmet", "Body Armour"].includes(x.type))) {
    const info = types[s.type];
    check(`${s.label}: every kind of armour is offered`, info.defences.length === 7 && info.defences.slice(0, 3).join() === "Armour,Energy Shield,Evasion", info.defences.join(", "));
    for (const kind of ["Armour", "Evasion/Energy Shield"]) {
      const d = await plan({ slot: s.slot, skills: [main.key], goal: "defence", resists: "ignore", attributes: "ignore", defences: kind });
      const local = d.sets.flatMap((x) => x.affixes.map((a) => a.name)).concat(d.weights.map((w) => w.text)).filter((t) => /increased .*(Armour|Evasion|Energy Shield)|to (Armour|Evasion Rating|maximum Energy Shield)/.test(t));
      const wrong = kind === "Armour" ? /Evasion|Energy Shield/ : /Armour/;
      check(`${s.label}, ${kind}: planned with a base like that`, d.defences === kind && d.wanted === `${kind} ${s.type}` && d.sets.length > 0 && !local.some((t) => wrong.test(t)), local[0] ?? "no local defences");
    }
    const base = (kind) => info.bases.find((b) => b.defences === kind).name;
    const copy = (name) => ({ item: { rarity: "Rare", name: "Test", typeLine: name, baseType: name, ilvl: 80, explicitMods: [{ description: "+50 to maximum Life" }] } });
    const { results } = await call("rateListings", { slot: s.slot, skills: [main.key], goal: "defence", resists: "ignore", defences: "Armour", listings: [copy(base("Armour")), copy(base("Armour/Evasion"))] });
    check(`${s.label}: another kind isn't rated`, !results[0].error && /another armour type/.test(results[1].error), results[0].error ?? results[1].error);
  }
  check("jewellery has no kinds of armour", !(types.Belt?.defences?.length) && !(types.Ring?.defences?.length));

  // Attributes, on every slot that has a normal base: exactly what's asked for keeps them all.
  const rateText = async (s, mods, more) => (await call("rateListings", { slot: s.slot, skills: [main.key], goal: "defence", asText: true, ...more,
    listings: [["Rarity: Rare", "Test Listing", s.item.split(", ").at(-1), "--------", "Item Level: 80", "--------", ...mods].join("\n")] })).results[0];
  let asked = 0;
  for (const s of slots.filter((x) => ["Belt", "Ring", "Gloves", "Boots", "Helmet", "Amulet"].includes(x.type))) {
    const p = await call("upgradePlan", { slot: s.slot, skills: [main.key], goal: "defence", resists: "ignore", attributes: "keep" });
    const needs = Array.isArray(p.needs) ? p.needs : [];
    const off = await call("upgradePlan", { slot: s.slot, skills: [main.key], goal: "defence", resists: "ignore", attributes: "ignore" });
    if (Array.isArray(off.needs) && off.needs.length) check(`${s.label}: ignoring attributes asks for none`, false);
    if (!needs.length) continue;
    asked++;
    const lines = needs.map((n) => `+${n.min} to ${n.text}`);
    const enough = await rateText(s, [...lines, "+10 to maximum Life"], { attributes: "keep" });
    const less = await rateText(s, [lines[0].replace(/\d+/, (n) => n - 2), ...lines.slice(1), "+10 to maximum Life"], { attributes: "keep" });
    check(`${s.label}: keeps attributes with exactly what's asked for, not with less`, enough.attributesKept === true && less.attributesKept === false, `${lines.join(", ")} ${enough.error ?? ""}`);
  }
  check("some slot gives attributes to test with", asked > 0);
  const ring1 = slots.find((s) => s.type === "Ring");
  if (ring1) {
    const drained = await rateText(ring1, ["-150 to Strength", "-150 to Dexterity"], { attributes: "need" });
    check("a shortage is reported with its weapon set", drained.missing.some((m) => m.attr === "Str" && m.short > 0 && m.set > 0), JSON.stringify(drained.missing));
    const fine = await rateText(ring1, ["+50 to Strength", "+50 to Dexterity", "+50 to Intelligence"], { attributes: "need" });
    check("no shortage with plenty", !(fine.missing?.length));
  }

  // Radiance: no rolled amulet affix helps, "+1 to Level of all Skills" does (desecrated or corrupted).
  const other = join(root, "test-character-radiance.json");
  if (existsSync(other)) {
    const loaded = await call("load", { path: other });
    const radiance = loaded.skills.find((k) => k.label === "Radiance");
    const amulet = (await call("upgradeSlots")).slots.find((s) => s.type === "Amulet");
    const ask = { slot: amulet.slot, skills: [radiance.key], goal: "damage", resists: "ignore", attributes: "ignore" };
    const rare = await plan(ask);
    console.log("  Radiance, amulet:", rare.sets.map?.((s) => `${s.affixes[0].name} ${pct(s.score)}`).join(", "));
    check("nothing rolled helps: finds the affix that does", rare.sets.length > 0 && rare.sets[0].affixes[0].rare && /Level of all Skills/.test(rare.sets[0].affixes[0].name) && rare.sets[0].score > 1);
    check("from any source", rare.focus.sources && ["explicit", "desecrated", "enchant"].every((k) => rare.focus.any.some((a) => a.id === k + ".stat_4283407333")));
    const rated = (await call("rateListings", { ...ask, asText: true, listings: [["Rarity: Rare", "Test Listing", "Crimson Amulet", "--------", "Item Level: 80", "--------", "+1 to Level of all Skills"].join("\n")] })).results[0];
    check("and an amulet with it really is an upgrade", rated.damage > 1 && Math.abs(rated.damage - rare.sets[0].score) < 0.01, `${pct(rated.damage)}, predicted ${pct(rare.sets[0].score)}`);
    await call("upgradeRefine", { set: 1, off: [] });
    check("searching with that set again works", (await steps()).focus?.sources === true);
    await call("upgradeRefine", { set: 1, off: [1] });
    check("not without its only affix", /at least one/.test(await fails(steps())));
  }

  await call("upgradePlan", args);
  await call("load", { path: character });
  check("reloading the character drops a running plan", /reloaded/.test(await fails(call("upgradeStep"))) && /reloaded/.test(await fails(call("upgradeRefine", { set: 1, off: [] }))));
} catch (err) {
  check("test run", false, `${err.stack}\n${stderr}`);
}
clearTimeout(watchdog);
child.kill();
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
