// Checks the upgrade finder's calculations (upgrades.lua) with the character PoB2 last imported.
//   node pob-bridge/test-upgrades.mjs [slot]
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const character = join(process.env.APPDATA, "Path of Building Community (PoE2)", "poe_api_response.json");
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
  const t = Date.now();
  let step, longest = 0;
  do { const s = Date.now(); step = await call("upgradeStep"); longest = Math.max(longest, Date.now() - s); } while (!step.done);
  return { ...start, ...step, seconds: (Date.now() - t) / 1000, longest };
};

let failed = 0;
const check = (name, ok, extra = "") => { console.log(ok ? "PASS" : "FAIL", name, extra); if (!ok) failed++; };
const pct = (r) => `${r >= 1 ? "+" : ""}${((r - 1) * 100).toFixed(1)}%`;
try {
  await ready;
  const { skills } = await call("load", { path: character });
  const { slots, affixes, types } = await call("upgradeSlots");
  console.log("  slots:", slots.map((s) => `${s.label} = ${s.type}`).join(", "));
  check("weapons and armour are offered", slots.length > 3 && slots.every((s) => affixes[types[s.type].category]?.length > 5));
  const main = skills.find((k) => k.isMain);
  const target = slots.find((s) => s.slot === process.argv[2]) ?? slots.find((s) => s.weaponSet === 1) ?? slots[0];
  const args = { slot: target.slot, skills: [main.key] };

  const p = await plan(args);
  console.log(`  ${target.label} for ${p.skills}: ${p.evaluations} calculations in ${p.seconds.toFixed(1)} s, longest step ${p.longest} ms; limits`, p.limits);
  for (const w of p.weights.slice(0, 6)) console.log("   ", w.text, pct(1 + w.gain));
  for (const s of p.sets) console.log("   set", pct(s.score), "|", s.affixes.join(" | "));
  check("combinations found, best first", p.sets.length > 0 && p.sets.every((s, i) => !i || s.score <= p.sets[i - 1].score));
  check("steps are short enough to compare in between", p.longest < 1500, `${p.longest} ms`);

  // Must-have: every set has to contain it.
  const want = p.weights[1] ?? p.weights[0];
  const locked = await plan({ ...args, mustHave: [{ id: want.id, min: 1 }] });
  check("must-have affix is in every set", locked.sets.length > 0 && locked.sets.every((s) => s.stats.some((x) => x.id === want.id && x.required === 1)), want.text);
  check("an affix from another item type is refused", /can't appear/.test(await fails(plan({ ...args, mustHave: [{ id: "explicit.stat_1", min: 1 }] }))));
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
    for (const x of d.sets) console.log("   set", pct(x.score), "|", x.affixes.join(" | "));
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

  await call("upgradePlan", args);
  await call("load", { path: character });
  check("reloading the character drops a running plan", /reloaded/.test(await fails(call("upgradeStep"))));
} catch (err) {
  check("test run", false, `${err.stack}\n${stderr}`);
}
clearTimeout(watchdog);
child.kill();
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
