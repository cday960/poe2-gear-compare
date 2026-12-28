// End-to-end check of "Find upgrades": the real app and PoB against a mock trade site on this PC.
// Nothing contacts GGG. Uses the character PoB2 last imported.
//   node tools/upgrade-test/run.mjs [output-dir]             weapon search (app built)
//   node tools/upgrade-test/run.mjs [output-dir] --defence   belt search; can run at the same time
//   node tools/upgrade-test/run.mjs [output-dir] --sceptre   item types and bases, with a made-up sceptre
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { character } from "../../pob-bridge/sceptre-character.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const defence = process.argv.includes("--defence");
const minions = process.argv.includes("--sceptre");
const port = defence ? 9344 : minions ? 9345 : 9343;
const out = resolve(process.argv.slice(2).find((a) => !a.startsWith("--")) ?? join(tmpdir(), `poe2-upgrade-test${defence ? "-defence" : minions ? "-sceptre" : ""}`));
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "app"), { recursive: true });
let failed = 0;
const check = (name, ok, extra = "") => { console.log(ok ? "PASS" : "FAIL", name, extra); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 45_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) { try { const v = await fn(); if (v) return v; } catch { /* not yet */ } }
  throw new Error(`timed out: ${what}`);
}

// --- mock trade site, enforcing its limits
const RULES = { search: [[5, 10, 60], [15, 60, 300]], fetch: [[12, 4, 10], [16, 12, 60]] };
const hits = { search: [], fetch: [] };
const seen = [];
let over = 0;
const totals = [];
let refuse = false;
let limitAt = Infinity;
const belt = (n, i) => ({ ...sword(n, i), item: { ...sword(n, i).item, name: `Mock Belt ${n}-${i}`, typeLine: "Rawhide Belt", baseType: "Rawhide Belt", requirements: [],
  // Every other one has all resistances, the rest only fire, but plenty of it.
  explicitMods: [`+${60 + i} to maximum Life`, ...(i % 2 ? ["+80% to Fire Resistance"] : ["Fire", "Cold", "Lightning", "Chaos"].map((el) => `+45% to ${el} Resistance`))].map((description) => ({ description })) } });
const sword = (n, i) => ({ id: `${n}-${i}`, listing: { price: { type: "~price", amount: i + 1, currency: "divine" }, account: { name: `Seller${i}#1`, online: {} }, whisper: i % 2 ? `@Seller${i} Hi, I'd like to buy` : undefined },
  item: { name: `Mock Sword ${n}-${i}`, typeLine: "Lithe Blade", baseType: "Lithe Blade", rarity: "Rare", ilvl: 81, corrupted: i === 3,
    requirements: [{ name: "Level", values: [[i === 4 ? "99" : "72", 0]] }],
    explicitMods: [`${60 + i}% increased [Physical|Physical] Damage`, `Adds ${10 + i} to ${20 + 2 * i} [Physical|Physical] Damage`, "+3 to Level of all [Melee|Melee] Skills", "+30 to maximum Life"].map((description) => ({ description })) } });
let searches = 0;
let selling = sword;
const server = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const kind = req.url.startsWith("/api/trade2/search/poe2/") && req.method === "POST" ? "search" : req.url.startsWith("/api/trade2/fetch/") ? "fetch" : null;
  seen.push({ at: Date.now(), kind, url: req.url, headers: req.headers, body: body && JSON.parse(body) });
  if (!kind) return res.writeHead(404).end();
  const now = Date.now();
  hits[kind].push(now);
  const count = (p) => hits[kind].filter((t) => t > now - p * 1000).length;
  const isOver = RULES[kind].some(([max, p]) => count(p) > max);
  if (isOver) over++;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Set-Cookie", "tracking=1");
  res.setHeader("X-Rate-Limit-Policy", `trade-${kind}-request-limit`);
  res.setHeader("X-Rate-Limit-Rules", "Ip");
  res.setHeader("X-Rate-Limit-Ip", RULES[kind].map((r) => r.join(":")).join(","));
  res.setHeader("X-Rate-Limit-Ip-State", RULES[kind].map(([, p]) => `${count(p)}:${p}:0`).join(","));
  if (kind === "fetch" && hits.fetch.length >= limitAt) return res.writeHead(429, { "Retry-After": "600" }).end("{}");
  if (isOver) return res.writeHead(429, { "Retry-After": "60" }).end("{}");
  if (kind === "search") {
    // Like the real site without a login: refuses weighted searches.
    if (seen.at(-1).body.query.stats.some((g) => g.type === "weight")) return res.writeHead(400).end(JSON.stringify({ error: { code: 2, message: "Query is too complex. Logging in will increase this limit" } }));
    if (refuse) { refuse = false; return res.writeHead(400).end(JSON.stringify({ error: { code: 2, message: "Query is too complex. Please reduce the amount of filters used." } })); }
    const n = ++searches;
    // As the real site seems to: jewellery has no attribute requirements, and limiting them finds nothing.
    const { type_filters: type, req_filters: req } = seen.at(-1).body.query.filters;
    if (type.filters.category.option.startsWith("accessory") && ["str", "dex", "int"].some((a) => req.filters[a])) return res.end(JSON.stringify({ id: `q${n}`, total: 0, result: [] }));
    if (totals[0] === 0) return res.end(JSON.stringify({ id: `q${n}`, total: totals.shift(), result: [] }));
    return res.end(JSON.stringify({ id: `q${n}`, total: totals.shift() ?? 126, result: Array.from({ length: 50 }, (_, i) => `${n}-${i}`) }));
  }
  res.end(JSON.stringify({ result: req.url.split("/fetch/")[1].split("?")[0].split(",").map((id) => selling(...id.split("-").map(Number))) }));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));

let child;
try {
  const characterFile = join(out, "character.json");
  if (minions) writeFileSync(characterFile, character());
  writeFileSync(join(out, "app", "settings.json"), JSON.stringify(minions ? { pobCachePath: characterFile } : {}));
  child = spawn(join(root, "app", "node_modules", "electron", "dist", "electron.exe"), [".", `--user-data-dir=${join(out, "app")}`, "--settings", `--remote-debugging-port=${port}`],
    { cwd: join(root, "app"), stdio: "ignore", env: { ...process.env, TRADE_MOCK_HOST: `http://127.0.0.1:${server.address().port}` } });
  const page = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => /settings\.html/.test(t.url)), "settings window");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0; const waiting = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); waiting.get(m.id)?.(m); };
  const cdp = (method, params = {}) => new Promise((r) => { waiting.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
  const app = async (js) => { const { result } = await cdp("Runtime.evaluate", { expression: js, awaitPromise: true, returnByValue: true }); if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description); return result.result.value; };
  const shot = async (name) => { const m = await app("({w:innerWidth,h:document.documentElement.scrollHeight})"); writeFileSync(join(out, name), Buffer.from((await cdp("Page.captureScreenshot", { captureBeyondViewport: true, clip: { x: 0, y: 0, width: m.w, height: Math.min(m.h, 2400), scale: 1 } })).result.data, "base64")); };

  await until(() => app(`document.querySelector("#up-slot option") && !document.getElementById("up-go").disabled`), "slots");
  await app(`document.getElementById("tab-upgrades").click()`);
  check("the tab opens and Settings hides", await app(`!document.getElementById("page-upgrades").hidden && document.getElementById("page-settings").hidden`));
  await (defence ? defenceTest() : minions ? sceptreTest() : weaponTest());

  async function weaponTest() {
    const slots = await app(`[...document.querySelectorAll("#up-slot option")].map(o => o.value + "=" + o.text)`);
    const slot = await app(`window.api.upgradeOptions().then(o => (o.slots.filter(s => s.type === "Two Hand Sword").at(-1) ?? o.slots[0]).slot)`);
    console.log("  slots:", slots.length, "| testing", slot);
    await app(`{const s=document.getElementById("up-slot"); s.value=${JSON.stringify(slot)}; s.dispatchEvent(new Event("change"));
      const a=document.getElementById("up-affix"); a.value="melee skill"; a.dispatchEvent(new Event("input"));}`);
    await shot("form.png");
    await app(`document.querySelector("#up-suggest button").click()`);
    check("a must-have affix can be picked", /Melee Skills/.test(await app(`document.getElementById("up-chosen").textContent`)));
    await app(`{const i=document.querySelector("#up-chosen input"); i.value=2; i.dispatchEvent(new Event("change")); document.getElementById("up-price").value="5"; document.getElementById("up-go").click()}`);
    const t0 = Date.now();
    await until(() => app(`document.getElementById("up-go").textContent === "Stop"`), "running");
    const status = await until(() => app(`(async()=>{const s=await window.api.upgradeState(); return s.status!=="running" && s})()`), "search finished", 110_000);
    console.log(`  finished in ${((Date.now() - t0) / 1000).toFixed(0)} s, ${hits.search.length} searches, ${hits.fetch.length} fetches`);
    await sleep(300);
    await shot("results.png");

    check("finished without an error", status.status === "done", status.message);
    check("never over the limits", over === 0);
    check("no cookies are sent back", seen.every((r) => !r.headers.cookie && !r.headers.authorization));
    check("the app doesn't pretend to be a browser", seen.every((r) => !/Mozilla|Chrome/.test(r.headers["user-agent"])), seen[0].headers["user-agent"]);
    const count = (kind) => seen.filter((r) => r.kind === kind).length;
    check("one run is 1 search and 5 fetches", count("search") === 1 && count("fetch") === 5, `${count("search")} + ${count("fetch")}`);
    const asked = () => seen.filter((r) => r.kind === "fetch").flatMap((r) => r.url.split("/fetch/")[1].split("?")[0].split(",")).map((x) => Number(x.split("-")[1]));
    check("the 10 cheapest and 10 spread over the rest come first", asked()[9] === 9 && asked()[19] === 49, asked().slice(0, 20).join(" "));
    check("all 50 the site names are checked, none twice", new Set(asked()).size === 50 && asked().length === 50);
    const gaps = seen.slice(1).map((r, i) => (r.at - seen[i].at) / 1000);
    check("after the first 20, requests are 8 seconds apart", gaps.slice(2).every((g) => g >= 7.9) && gaps.every((g) => g >= 1.9), gaps.map((g) => g.toFixed(1)).join(" "));
    const plain = seen.filter((r) => r.kind === "search").map((r) => r.body);
    const q = plain[0].query;
    check("price, level and attribute limits are in the search", q.filters.trade_filters.filters.price.max === 5 && q.filters.req_filters.filters.lvl.max > 0 && q.filters.req_filters.filters.str?.max > 0, JSON.stringify(q.filters.req_filters.filters));
    const [must, rest] = q.stats;
    check("must-haves and the best affixes are required, plus one of the others", must.type === "and" && must.filters.length >= 2 && must.filters.some((f) => f.value.min === 2) && rest.type === "count" && rest.value.min === 1 && rest.filters.length > 0, JSON.stringify(q.stats));
    const scores = status.results.map((r) => r.score);
    check("all listings are rated, best first", status.results.length === 50 && scores.every((s, i) => !i || s <= scores[i - 1]), `${status.results.length}`);
    check("one that needs a higher level is marked and hidden", status.results.filter((r) => r.level === 99).length === 1 && !(await app(`document.getElementById("up-results").textContent.includes("Needs level")`)));
    check("results are shown with prices", /divine/.test(await app(`document.getElementById("up-results").textContent`)));
    check("keyword markup is cleaned up", status.results.every((r) => r.mods.every((m) => !/[[\]|]/.test(m))), status.results[0].mods[0]);

    const before = seen.length;
    await app(`document.getElementById("up-go").click()`);
    await sleep(500);
    await until(() => app(`(async()=>(await window.api.upgradeState()).status!=="running")()`), "second search");
    check("the same search again sends no requests", seen.length === before && (await app("window.api.upgradeState()")).results.length === 50);

    const idle = () => until(() => app(`(async()=>(await window.api.upgradeState()).status!=="running")()`), "more listings");
    // Another search, stopped after the first 20 and then continued.
    await app(`document.getElementById("up-price").value="6"; document.getElementById("up-go").click()`);
    await until(() => app(`(async()=>(await window.api.upgradeState()).results.length === 20)()`), "first 20");
    await app(`document.querySelector("#up-results details").open = true; document.getElementById("up-go").click()`);
    await idle();
    let after = await app("window.api.upgradeState()");
    check("Stop keeps what it has and offers the rest", after.status === "done" && after.results.length === 20 && /other 30/.test(await app(`document.getElementById("up-more").textContent`)) && !(await app(`document.getElementById("up-more").hidden`)));

    // The site asks for a break later on.
    const fetched = count("fetch");
    limitAt = fetched + 2;
    await app(`document.getElementById("up-more").click()`);
    await sleep(300);
    await idle();
    after = await app("window.api.upgradeState()");
    check("continuing needs no new search", count("search") === 2 && count("fetch") === fetched + 2);
    check("asked for a break: says so and keeps what it has", after.status === "error" && /asked for a break/.test(after.message) && after.results.length === 30, `${after.message} ${after.results.length} kept`);
    check("an opened affix list stays open when results come in", await app(`!!document.querySelector("#up-results details[open]")`));
    const sent = seen.length;
    await app(`document.getElementById("up-more").click()`);
    await sleep(500);
    await idle();
    check("nothing is sent during the break", seen.length === sent);
  }

  async function sceptreTest() {
    const pick = (id, value) => app(`{const s=document.getElementById("${id}"); s.value=${JSON.stringify(value)}; s.dispatchEvent(new Event("change")); s.value}`);
    const text = (id) => app(`document.getElementById("${id}").selectedOptions[0]?.text`);
    const query = () => seen.filter((r) => r.kind === "search").at(-1).body.query;
    const first20 = async () => {
      await app(`document.getElementById("up-go").click()`);
      await sleep(500);
      const s = await until(() => app(`(async()=>{const s=await window.api.upgradeState(); return (s.status!=="running" || s.results.length>=20) && s})()`), "first 20");
      await app("window.api.stopUpgrades()");
      await until(() => app(`(async()=>(await window.api.upgradeState()).status!=="running")()`), "stopped");
      await sleep(300);
      return s;
    };
    // Every other one grants another skill than the character has now.
    selling = (n, i) => ({ ...sword(n, i), item: { ...sword(n, i).item, name: `Mock Sceptre ${n}-${i}`, typeLine: i % 2 ? "Ochre Sceptre" : "Omen Sceptre", baseType: i % 2 ? "Ochre Sceptre" : "Omen Sceptre", requirements: [],
      explicitMods: [{ description: `Minions deal ${50 + i}% increased Damage` }], grantedSkills: [{ name: "Grants Skill", values: [[`Level 15 ${i % 2 ? "[SummonSkeletons|Skeletal Warrior Minion]" : "Malice"}`, 25]] }] } });
    // Judge by the skeletons.
    await app(`window.api.getState().then((s) => window.api.updateSettings({ selectedSkills: s.skills.filter((k) => /^Skeletal Warrior/.test(k.label)).map((k) => k.label) }))`);

    await pick("up-slot", "Weapon 1");
    check("starts with the current type and granted skill", /^Sceptre/.test(await text("up-type")) && (await text("up-base")) === "Any that grants Skeletal Warrior Minion", `${await text("up-type")}, ${await text("up-base")}`);
    await shot("form.png");
    let s = await first20();
    check("finished without an error", s.status !== "error", s.message);
    const skills = () => query().stats.flatMap((g) => g.filters).filter((f) => f.id.startsWith("skill."));
    check("the search asks for the granted skill on any base", skills().length === 1 && !query().type && query().filters.type_filters.filters.category.option === "weapon.sceptre", JSON.stringify(skills()));
    check("sceptres that keep the skeletons are upgrades, others aren't", s.results.length >= 20 && s.results.every((r) => (/Ochre/.test(r.base) ? r.score > 1 && !r.loses.length : r.damage === 0 && r.loses.length === 1)));
    check("the granted skill is listed on the item", s.results.some((r) => r.implicits[0] === "Grants Skill: Level 15 Skeletal Warrior Minion"));
    check("they are shown", (await app(`document.querySelectorAll(".up-card").length`)) === s.results.filter((x) => /Ochre/.test(x.base)).length);
    await shot("results.png");

    await pick("up-base", JSON.stringify(["Rattling Sceptre", ""]));
    s = await first20();
    check("one base: searched by name", query().type === "Rattling Sceptre" && !skills().length && s.wanted === "Rattling Sceptre");
    await pick("up-base", JSON.stringify(["Shrine Sceptre", "Purity of Fire"]));
    await pick("up-goal", "defence");
    s = await first20();
    check("Shrine Sceptre: searched by its skill", !query().type && skills()[0]?.id === "skill.purity_of_fire", s.message);

    await pick("up-type", "Two Hand Mace");
    await pick("up-goal", "damage");
    check("another type has its own bases", !(await app(`document.getElementById("up-base").textContent`)).includes("Sceptre") && (await app(`document.getElementById("up-base").value`)) === "");
    const before = seen.length;
    s = await first20();
    check("a type the skills don't work with is explained without a search", s.status === "error" && /do no damage with Two Hand Mace/.test(s.message) && seen.length === before, s.message);
    await pick("up-goal", "defence");
    totals.push(0, 0);
    await first20();
    check("the category follows the type, also on the second try", seen.filter((r) => r.kind === "search").slice(-2).every((r) => r.body.query.filters.type_filters.filters.category.option === "weapon.twomace"));
    await pick("up-slot", "Helmet");
    check("armour has bases but no type choice", (await app(`document.getElementById("up-type").hidden`)) && (await app(`document.querySelectorAll("#up-base option").length`)) > 20);
    check("never over the limits", over === 0);
  }

  async function defenceTest() {
    const state = () => app("window.api.upgradeState()");
    const pick = (id, value) => app(`{const s=document.getElementById("${id}"); s.value=${JSON.stringify(value)}; s.dispatchEvent(new Event("change"))}`);
    const goals = () => app(`document.getElementById("up-goal").value + " " + document.getElementById("up-resists").value`);
    const bodies = () => seen.filter((r) => r.kind === "search").map((r) => r.body.query.stats);
    const all = (stats) => stats.find((g) => g.type === "and")?.filters ?? [];
    // Starts a search, waits for the first 20 listings and stops.
    const first20 = async () => {
      await app(`document.getElementById("up-go").click()`);
      await until(async () => { const s = await state(); return s.status === "error" || (s.status === "running" && s.results.length === 20); }, "first 20");
      await app(`document.getElementById("up-go").click()`);
      await until(async () => (await state()).status !== "running", "stopped");
      return state();
    };
    const { slots } = await app("window.api.upgradeOptions()");
    const seenGoals = {};
    for (const s of slots) { await pick("up-slot", s.slot); seenGoals[s.type] = await goals(); }
    check("goals to start with fit the item type", seenGoals.Belt === "defence keep" && seenGoals.Gloves === "both keep" && seenGoals.Ring === "both keep" && seenGoals["Two Hand Sword"] === "damage ignore", JSON.stringify(seenGoals));

    selling = belt;
    await pick("up-slot", slots.find((s) => s.type === "Belt").slot);
    check("skills are hidden when they don't matter", await app(`document.getElementById("up-skills-row").hidden && getComputedStyle(document.getElementById("up-skills-row")).display === "none"`));
    totals.push(5000, 126);
    let s = await first20();
    await shot("keep.png");
    check("keeping resistances: the search asks for what the belt has to bring", s.status === "done" && s.needs.length > 0 && s.needs.every((n) => all(bodies()[0]).some((f) => f.id === n.id && f.value.min === n.min)), JSON.stringify(s.needs));
    const rolls = (stats) => stats.flatMap((g) => g.filters).filter((f) => f.id.startsWith("explicit."));
    const better = rolls(bodies()[0]).map((f) => [f.value.min, rolls(bodies()[1]).find((x) => x.id === f.id)?.value.min]);
    check("5,000 for sale: one more search for better rolls, no others", bodies().length === 2 && better.length > 0 && better.every(([a, b]) => b > a), better.map((x) => x.join(" -> ")).join(", "));
    const lost = s.results.filter((r) => !r.resists.kept);
    const shown = await app(`[...document.querySelectorAll(".up-card .up-head")].map((x) => x.textContent)`);
    check("belts that would lose a resistance aren't shown", lost.length > 0 && shown.length > 0 && lost.every((r) => !shown.some((t) => t.startsWith(r.name + " "))), `${lost.length} hidden, ${shown.length} shown`);
    check("ranked by effective HP", s.results.every((r, i) => r.score === r.defence && (!i || r.score <= s.results[i - 1].score)));

    // "Find this item": the link holds the search that found it, plus the seller and base type.
    const sent = seen.length;
    await app(`[...document.querySelectorAll(".up-card button")].find((b) => b.textContent === "Find this item").click()`);
    const link = await until(() => readFileSync(join(out, "app", "debug.log"), "utf8").match(/would open (\S+)/)?.[1], "link");
    const exact = JSON.parse(gunzipSync(Buffer.from(link.split("/").at(-1), "base64url")).toString());
    const best = s.results.find((r) => shown[0].startsWith(r.name + " "));
    const { type, filters, ...same } = exact;
    const original = seen.filter((r) => r.kind === "search").at(-1).body.query;
    check("Find this item: the same search for that seller and base type", type === best.type && filters.trade_filters.filters.account.input === best.seller && JSON.stringify(same.stats) === JSON.stringify(original.stats) && filters.type_filters.filters.category.option === "accessory.belt", `${best.name}: ${type}, ${filters.trade_filters.filters.account.input}`);
    check("making the link sends no request", seen.length === sent && link.startsWith("https://www.pathofexile.com/trade2/search/poe2/"), link.slice(0, 90));
    await app(`document.getElementById("up-open").click()`);
    check("Open on trade site: only logged in tests", !!(await until(() => readFileSync(join(out, "app", "debug.log"), "utf8").match(/would open/g)?.length === 2, "second link")));

    await pick("up-resists", "total");
    s = await first20();
    await shot("total.png");
    check("any element: the search asks for a total", all(bodies()[2]).some((f) => f.id === "pseudo.pseudo_total_elemental_resistance") && !all(bodies()[2]).some((f) => /fire|cold|lightning/.test(f.id)), JSON.stringify(all(bodies()[2])));
    const swapped = s.results.find((r) => r.resists.kept && r.resists.changes.some((c) => c.change < 0 && c.label !== "Chaos"));
    check("effective HP is judged with resistances evened out", s.results.some((r) => r.ehp.after > r.ehp.now + 1) && /evened out/.test(await app(`document.getElementById("up-results").textContent`)), swapped ? JSON.stringify(swapped.ehp) : "");

    await pick("up-resists", "ignore");
    refuse = true;
    s = await first20();
    check("too complex: tries once more with fewer filters", s.status === "done" && s.results.length === 20 && bodies().length === 5 && bodies()[4].find((g) => g.type === "count").filters.length <= 4);
    await pick("up-slot", slots.find((x) => x.type === "Gloves").slot);
    await pick("up-slot", slots.find((x) => x.type === "Belt").slot);
    check("the choice is remembered per item type", (await goals()) === "defence ignore" && (await app(`document.getElementById("up-attributes").value`)) === "need");
    // Attributes: amulets that all have some, but only every other one enough of them.
    const amulet = slots.find((x) => x.type === "Amulet");
    const amuletBase = amulet.item.split(", ").at(-1);
    selling = (n, i) => ({ ...sword(n, i), item: { ...sword(n, i).item, name: `Mock Amulet ${n}-${i}`, typeLine: amuletBase, baseType: amuletBase, requirements: [],
      explicitMods: [`+${400 + i} to maximum Life`, ...["Strength", "Dexterity", "Intelligence"].map((a) => `+${i % 2 ? 60 : 1} to ${a}`)].map((description) => ({ description })) } });
    await pick("up-slot", amulet.slot);
    await pick("up-goal", "defence");
    await pick("up-resists", "ignore");
    check("attributes that are needed are kept unless told otherwise", (await app(`document.getElementById("up-attributes").value`)) === "need");
    await pick("up-attributes", "keep");
    s = await first20();
    await shot("attributes.png");
    const wanted = s.needs.filter((x) => /strength|dexterity|intelligence/.test(x.id));
    check("keeping attributes: the search asks for them", wanted.length > 0 && wanted.every((x) => all(bodies().at(-1)).some((f) => f.id === x.id && f.value.min === x.min)), JSON.stringify(wanted));
    const names = await app(`[...document.querySelectorAll(".up-card .up-head")].map((x) => x.textContent)`);
    check("items that would lower an attribute aren't shown", names.length > 0 && names.every((t) => Number(t.match(/-(\d+)/)[1]) % 2 === 1) && s.results.some((r) => !r.attributesKept), `${names.length} shown`);
    await pick("up-attributes", "ignore");
    s = await first20();
    check("ignoring attributes: the search doesn't mention them", !JSON.stringify(bodies().at(-1)).includes("pseudo_total_strength") && s.results.every((r) => r.attributesKept));

    // Nothing found: the second try keeps to plain filters.
    const helmet = slots.find((x) => x.type === "Helmet");
    const base = helmet.item.split(", ").at(-1);
    selling = (n, i) => ({ ...belt(n, i), item: { ...belt(n, i).item, typeLine: base, baseType: base } });
    await pick("up-slot", helmet.slot);
    totals.push(0);
    const before = bodies().length;
    s = await first20();
    const [none, retry] = seen.filter((r) => r.kind === "search").slice(before).map((r) => r.body.query);
    check("armour: attribute limits are in the search", !!none.filters.req_filters.filters.int);
    check("nothing found: tries once more with plain, looser filters", bodies().length === before + 2 && s.results.length === 20 && retry.stats.length === 1 && retry.stats[0].type === "and" && !retry.filters.req_filters.filters.int && retry.stats[0].filters.length < all(none.stats).length + none.stats.find((g) => g.type === "count").filters.length, JSON.stringify(retry.stats));
    check("never over the limits", over === 0);
  }
} catch (err) {
  check("test run", false, err.stack);
}
if (child) try { execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" }); } catch { /* already gone */ }
server.close();
console.log(failed ? `\n${failed} failed` : "\nall passed", "\nscreenshots in", out);
process.exit(failed ? 1 : 0);
