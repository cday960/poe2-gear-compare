// End-to-end check of "Find upgrades": the real app and PoB against a mock trade site on this PC.
// Nothing contacts GGG. Uses the character PoB2 last imported.
//   node tools/upgrade-test/run.mjs [output-dir]             weapon search (app built)
//   node tools/upgrade-test/run.mjs [output-dir] --defence   belt search; can run at the same time
//   node tools/upgrade-test/run.mjs [output-dir] --sceptre   item types and bases, with a made-up sceptre
//   node tools/upgrade-test/run.mjs [output-dir] --price     the price check, with a market that has known prices
//   node tools/upgrade-test/run.mjs [output-dir] --many      narrowing down and higher prices, with lots for sale
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { createServer } from "node:http";
import { constants, setPriority, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { character } from "../../pob-bridge/sceptre-character.mjs";

// Whatever you're doing (playing) goes first. Programs started from here inherit this.
setPriority(constants.priority.PRIORITY_BELOW_NORMAL);

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const defence = process.argv.includes("--defence");
const minions = process.argv.includes("--sceptre");
const many = process.argv.includes("--many");
const pricing = process.argv.includes("--price");
const port = Number(process.env.TEST_PORT) || (defence ? 9344 : minions ? 9345 : many ? 9346 : pricing ? 9347 : 9343);
const out = resolve(process.argv.slice(2).find((a) => !a.startsWith("--")) ?? join(tmpdir(), `poe2-upgrade-test${defence ? "-defence" : minions ? "-sceptre" : many ? "-many" : pricing ? "-price" : ""}`));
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
/** The exchange rates: how often they were asked for, and for which league there are any. */
const asked = { rates: 0, league: "", icons: [] };
const hits = { search: [], fetch: [] };
const seen = [];
let over = 0;
const totals = [];
let refuse = false;
/** More affixes than this in one search are too complex for the site. */
let most = Infinity, refused = 0;
let limitAt = Infinity;
/** How long a reply takes (ms). About what the real one needs. */
let latency = () => 200;
let onTheirWay = 0, together = 0;
const belt = (n, i) => ({ ...sword(n, i), item: { ...sword(n, i).item, name: `Mock Belt ${n}-${i}`, typeLine: "Rawhide Belt", baseType: "Rawhide Belt", requirements: [],
  // Every other one has all resistances, the rest only fire, but plenty of it.
  explicitMods: [`+${900 + i} to maximum Life`, "+60 to Strength", "+60 to Dexterity", "+60 to Intelligence", ...(i % 2 ? ["+80% to Fire Resistance"] : ["Fire", "Cold", "Lightning", "Chaos"].map((el) => `+45% to ${el} Resistance`))].map((description) => ({ description })) } });
const sword = (n, i) => ({ id: `${n}-${i}`, listing: { price: { type: "~price", amount: i + 1, currency: "divine" }, account: { name: `Seller${i}#1`, online: {} }, whisper: i % 2 ? `@Seller${i} Hi, I'd like to buy` : undefined },
  item: { name: `Mock Sword ${n}-${i}`, typeLine: "Lithe Blade", baseType: "Lithe Blade", rarity: "Rare", ilvl: 81, corrupted: i === 3,
    requirements: [{ name: "Level", values: [[i === 4 ? "99" : "72", 0]] }],
    // Good enough for any character, and enough attributes to wear it.
    explicitMods: [`${260 + i}% increased [Physical|Physical] Damage`, `Adds ${70 + i} to ${120 + 2 * i} [Physical|Physical] Damage`, "+60 to Strength", "+60 to Dexterity", "+60 to Intelligence", "+3 to Level of all [Melee|Melee] Skills", "+30 to maximum Life"].map((description) => ({ description })) } });
let searches = 0;
let selling = sword;
/** Everything for sale, cheapest first, when a test needs more than one page. */
let market;
/** Answers searches by looking at the affixes asked for: query -> ids, cheapest first. */
let shop;
/** A listing that's sold between the search and the request for it. */
let gone;
const server = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const kind = req.url.startsWith("/api/trade2/search/poe2/") && req.method === "POST" ? "search" : req.url.startsWith("/api/trade2/fetch/") ? "fetch" : null;
  if (req.url.startsWith("/api/currency-exchange/poe2/")) {
    asked.rates++;
    // The top bar asks as soon as there's a character, before this test knows its league.
    while (pricing && !asked.league) await sleep(50);
    if (!asked.league) return res.writeHead(500).end();
    const [div, ex, chaos] = ["CurrencyModValues", "CurrencyAddModToRare", "CurrencyRerollRare"].map((x) => `Metadata/Items/Currency/${x}`);
    const pair = (a, b, x, y) => ({ league: asked.league, market_pair: [a, b], lowest_ratio: { [a]: x, [b]: y }, highest_ratio: { [a]: x, [b]: y }, highest_stock: { [a]: 9, [b]: 9 } });
    return res.end(JSON.stringify({ markets: [pair(div, ex, 1, 100), pair(chaos, ex, 1, 5), { ...pair(div, ex, 1, 3), league: "Another" }] }));
  }
  if (req.url.startsWith("/image/")) {
    const name = req.url.split("/").at(-1);
    asked.icons.push(name);
    // TEST_ICONS: a folder with the real ones, for nicer screenshots.
    const picture = process.env.TEST_ICONS ? readFileSync(join(process.env.TEST_ICONS, name)) : Buffer.from("UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAwA0JaQAA3AA/vuUAAA=", "base64");
    return res.writeHead(200, { "Content-Type": "image/webp" }).end(picture);
  }
  const query = kind === "search" ? JSON.parse(body).query : undefined;
  // Looking on from a higher price. Without a market there's nothing there, and the tests that count searches don't mean these.
  const part = !!query?.filters.trade_filters?.filters.price?.min && !market;
  seen.push({ at: Date.now(), kind: part ? "part" : kind, url: req.url, headers: req.headers, body: body && JSON.parse(body) });
  if (!kind) return res.writeHead(404).end();
  const now = Date.now();
  const nth = hits[kind].push(now);
  const count = (p) => hits[kind].filter((t) => t > now - p * 1000).length;
  const isOver = RULES[kind].some(([max, p]) => count(p) > max);
  if (isOver) over++;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Set-Cookie", "tracking=1");
  res.setHeader("X-Rate-Limit-Policy", `trade-${kind}-request-limit`);
  res.setHeader("X-Rate-Limit-Rules", "Ip");
  res.setHeader("X-Rate-Limit-Ip", RULES[kind].map((r) => r.join(":")).join(","));
  res.setHeader("X-Rate-Limit-Ip-State", RULES[kind].map(([, p]) => `${count(p)}:${p}:0`).join(","));
  together = Math.max(together, ++onTheirWay);
  await sleep(part ? 2000 : latency(kind, nth));
  onTheirWay--;
  // Stopped meanwhile: it mustn't use up an answer meant for the next search.
  if (res.destroyed) return;
  if (kind === "fetch" && nth >= limitAt) return res.writeHead(429, { "Retry-After": "600" }).end("{}");
  if (isOver) return res.writeHead(429, { "Retry-After": "60" }).end("{}");
  if (part) return res.end(JSON.stringify({ id: "part", total: 0, result: [] }));
  if (kind === "search") {
    // Like the real site without a login: refuses weighted searches.
    if (query.stats.some((g) => g.type === "weight")) return res.writeHead(400).end(JSON.stringify({ error: { code: 2, message: "Query is too complex. Logging in will increase this limit" } }));
    if (query.stats.flatMap((g) => g.filters).length > most) refuse = !!++refused;
    if (refuse) { refuse = false; return res.writeHead(400).end(JSON.stringify({ error: { code: 2, message: "Query is too complex. Please reduce the amount of filters used." } })); }
    const n = ++searches;
    // As the real site seems to: jewellery has no attribute requirements, and limiting them finds nothing.
    const { type_filters: type, req_filters: req } = query.filters;
    if (type.filters.category.option.startsWith("accessory") && ["str", "dex", "int"].some((a) => req?.filters[a])) return res.end(JSON.stringify({ id: `q${n}`, total: 0, result: [] }));
    if (shop) {
      const ids = shop(query);
      return res.end(JSON.stringify({ id: `q${n}`, total: ids.length, result: ids.slice(0, 50) }));
    }
    if (market) {
      // Sorted by price, names 50, understands prices: enough for going on after the first 50.
      const p = query.filters.trade_filters?.filters.price ?? {};
      const match = market.filter((m) => (!p.min || m.price >= p.min) && (!p.max || m.price <= p.max));
      return res.end(JSON.stringify({ id: `q${n}`, total: match.length, result: match.slice(0, 50).map((m) => m.id) }));
    }
    if (totals[0] === 0) return res.end(JSON.stringify({ id: `q${n}`, total: totals.shift(), result: [] }));
    return res.end(JSON.stringify({ id: `q${n}`, total: totals[0] ?? 126, result: Array.from({ length: Math.min(50, totals.shift() ?? 126) }, (_, i) => `${n}-${i}`) }));
  }
  res.end(JSON.stringify({ result: req.url.split("/fetch/")[1].split("?")[0].split(",").filter((id) => id !== gone).map((id) => {
    const entry = selling(...id.split("-").map(Number));
    const known = market?.find((m) => m.id === id);
    if (known) entry.listing.price.amount = known.price;
    return entry;
  }) }));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));

let child;
try {
  const characterFile = join(out, "character.json");
  if (minions) writeFileSync(characterFile, character());
  writeFileSync(join(out, "app", "settings.json"), JSON.stringify(minions ? { pobCachePath: characterFile, selectedSkills: ["Some Old Skill"] } : process.env.TEST_CHARACTER ? { pobCachePath: resolve(process.env.TEST_CHARACTER) } : {}));
  child = spawn(join(root, "app", "node_modules", "electron", "dist", "electron.exe"), [".", `--user-data-dir=${join(out, "app")}`, "--background", "--settings", `--remote-debugging-port=${port}`],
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
  await (defence ? defenceTest() : minions ? sceptreTest() : many ? manyTest() : pricing ? priceTest() : weaponTest());

  async function weaponTest() {
    const slots = await app(`[...document.querySelectorAll("#up-slot option")].map(o => o.value + "=" + o.text)`);
    const slot = await app(`window.api.upgradeOptions().then(o => (o.slots.filter(s => s.type === "Two Hand Sword").at(-1) ?? o.slots[0]).slot)`);
    console.log("  slots:", slots.length, "| testing", slot);
    await app(`{const s=document.getElementById("up-slot"); s.value=${JSON.stringify(slot)}; s.dispatchEvent(new Event("change"));
      const a=document.getElementById("up-affix"); a.value="melee skill"; a.dispatchEvent(new Event("input"));}`);
    await shot("form.png");
    const shownCheck = () => app(`document.getElementById("up-check").checkVisibility()`);
    const middle = await app(`(({x, y, width, height}) => ({x: x + width / 2, y: y + height / 2, width, height}))(document.getElementById("up-menu-open").getBoundingClientRect())`);
    const click = async (x, y) => { for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }); await sleep(200); };
    const shut = !(await shownCheck());
    await click(middle.x, middle.y);
    const inside = await app(`(({left, right, top}) => left >= 0 && right <= innerWidth && top > ${middle.y})(document.getElementById("up-menu").getBoundingClientRect())`);
    check("the square cog opens a menu with how many to check", shut && middle.width === middle.height && (await shownCheck()) && inside);
    await shot("menu.png");
    await app(`{const c=document.getElementById("up-check"); c.value="100"; c.dispatchEvent(new Event("change", { bubbles: true }))}`);
    check("the choice is remembered", (await app(`JSON.parse(localStorage.getItem("upgrades")).check`)) === "100" && (await shownCheck()));
    await app(`{const c=document.getElementById("up-check"); c.value="50"; c.dispatchEvent(new Event("change"))}`);
    for (const type of ["rawKeyDown", "keyUp"]) await cdp("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await sleep(200);
    const escaped = !(await shownCheck());
    await click(middle.x, middle.y);
    await click(5, middle.y + 300);
    check("Esc or a click elsewhere closes it", escaped && !(await shownCheck()));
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
    check("the 10 cheapest and 10 spread over the rest come first", Math.max(...asked().slice(0, 20)) === 49 && Array.from({ length: 10 }, (_, i) => i).every((i) => asked().slice(0, 20).includes(i)), asked().slice(0, 20).join(" "));
    check("all 50 the site names are checked, none twice", new Set(asked()).size === 50 && asked().length === 50);
    const spent = (seen.at(-1).at - seen[0].at) / 1000;
    check("listings are loaded together, at most 3 requests at once, without waits", together >= 2 && together <= 3 && spent < 6, `${together} at once, all within ${spent.toFixed(1)} s`);
    const plain = seen.filter((r) => r.kind === "search").map((r) => r.body);
    const q = plain[0].query;
    check("price, level and attribute limits are in the search", q.filters.trade_filters.filters.price.max === 5 && q.filters.req_filters.filters.lvl.max > 0 && q.filters.req_filters.filters.str?.max > 0, JSON.stringify(q.filters.req_filters.filters));
    const [must, rest] = q.stats;
    check("must-haves and the best affixes are required, plus one of the others", must.type === "and" && must.filters.length >= 2 && must.filters.some((f) => f.value.min === 2) && rest.type === "count" && rest.value.min === 1 && rest.filters.length > 0, JSON.stringify(q.stats));
    const scores = status.results.map((r) => r.score);
    check("all listings are rated, best first", status.results.length === 50 && scores.every((s, i) => !i || s <= scores[i - 1]), `${status.results.length}`);
    check("one that needs a higher level is marked and hidden", status.results.filter((r) => r.level === 99).length === 1 && !(await app(`document.getElementById("up-results").textContent.includes("Needs level")`)));
    check("results are shown with prices", await app(`[...document.querySelectorAll("#up-results .money")].every((m) => /^\\d+d$/.test(m.textContent) && getComputedStyle(m.querySelector("i")).fontStyle === "italic")`));
    check("keyword markup is cleaned up", status.results.every((r) => r.mods.every((m) => !/[[\]|]/.test(m))), status.results[0].mods[0]);

    const before = seen.length;
    await app(`document.getElementById("up-go").click()`);
    await sleep(500);
    await until(() => app(`(async()=>(await window.api.upgradeState()).status!=="running")()`), "second search");
    check("the same search again sends no requests", seen.length === before && (await app("window.api.upgradeState()")).results.length === 50);

    const searched = count("search");

    const idle = () => until(() => app(`(async()=>(await window.api.upgradeState()).status!=="running")()`), "more listings");
    // Another search, stopped after the first 20 and then continued.
    const loadedSoFar = hits.fetch.length;
    latency = (kind, nth) => (kind === "fetch" && nth > loadedSoFar + 2 ? 3000 : 200);
    await app(`document.getElementById("up-price").value="6"; document.getElementById("up-go").click()`);
    await until(() => app(`(async()=>(await window.api.upgradeState()).results.length === 20)()`), "first 20");
    await sleep(200);
    check("no ranking while listings are still coming in, only progress", await app(`!document.querySelector(".up-card") && !document.getElementById("up-progress").hidden && document.getElementById("up-progress").value === 20 && document.getElementById("up-progress").max === 50`), await app(`document.getElementById("up-found-title").textContent`));
    await shot("progress.png");
    await app(`document.getElementById("up-go").click()`);
    await idle();
    await sleep(200);
    check("Stop shows the ranking of what's checked", await app(`!!document.querySelector(".up-card") && document.getElementById("up-progress").hidden`));
    await app(`document.querySelector("#up-results details").open = true`);
    let after = await app("window.api.upgradeState()");
    check("Stop keeps what it has and offers the rest", after.status === "done" && after.results.length === 20 && /other 30/.test(await app(`document.getElementById("up-more").textContent`)) && !(await app(`document.getElementById("up-more").hidden`)));

    // The site asks for a break later on.
    const fetched = count("fetch");
    latency = () => 1000;
    limitAt = hits.fetch.length + 2;
    await app(`document.getElementById("up-more").click()`);
    await sleep(300);
    check("the last ranking stays up while more are checked", await app(`!!document.querySelector(".up-card") && document.getElementById("up-go").textContent === "Stop"`));
    await idle();
    after = await app("window.api.upgradeState()");
    check("continuing needs no new search", count("search") === searched + 1 && count("fetch") >= fetched + 2 && count("fetch") <= fetched + 3);
    check("asked for a break: says so and keeps what it has", after.status === "error" && /asked for a break/.test(after.message) && after.results.length === 30, `${after.message} ${after.results.length} kept`);
    check("an opened affix list stays open when results come in", await app(`!!document.querySelector("#up-results details[open]")`));
    const sent = seen.length;
    await app(`document.getElementById("up-more").click()`);
    await sleep(500);
    await idle();
    check("nothing is sent during the break", seen.length === sent);
  }

  /** Rings whose price follows from their affixes, so the right answer is known. */
  async function priceTest() {
    const LIFE = "explicit.stat_3299347043", LIGHTNING = "explicit.stat_1754445556", INT = "explicit.stat_328541901", RES = "pseudo.pseudo_total_elemental_resistance";
    // The same ones every time.
    let seed = 7;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const worth = (r) => 0.05 * 2 ** ((r.life / 119) * 3 + (r.res / 120) * 4 + (r.light / 35) * 2 + (r.int / 33));
    const rings = Array.from({ length: 1500 }, (_, i) => {
      const roll = (max, chance) => (random() < chance ? Math.max(5, Math.round(max * random())) : 0);
      const r = { life: roll(119, 0.8), res: roll(120, 0.8), light: roll(35, 0.5), int: roll(33, 0.5) };
      return { ...r, id: `1-${i}`, price: worth(r) * (0.8 + 0.5 * random()) };
    });
    const mine = { life: 105, res: 95, light: 30, int: 30 };
    // As good as mine, for next to nothing.
    rings.push({ ...mine, life: 110, id: "1-1500", price: 0.02, bait: true });
    rings.sort((a, b) => a.price - b.price);
    const value = (r, id) => ({ [LIFE]: r.life, "pseudo.pseudo_total_life": r.life, [LIGHTNING]: r.light, [INT]: r.int, [RES]: r.res })[id] ?? 0;
    const passes = (r, f) => value(r, f.id) >= (f.value?.min ?? 1);
    shop = (q) => rings.filter((r) => q.stats.every((g) => (g.type === "and" ? g.filters.every((f) => passes(r, f)) : g.filters.filter((f) => passes(r, f)).length >= g.value.min))).map((r) => r.id);
    selling = (n, i) => {
      const r = rings.find((x) => x.id === `${n}-${i}`);
      // 100 exalted to a divine.
      const price = r.price < 1 ? { amount: Math.max(1, Math.round(r.price * 100)), currency: "exalted" } : { amount: Math.round(r.price * 10) / 10, currency: "divine" };
      return { id: r.id, listing: { indexed: new Date(Date.now() - 5 * 3600e3).toISOString(), price, account: { name: `Seller${i}#1`, online: {} }, whisper: r.bait ? "@Seller Hi" : undefined },
        item: { name: `Mock Ring ${i}`, typeLine: "Amethyst Ring", baseType: "Amethyst Ring", rarity: "Rare", ilvl: 81, requirements: [], implicitMods: [{ description: "+12% to [Resistances|Chaos Resistance]" }],
          explicitMods: [r.life && `+${r.life} to maximum Life`, r.res && `+${Math.ceil(r.res / 2)}% to [Resistances|Fire Resistance]`, r.res && `+${Math.floor(r.res / 2)}% to [Resistances|Cold Resistance]`, r.light && `Adds 1 to ${2 * r.light - 1} [Lightning|Lightning] damage to Attacks`, r.int && `+${r.int} to Intelligence`].filter(Boolean).map((description) => ({ description })) } };
    };
    const [ringShop, ringSelling] = [shop, selling];
    const ring = (m) => ["Item Class: Rings", "Rarity: Rare", "Storm Loop", "Amethyst Ring", "--------", "Item Level: 80", "--------", "+12% to Chaos Resistance (implicit)", "--------", `+${m.life} to maximum Life`, `+${Math.ceil(m.res / 2)}% to Fire Resistance`, `+${Math.floor(m.res / 2)}% to Cold Resistance`, `Adds 1 to ${2 * m.light - 1} Lightning Damage to Attacks`, `+${m.int} to Intelligence`].join("\n");
    const done = () => until(() => app(`(async()=>{const s=await window.api.priceState(); return s.status!=="running" && s})()`), "price check", 60_000);
    const text = (id) => app(`document.getElementById("${id}").textContent`);
    const kinds = (from) => seen.slice(from).map((r) => r.kind[0]).join("");

    await until(() => app("window.api.getState().then(s => !!s.character)"), "character");
    asked.league = await app("window.api.getState().then(s => s.character.league)");
    await app(`document.getElementById("tab-price").click()`);
    check("the tab opens on its own", await app(`!document.getElementById("page-price").hidden && document.getElementById("page-upgrades").hidden && document.getElementById("page-settings").hidden`));
    const t0 = Date.now();
    await app(`window.api.startPrice("securable", ${JSON.stringify(ring(mine))})`);
    const s = await done();
    await sleep(200);
    await shot("price.png");
    console.log(`  ${((Date.now() - t0) / 1000).toFixed(0)} s, requests ${kinds(0)}, totals`, s.search.total, s.search.close ?? "", "step", s.search.step + 1, "of", s.search.steps, "| worth", worth(mine).toFixed(1), "divine, estimate", JSON.stringify(s.estimate), "with bait", JSON.stringify(s.estimateAll));
    check("finished without an error", s.status === "done" && !s.message, s.message);
    check("resistances are one total, and the implicit isn't asked for", s.item.traits.some((t) => t.key === "elemental" && t.value === 95) && s.wishes.filter((w) => w.use === "nice").length === 4 && s.wishes.find((w) => w.key === "chaos").use === "off", JSON.stringify(s.wishes));
    check("at most 3 searches and 2 fetches, never over the limits", (kinds(0).match(/s/g) ?? []).length <= 3 && (kinds(0).match(/f/g) ?? []).length <= 2 && over === 0, kinds(0));
    const spent = (seen.at(-1).at - seen[0].at) / 1000;
    check("no waits in between, and the listings are loaded together", spent < 3 && together === 2, `${kinds(0)} within ${spent.toFixed(1)} s, ${together} at once`);
    check("enough similar ones, not too many", s.search.total >= 10 && s.search.total <= 50, String(s.search.total));
    check("the closest matches come first", s.results.length >= Math.min(20, s.search.total) && s.results.every((r, i) => !i || r.similarity <= s.results[i - 1].similarity), `${s.results.length}`);
    const right = worth(mine);
    check("the estimate has the right price in it, and isn't vague", s.estimate && s.estimate.low <= right * 1.3 && (s.estimate.high === undefined || s.estimate.high >= right * 0.75) && s.estimate.low >= right / 3 && (s.estimate.high ?? 0) <= right * 2.5, JSON.stringify(s.estimate));
    const bait = s.results.find((r) => r.id === "1-1500");
    check("the ring that's far too cheap is marked, and only that one", bait?.cheap && s.results.filter((r) => r.cheap).length === 1 && /could be bait/.test(await text("pc-results")), String(s.results.filter((r) => r.cheap).map((r) => r.id)));
    const without = await text("pc-price");
    await app(`document.getElementById("pc-skip").click()`);
    await sleep(200);
    check("the toggle counts it after all, without a request", (await text("pc-price")) !== without && !(await app('document.getElementById("pc-skip-row").hidden')) && s.estimateAll.high < 0.1 && seen.length === kinds(0).length, `${without} -> ${await text("pc-price")}`);
    await app(`document.getElementById("pc-skip").click()`);

    const units = (at) => app(`[...document.querySelectorAll("${at} .money i")].map((i) => i.textContent)`);
    const [money, listed] = [await units("#pc-price"), await units("#pc-results")];
    check("prices have short names, and no pictures are asked for", money.length >= 1 && money.every((m) => m === "d") && listed.includes("ex") && listed.every((m) => m === "d" || m === "ex") && !asked.icons.length, `${money} | ${[...new Set(listed)]}`);
    const rows = await app(`[...document.querySelectorAll(".pc-trait:not(.pc-trait-heads)")].map((r) => ({ text: r.querySelector(".pc-affix").textContent, on: r.querySelector("[data-use=nice]").checked, must: r.querySelector("[data-use=must]").checked, min: r.querySelector(".pc-limits input")?.placeholder, badges: [...r.querySelectorAll(".pc-badge")].map((b) => b.textContent).join() }))`);
    check("affix rows: ticked if asked for, with the app's own minimum in grey and badges", rows.length === 5 && rows.filter((r) => r.on).length === 4 && !rows.some((r) => r.must) && rows.some((r) => r.on && Number(r.min) > 0) && rows.some((r) => /Tier 2/.test(r.badges)) && rows.some((r) => r.badges === "Pseudo"), JSON.stringify(rows));
    check("results are one line each, opening to the affixes", await app(`[...document.querySelectorAll(".pc-result")].every((r) => r.offsetHeight < 36) && (document.querySelector(".pc-result").open = true) && document.querySelector(".pc-result .pc-more").offsetHeight > 60`));
    await shot("opened.png");
    await app(`document.querySelector(".pc-result").open = false`);
    // The other way of showing them, chosen in Settings.
    const style = async (v) => { await app(`{const s=document.getElementById("opt-currency"); s.value="${v}"; s.dispatchEvent(new Event("change"))}`); await sleep(600); };
    const pictures = (at) => app(`[...document.querySelectorAll("${at} .money .unit")].map((u) => { const i = u.querySelector("img"); return i && i.naturalWidth > 0 && !u.innerText.trim() ? i.alt : "text"; })`);
    const requests = seen.length;
    await style("icons");
    const [worthIcons, listIcons] = [await pictures("#pc-price"), await pictures("#pc-results")];
    check("Settings can show pictures instead, also in prices already on screen", worthIcons.length >= 1 && worthIcons.every((x) => x === "divine") && listIcons.includes("exalted") && !listIcons.includes("text") && (await app("window.api.getSettings()")).currencyStyle === "icons", [...new Set(listIcons)].join());
    check("each picture is fetched once, and nothing from the trade site", asked.icons.length === 3 && new Set(asked.icons).size === 3 && seen.length === requests, asked.icons.join());
    await shot("pictures.png");
    await app(`document.getElementById("tab-settings").click()`);
    await app(`document.getElementById("opt-currency").scrollIntoView({ block: "center" })`);
    await shot("options.png");
    await app(`document.getElementById("tab-price").click()`);
    await style("text");
    check("and back to short names", (await units("#pc-price")).every((m) => m === "d") && !(await app(`!!document.querySelector(".money img")`)));
    const tip = () => app(`getComputedStyle(document.getElementById("pc-why")).display`);
    const hidden = await tip();
    const at = await app(`(({x, y}) => ({x: x + 10, y: y + 10}))(document.getElementById("pc-price").getBoundingClientRect())`);
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", ...at });
    await sleep(200);
    check("the explanation only shows when pointing at the price", hidden === "none" && (await tip()) === "block" && /Cheapest of \d+ at least as good.*Usual price of \d+ weaker or different/.test(await text("pc-why")), await text("pc-why"));
    check("and all of it is in the window", await app(`(({ left, right }) => left >= 0 && right <= innerWidth)(document.getElementById("pc-why").getBoundingClientRect())`));
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
    // The same by keyboard, which taking the picture doesn't disturb.
    await app(`document.querySelector(".pc-worth .tip-host").focus({ focusVisible: true })`);
    await shot("hover.png");
    await app(`document.activeElement.blur()`);

    // Wider and closer: one search each, and listings that are known aren't loaded again.
    let from = seen.length;
    await app(`document.getElementById("pc-wider").click()`);
    const wide = await done();
    const loaded = () => seen.filter((r) => r.kind === "fetch").flatMap((r) => r.url.split("/fetch/")[1].split("?")[0].split(","));
    check("Wider finds more, with one search", wide.search.total >= s.search.total && wide.search.step === s.search.step + 1 && (kinds(from).match(/s/g) ?? []).length <= 1, `${s.search.total} -> ${wide.search.total} ${kinds(from)}`);
    check("no listing is loaded twice", new Set(loaded()).size === loaded().length);
    from = seen.length;
    await app(`document.getElementById("pc-closer").click()`);
    const back = await done();
    check("Closer goes back without searching again", back.search.step === s.search.step && !/s/.test(kinds(from)), kinds(from));

    // Only life matters to me.
    from = seen.length;
    await app(`{const rows=[...document.querySelectorAll(".pc-trait")]; const click=(re,use)=>[...document.querySelectorAll(".pc-trait")].find(r=>re.test(r.textContent)).querySelector("[data-use="+use+"]").click(); click(/maximum Life/,"must"); click(/Intelligence/,"nice");}`);
    await app(`{const i=[...document.querySelectorAll(".pc-trait")].find(r=>/maximum Life/.test(r.textContent)).querySelector(".pc-limits input"); i.value=100; i.dispatchEvent(new Event("input")); document.getElementById("pc-refine").click()}`);
    await sleep(300);
    const ticks = await app(`[...document.querySelectorAll(".pc-trait:not(.pc-trait-heads)")].filter((r) => /maximum Life|Intelligence/.test(r.textContent)).map((r) => [...r.querySelectorAll("[data-use]")].map((b) => Number(b.checked)).join("")).sort().join()`);
    check("Must unticks Nice, and neither means ignored", ticks === "00,10", ticks);
    const picked = await done();
    await sleep(200);
    await shot("picked.png");
    const bodies = seen.slice(from).filter((r) => r.kind === "search").map((r) => r.body.query.stats);
    check("a must-have is in every search with its own minimum, an ignored affix in none", bodies.length > 0 && bodies.every((g) => g[0].filters.some((f) => f.id === LIFE && f.value.min === 100) && !JSON.stringify(g).includes(INT)), JSON.stringify(bodies[0]));
    check("the exchange rates make the bait stand out here too", picked.results.filter((r) => r.cheap).map((r) => r.id).join() === "1-1500" && Math.abs(picked.results.find((r) => r.cheap).worth - 0.02) < 1e-6 && asked.rates === 1, `${asked.rates} requests`);
    check("everything found has it", picked.results.length > 0 && picked.results.every((r) => Number(/\+(\d+) to maximum Life/.exec(r.mods.join("\n"))?.[1]) >= 100), `${picked.results.length} ${picked.message}`);

    // The same again: what's for sale now, not what was saved.
    from = seen.length;
    const button = () => app(`(({ disabled, textContent }) => disabled + " " + textContent)(document.getElementById("pc-refine"))`);
    const idle = await button();
    const sold = rings.splice(rings.findIndex((r) => r.id === picked.results.at(-1).id), 1)[0];
    await app(`document.getElementById("pc-refine").click()`);
    await sleep(300);
    const again = await done();
    await sleep(200);
    check("the same search can be repeated, with one search and fresh listings", idle === "false Refresh" && /^sf+$/.test(kinds(from)) && !again.results.some((r) => r.id === sold.id) && again.results.length === picked.results.length - 1 && again.search.step === picked.search.step, `${idle} ${kinds(from)} ${picked.results.length} -> ${again.results.length}`);
    await app(`document.querySelector(".pc-limits.own input").value = ""; document.querySelector(".pc-limits.own input").dispatchEvent(new Event("input"))`);
    const edited = await button();
    await app(`document.getElementById("pc-refine").click()`);
    await sleep(300);
    const other = await done();
    await sleep(200);
    check("a changed option can be searched, and then repeated too", edited === "false Search" && other.status === "done" && (await button()) === "false Refresh", `${edited}, ${await button()}`);

    // A total in place of the exact affix.
    const life = () => app(`[...document.querySelectorAll(".pc-trait")].filter((r) => /maximum Life/.test(r.textContent)).map((r) => ({ text: r.querySelector(".pc-affix").textContent, ticks: [...r.querySelectorAll("[data-use]")].map((b) => Number(b.checked)).join(""), badges: r.querySelector(".pc-badges").textContent }))`);
    const offered = () => app(`[...document.querySelectorAll(".pc-stat")].map((r) => [...r.children].map((c) => c.textContent).join("|"))`);
    const look = async (words) => { await app(`{const f=document.getElementById("pc-find"); f.value=${JSON.stringify(words)}; f.dispatchEvent(new Event("input"))}`); return offered(); };
    from = seen.length;
    await app(`document.getElementById("pc-add").click()`);
    await until(async () => (await offered()).length > 0, "stats to pick from");
    const own = await offered();
    check("adding a stat: starts with what the item has, totals first", /\|yours \d+\|Pseudo$/.test(own[0]) && own.includes("# total maximum Life|yours 105|Pseudo") && own.includes("# to maximum Life|yours 105|Any source"), own.join("; "));
    await app(`document.getElementById("pc-find").scrollIntoView({ block: "center" })`);
    await shot("picker.png");
    const rare = await look("rarity found");
    check("any stat of the site can be found", rare.some((r) => /^#% increased Rarity of Items found\|\|Any source$/.test(r)), rare.slice(0, 4).join("; "));
    await app(`document.querySelector(".pc-stat").click()`);
    check("one this item doesn't have can be added, and removed", await app(`(() => { const last = [...document.querySelectorAll(".pc-trait")].at(-1); const there = /Rarity/.test(last.textContent) && last.querySelector("[data-use=must]").checked && last.querySelectorAll(".pc-limits input").length === 2; last.querySelector(".link").click(); return there && ![...document.querySelectorAll(".pc-trait")].some((r) => /Rarity/.test(r.textContent)); })()`));
    await app(`document.getElementById("pc-add").click()`);
    await look("total maximum life");
    await app(`document.querySelector(".pc-stat").click()`);
    const swapped = await life();
    check("a total takes the place of the affix it has in it", swapped.length === 2 && swapped[0].ticks === "00" && swapped[1].ticks === "10" && /Pseudo/.test(swapped[1].badges) && seen.length === from, JSON.stringify(swapped));
    await app(`document.getElementById("pc-refine").click()`);
    await sleep(300);
    const summed = await done();
    await sleep(200);
    await shot("added.png");
    const asks = seen.slice(from).filter((r) => r.kind === "search").map((r) => JSON.stringify(r.body.query.stats));
    check("the search asks for the total, not the affix", asks.length > 0 && asks.every((a) => a.includes('"pseudo.pseudo_total_life","value":{"min":94.5}') && !a.includes(LIFE)), asks[0]);
    check("listings are compared by it, once", summed.results.length > 0 && summed.results.every((r) => r.diffs.filter((d) => /maximum Life/.test(d.text)).length <= 1 && !r.diffs.some((d) => /maximum Life/.test(d.text) && ["missing", "extra"].includes(d.kind))) && (await life())[1].ticks === "10", JSON.stringify(summed.results[0]?.diffs));

    // Hotkeys: click, press, done.
    const CTRL = 2, SHIFT = 8;
    const key = (type, name, code, modifiers = 0) => cdp("Input.dispatchKeyEvent", { type, key: name, windowsVirtualKeyCode: code, modifiers });
    const pick = async (field, ...keys) => {
      await app(`{const b = document.getElementById("set-${field}"); b.focus(); b.click()}`);
      for (const k of keys) await key("rawKeyDown", ...k);
      await sleep(300);
      return { shown: await text(`set-${field}`), note: await text(`warn-${field}`), saved: (await app("window.api.getSettings()"))[field] };
    };
    await app(`document.getElementById("tab-settings").click()`);
    const before = await app("window.api.getSettings()");
    const waits = await pick("priceHotkey");
    const half = await pick("syncHotkey", ["Control", 17, CTRL], ["Shift", 16, CTRL | SHIFT]);
    await app(`document.getElementById("set-syncHotkey").scrollIntoView({ block: "center" })`);
    await shot("choosing.png");
    check("a hotkey row waits for keys and shows what's held", /Press your keys/.test(waits.shown) && half.shown === "CtrlShift…" && JSON.stringify(half.saved) === JSON.stringify(before.syncHotkey), `${waits.shown} ${half.shown}`);
    await key("rawKeyDown", "Escape", 27);
    await sleep(200);
    check("Esc leaves it as it was", JSON.stringify((await app("window.api.getSettings()")).syncHotkey) === JSON.stringify(before.syncHotkey) && (await text("set-syncHotkey")) === "CtrlShiftG", await text("set-syncHotkey"));
    const x = await pick("priceHotkey", ["Control", 17, CTRL], ["x", 88, CTRL]);
    check("pressing Ctrl+X sets it", JSON.stringify(x.saved) === JSON.stringify({ key: "X", ctrl: true, shift: false, alt: false }) && x.shown === "CtrlX" && !x.note, JSON.stringify(x));
    const page = await pick("priceHotkey", ["PageUp", 33, SHIFT]);
    check("so do keys that weren't in the list before", page.saved.key === "PageUp" && page.saved.shift && page.shown === "ShiftPage Up", JSON.stringify(page));
    const same = await pick("priceHotkey", ["g", 71, CTRL]), chat = await pick("syncHotkey", ["b", 66]), wrong = await pick("settingsHotkey", ["CapsLock", 20]);
    check("warns about one that's taken, or that you'd type", same.note === "Same as Compare item" && /chat/.test(chat.note), `${same.note} | ${chat.note}`);
    check("a key that can't be used says so and changes nothing", /can't be used/.test(wrong.note) && JSON.stringify(wrong.saved) === JSON.stringify(before.settingsHotkey), wrong.note);
    await key("rawKeyDown", "Escape", 27);
    await shot("hotkeys.png");
    await app(`document.getElementById("tab-price").click()`);

    // Better than anything for sale.
    from = seen.length;
    await sleep(1500);
    await app(`window.api.startPrice("securable", ${JSON.stringify(ring({ life: 119, res: 130, light: 35, int: 33 }))})`);
    const top = await until(() => app(`(async()=>{const s=await window.api.priceState(); return s.status!=="running" && s})()`), "the best ring", 90_000);
    await sleep(200);
    await shot("best.png");
    console.log("  best ring:", kinds(from), JSON.stringify(top.estimate), await text("pc-price"), "| worth", worth({ life: 119, res: 130, light: 35, int: 33 }).toFixed(1));
    check("better than anything for sale: finds similar ones and says 'or more'", top.status === "done" && top.results.length >= 10 && top.estimate && top.estimate.high === undefined && /\+.*maybe ~/.test(await text("pc-price")), await text("pc-price"));
    const dream = worth({ life: 119, res: 130, light: 35, int: 33 });
    check("and guesses the price from how it climbs, within three times", top.estimate?.guess > dream / 3 && top.estimate.guess < dream * 3, `${top.estimate?.guess?.toFixed(1)} for ${dream.toFixed(1)}`);

    // A unique with thousands for sale, where the price is all in the rolls: 1 to 3 chaos, or from 10 with a good one.
    const RARITY = "stat_3917489142";
    const copies = Array.from({ length: 5000 }, (_, i) => { const roll = 50 + (i % 21), base = 6 + (i % 10); return { id: `2-${i}`, roll, base, price: roll >= 66 && base >= 12 ? 10 + (Math.floor(i / 210) % 4) : 1 + (i % 3) }; }).sort((a, b) => a.price - b.price);
    const rolledAs = (c) => ({ [`explicit.${RARITY}`]: c.roll, [`implicit.${RARITY}`]: c.base, "explicit.stat_3261801346": 10, [RES]: -60 });
    shop = (q) => copies.filter((c) => q.stats.every((g) => { const n = g.filters.filter((f) => (rolledAs(c)[f.id] ?? -999) >= (f.value?.min ?? -999)).length; return g.type === "and" ? n === g.filters.length : n >= g.value.min; })).map((c) => c.id);
    const lines = (c) => [`${c.roll}% increased Rarity of Items found`, "+10 to Dexterity", "-20% to all Elemental Resistances"];
    selling = (n, i) => { const c = copies.find((x) => x.id === `${n}-${i}`); return { id: c.id, listing: { indexed: new Date().toISOString(), price: { amount: c.price, currency: "chaos" }, account: { name: `Seller${i}#1`, online: {} } },
      item: { name: "Andvarius", typeLine: "Gold Ring", baseType: "Gold Ring", rarity: "Unique", ilvl: 81, requirements: [], implicitMods: [{ description: `${c.base}% increased [ItemRarity|Rarity of Items] found` }], explicitMods: lines(c).map((description) => ({ description })) } }; };
    from = seen.length;
    await sleep(500);
    await app(`window.api.startPrice("securable", ${JSON.stringify(["Item Class: Rings", "Rarity: Unique", "Andvarius", "Gold Ring", "--------", "Requirements:", "Level: 40", "--------", "Item Level: 80", "--------", "12% increased Rarity of Items found (implicit)", "--------", ...lines({ roll: 66 }), "--------", "Danger is the price of wealth."].join("\n"))})`);
    const andvarius = await done();
    await sleep(200);
    await shot("unique.png");
    check("a unique with a good roll is priced against good rolls", andvarius.status === "done" && andvarius.estimate?.high === 10 && andvarius.estimate.low === 10 && andvarius.estimate.currency === "chaos" && andvarius.results.every((r) => r.price.amount >= 10), JSON.stringify(andvarius.estimate) + andvarius.message);
    check("with one search and two requests for listings", kinds(from) === "sff", kinds(from));

    // The same for 0.3 divine: most listings say so, more of the others are in chaos (20 to a divine) than in exalted.
    const inChaos = selling;
    let served = 0;
    selling = (n, i) => { const l = inChaos(n, i), nth = served++ % 10; l.listing.price = nth < 6 ? { amount: 0.3, currency: "divine" } : nth < 9 ? { amount: 6, currency: "chaos" } : { amount: 30, currency: "exalted" }; return l; };
    await app(`document.getElementById("pc-refine").click()`);
    await sleep(300);
    const small = await done();
    await sleep(200);
    check("less than a divine is shown in what the other listings use", small.estimate?.currency === "divine" && (await text("pc-price")) === "~6c", `${JSON.stringify(small.estimate)} ${await text("pc-price")}`);
    const rates = await app(`[...document.querySelectorAll("#pc-why .pc-rates > div")].map((r) => r.textContent)`);
    check("pointing at it shows it in all three currencies", JSON.stringify(rates) === JSON.stringify(["In divine0.3d", "In exalted30ex", "In chaos6c", "1d = 100ex = 20c"]), JSON.stringify(rates));
    check("listings keep the price their seller asks", (await app(`[...document.querySelectorAll("#pc-results .money")].map((m) => m.textContent)`)).includes("0.3d"));
    await app(`document.querySelector(".pc-worth .tip-host").focus({ focusVisible: true })`);
    await shot("rates.png");
    await app(`document.activeElement.blur()`);

    // The site takes fewer filters than it used to.
    [shop, selling] = [ringShop, ringSelling];
    most = 3;
    await app(`window.api.startPrice("securable", ${JSON.stringify(ring({ ...mine, life: 104 }))})`);
    const fewer = await done();
    await sleep(200);
    check("too complex: goes on with fewer affixes", fewer.status === "done" && !fewer.message && fewer.results.length > 0 && refused >= 1 && refused <= 2, `${refused} refused, ${fewer.results.length} results, left out ${fewer.search?.asked.dropped} ${fewer.message}`);
    const learnt = refused;
    await app(`window.api.startPrice("securable", ${JSON.stringify(ring({ ...mine, life: 90, res: 85, light: 27, int: 26 }))})`);
    const learned = await done();
    check("and doesn't try that much again", learned.status === "done" && learned.results.length > 0 && refused === learnt, `${refused - learnt} more refused ${learned.message}`);
    most = 0;
    await app(`window.api.startPrice("securable", ${JSON.stringify(ring({ ...mine, life: 80, res: 75, light: 24, int: 23 }))})`);
    const none = await done();
    check("nothing is accepted: stops soon and says what to do", none.status === "error" && /fewer must-haves/.test(none.message) && refused - learnt <= 3, `${refused - learnt} refused: ${none.message}`);
    most = Infinity;

    const sent = seen.length;
    await app(`window.api.startPrice("securable", "Item Class: Skill Gems\\nRarity: Gem\\nLeap Slam")`);
    const gem = await done();
    check("something that can't be priced: says so, sends nothing", gem.status === "error" && seen.length === sent, gem.message);
    check("never over the limits", over === 0);
  }

  /** Far more for sale than the site names in one search. */
  async function manyTest() {
    const slot = await app(`window.api.upgradeOptions().then(o => (o.slots.filter(s => s.type === "Two Hand Sword").at(-1) ?? o.slots[0]).slot)`);
    await app(`{const s=document.getElementById("up-slot"); s.value=${JSON.stringify(slot)}; s.dispatchEvent(new Event("change"));}`);
    // More than the 50 the site names: also looks at higher prices. 9-0 to 9-129, two per price.
    market = Array.from({ length: 130 }, (_, i) => ({ id: `9-${i}`, price: Math.floor(i / 2) + 1 }));
    // The last one named: prices go on from the one before it (24).
    gone = "9-49";
    await app(`{const c=document.getElementById("up-check"); c.value="100"; c.dispatchEvent(new Event("change")); document.getElementById("up-price").value="60"; document.getElementById("up-go").click()}`);
    const wait = await until(() => app(`(/of 100 listings checked\\. Next request to the trade site in \\d+ s/.exec(document.getElementById("up-status").textContent) ?? [])[0]`), "waiting for the site");
    check("the wait says what it's for", !!wait, wait);
    const far = await until(() => app(`(async()=>{const s=await window.api.upgradeState(); return s.status!=="running" && s})()`), "100 listings", 200_000);
    await sleep(300);
    await shot("hundred.png");
    const paged = seen.slice();
    const pages = paged.filter((r) => r.kind === "search").map((r) => r.body.query.filters.trade_filters.filters.price);
    const ids = paged.filter((r) => r.kind === "fetch").flatMap((r) => r.url.split("/fetch/")[1].split("?")[0].split(","));
    check("past 50: looks from higher prices on, up to the maximum", far.status === "done" && JSON.stringify(pages.slice(0, 4).map((p) => p.min ?? 0)) === "[0,33,42,51]" && pages.every((p) => p.max === 60 && p.option === "divine"), JSON.stringify(pages) + far.message);
    const paid = far.results.map((r) => r.price.amount);
    check("every part of the price range is checked", [[1, 25], [33, 41], [42, 50], [51, 60]].every(([a, b]) => paid.filter((p) => p >= a && p <= b).length >= 10), [...paid].sort((a, b) => a - b).join(" "));
    check("at least 100 checked, none asked for twice, also not one that's gone", ids.length >= 99 && far.results.length >= 98 && new Set(ids).size === ids.length && new Set(far.results.map((r) => r.id)).size === far.results.length, `${far.results.length} rated, ${ids.length} asked for`);
    const from9 = (r) => r.url.split("/fetch/")[1].split("query=")[1].split("&")[0];
    check("every search is followed by some of its listings", new Set(paged.filter((r) => r.kind === "fetch").map(from9)).size === pages.length, paged.map((r) => r.kind[0]).join(""));
    const took = (paged.at(-1).at - paged[0].at) / 1000;
    check("only waits when a limit is near", took < 30 && over === 0 && together <= 3, `${took.toFixed(1)} s for ${paged.length} requests, gaps ${paged.slice(1).map((r, i) => ((r.at - paged[i].at) / 1000).toFixed(1)).join(" ")}`);
    check("offers what's left", /^Check \d+ more/.test(await app(`document.getElementById("up-more").textContent`)) && !(await app(`document.getElementById("up-more").hidden`)), await app(`document.getElementById("up-more").textContent`));
    await app(`document.getElementById("up-more").click()`);
    const filled = await until(() => app(`(async()=>{const s=await window.api.upgradeState(); return s.status!=="running" && s})()`), "the rest", 100_000);
    await sleep(300);
    check("then fills the gaps, until all 120 are checked", filled.search.looked === 120 && filled.results.length === 119 && await app(`document.getElementById("up-more").hidden`), `${filled.search.looked} ${filled.message}`);
    gone = undefined;

    // 1,000 for sale at 1 to 100, the best of them at 62 to 74: neither the cheapest nor the dearest.
    market = Array.from({ length: 1000 }, (_, i) => ({ id: `7-${i}`, price: Math.floor(i / 10) + 1 }));
    const priceOf = (i) => Math.floor(i / 10) + 1;
    selling = (n, i) => ({ ...sword(n, i), item: { ...sword(n, i).item, explicitMods: [`${priceOf(i) >= 62 && priceOf(i) <= 74 ? 500 + (i % 10) : 60 + (i % 40)}% increased [Physical|Physical] Damage`, "+60 to Strength", "+60 to Dexterity", "+60 to Intelligence", "+3 to Level of all [Melee|Melee] Skills"].map((description) => ({ description })) } });
    const start = seen.length;
    await app(`{document.getElementById("up-price").value="100"; document.getElementById("up-go").click()}`);
    await sleep(500);
    const hump = await until(() => app(`(async()=>{const s=await window.api.upgradeState(); return s.status!=="running" && s})()`), "the best part", 200_000);
    await sleep(300);
    await shot("best-part.png");
    const cost = hump.results.map((r) => r.price.amount);
    const within = (a, b) => cost.filter((p) => p >= a && p <= b).length;
    const mins = seen.slice(start).filter((r) => r.kind === "search").map((r) => r.body.query.filters.trade_filters.filters.price.min).filter(Boolean);
    console.log("  searched from", mins.join(", "), "| prices looked at", [...cost].sort((a, b) => a - b).join(" "));
    check("most of the rest goes to the part with the best listings", hump.status === "done" && within(62, 74) >= 20, `${within(62, 74)} of ${cost.length} at 62 to 74 ${hump.message}`);
    check("its higher prices get a search of their own", mins.length > 3 && mins.some((m) => m > 53 && m <= 74), mins.join());
    check("the other parts are still looked at", within(1, 30) >= 20 && within(77, 100) >= 10, `${within(1, 30)} cheap, ${within(77, 100)} dear`);
    selling = sword;
    market = undefined;
    await app(`{const c=document.getElementById("up-check"); c.value="50"; c.dispatchEvent(new Event("change"))}`);

    // Far too many: asks for more until few enough are left, and starts with the few best.
    totals.push(3000, 900, 8);
    const from = seen.length;
    await app(`document.getElementById("up-price").value="8"; document.getElementById("up-go").click()`);
    const narrowed = await until(() => app(`(async()=>{const s=await window.api.upgradeState(); return (s.status!=="running" || s.results.length >= 18) && s})()`), "narrowed");
    await app("window.api.stopUpgrades()");
    await until(() => app(`(async()=>(await window.api.upgradeState()).status!=="running")()`), "stopped");
    await sleep(200);
    await shot("narrowed.png");
    const tighter = seen.slice(from).filter((r) => r.kind === "search").map((r) => r.body.query.stats);
    const demands = tighter.map((g) => [g.find((x) => x.type === "count")?.value.min, g.flatMap((x) => x.filters).reduce((sum, x) => sum + x.value.min, 0), g.filter((x) => x.type === "count").reduce((sum, x) => sum + x.value.min, 0)]);
    check("3,000 for sale: asks for better rolls or more of the good affixes each time", demands.length === 3 && demands.slice(1).every((d, i) => d[2] > demands[i][2] || d[1] > demands[i][1]), JSON.stringify(demands));
    const order = seen.slice(from).filter((r) => r.kind === "fetch").map((r) => r.url.split("/fetch/")[1].split("?")[0].split(","));
    check("the 8 best are checked first, then the shortlist", order[0].length === 8 && order[1].length === 10 && order[0][0].split("-")[0] !== order[1][0].split("-")[0], order.map((x) => x.length).join(" "));
    check("says that it's a shortlist", narrowed.search.total === 3000 && narrowed.search.narrowed === 900 && /3,000 for sale. Narrowed to the 900/.test(await app(`document.getElementById("up-count").textContent`)), await app(`document.getElementById("up-count").textContent`));
    check("never over the limits", over === 0);
  }

  // Another import, as PoB2 writes it. Picked skills belong to one character.
  async function swapTest() {
    const saved = () => app("window.api.getSettings()");
    const ticked = () => app(`document.querySelectorAll("#skills input:checked").length`);
    const named = (name, level) => { const j = JSON.parse(character()); const c = j.character ?? j; c.name = name; c.level = level; return JSON.stringify(j); };
    const load = async (name, level) => {
      const since = await app("window.api.getState().then((s) => s.characterLoadedAt)");
      writeFileSync(characterFile, named(name, level));
      await until(() => app(`window.api.getState().then((s) => s.characterLoadedAt > ${since} && s.character.name === "${name}")`), "import of " + name);
      await sleep(300);
    };
    await load("SwapOne", 90);
    await app(`document.querySelector("#skills input").click()`);
    await until(async () => (await ticked()) === 1, "skill picked");
    const [pick] = (await saved()).selectedSkills;
    await load("SwapOne", 91);
    check("the same character again keeps its picked skills", (await saved()).selectedSkills.join() === pick && (await ticked()) === 1, pick);
    await load("SwapTwo", 90);
    check("another character starts without picked skills", (await saved()).selectedSkills.length === 0 && (await ticked()) === 0);
    await app(`document.querySelectorAll("#skills input")[1].click()`);
    await until(async () => (await ticked()) === 1, "other skill picked");
    check("picking one doesn't bring the old ones back", (await saved()).selectedSkills.length === 1 && (await saved()).selectedSkills[0] !== pick, (await saved()).selectedSkills.join());
  }

  async function sceptreTest() {
    const old = await app("window.api.getSettings()");
    check("picks the character doesn't have are dropped", old.selectedSkills.length === 0 && !!old.skillsFor);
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

    // Rarity, and one unique.
    const rarityOf = () => query().filters.type_filters.filters.rarity?.option;
    check("rarity starts with any", (await app(`document.getElementById("up-rarity").value`)) === "any");
    const [first] = await app(`window.api.upgradeOptions().then((o) => o.types.Helmet.uniques)`);
    selling = (n, i) => ({ ...sword(n, i), item: { ...sword(n, i).item, rarity: "Unique", name: first.name, typeLine: first.base, baseType: first.base, requirements: [], explicitMods: [{ description: `+${20 + i} to maximum Life` }] } });
    await pick("up-unique", JSON.stringify(first));
    check("one unique leaves no base to choose", await app(`document.getElementById("up-base").disabled`));
    s = await first20();
    await shot("unique.png");
    check("one unique: searched by name and base, without affixes or requirements", query().name === first.name && query().type === first.base && !query().stats.flatMap((g) => g.filters).length && query().stats.length === 1 && !query().filters.req_filters && !rarityOf(), JSON.stringify(query()));
    check("every copy is shown, best first", s.results.length >= 20 && s.results.every((r, i) => !i || r.score <= s.results[i - 1].score) && new Set(s.results.map((r) => r.score)).size > 5 && (await app(`document.querySelectorAll(".up-card").length`)) === s.results.filter((r) => !r.missing.length && !r.level).length, `${s.results[0]?.score} to ${s.results.at(-1)?.score}`);
    await pick("up-rarity", "nonunique");
    check("a rarity without uniques drops the unique", (await app(`document.getElementById("up-unique").value`)) === "" && (await app(`document.getElementById("up-unique").hidden`)) && !(await app(`document.getElementById("up-base").disabled`)));
    s = await first20();
    check("any non-unique: as before", rarityOf() === "nonunique" && !query().name && query().stats.length > 0);
    await pick("up-rarity", "any");
    s = await first20();
    check("any: no rarity in the search", !rarityOf() && !query().name && query().stats.length > 0);
    check("never over the limits", over === 0);
    await swapTest();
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
    s = await first20();
    await pick("up-slot", slots.find((x) => x.type === "Gloves").slot);
    await pick("up-slot", slots.find((x) => x.type === "Belt").slot);
    check("the choice is remembered per item type", (await goals()) === "defence ignore" && (await app(`document.getElementById("up-attributes").value`)) === "need");
    // Attributes: amulets that all have some, but only every other one enough of them.
    const amulet = slots.find((x) => x.type === "Amulet");
    const amuletBase = amulet.item.split(", ").at(-1);
    selling = (n, i) => ({ ...sword(n, i), item: { ...sword(n, i).item, name: `Mock Amulet ${n}-${i}`, typeLine: amuletBase, baseType: amuletBase, requirements: [],
      explicitMods: [`+${1500 + i} to maximum Life`, ...["Strength", "Dexterity", "Intelligence"].map((a) => `+${i % 2 ? 60 : 1} to ${a}`)].map((description) => ({ description })) } });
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

    // One kind of armour. Every third one is of another kind, as if the site let it through.
    const kinds = (await app("window.api.upgradeOptions()")).types.Helmet.bases;
    const named = (kind) => kinds.filter((b) => b.defences === kind).at(-1).name;
    selling = (n, i) => { const b = named(i % 3 ? "Armour" : "Armour/Evasion"); return { ...belt(n, i), item: { ...belt(n, i).item, typeLine: b, baseType: b } }; };
    await pick("up-attributes", "ignore");
    await pick("up-defences", "Armour");
    check("only bases of that kind are left to pick", await app(`[...document.querySelectorAll("#up-base optgroup")].map((g) => g.label).join()`) === "Armour", await app(`[...document.querySelectorAll("#up-base optgroup")].map((g) => g.label).join()`));
    totals.push(0);
    await app(`document.getElementById("up-go").click()`);
    s = await until(async () => { const x = await state(); return (x.status !== "running" || x.search?.looked >= 20) && x; }, "one kind of armour");
    await app("window.api.stopUpgrades()");
    await until(async () => (await state()).status !== "running", "stopped");
    await sleep(200);
    await shot("armour.png");
    const kindOf = seen.filter((r) => r.kind === "search").slice(-2).map((r) => r.body.query.filters.req_filters.filters);
    check("armour only: needs strength and nothing else, also on the second try", kindOf.every((l) => l.str.min === 1 && l.dex.max === 1 && l.int.max === 1 && !l.dex.min), JSON.stringify(kindOf) + s.message);
    check("another kind that slips through isn't listed", s.results.length > 0 && s.results.every((r) => r.type === named("Armour")), `${s.results.length} of ${s.search.looked}`);
    await pick("up-slot", slots.find((x) => x.type === "Belt").slot);
    check("a belt has no armour type", await app(`document.getElementById("up-defences").hidden`));

    // Which types an affix is on, and totals.
    const typed = async (words) => { await app(`{const a=document.getElementById("up-affix"); a.value=${JSON.stringify(words)}; a.dispatchEvent(new Event("input"))}`); return app(`[...document.querySelectorAll("#up-suggest > *")].map((x) => x.textContent)`); };
    const headgear = slots.find((x) => x.type === "Helmet"), necklace = slots.find((x) => x.type === "Amulet");
    if (headgear && necklace) {
      await pick("up-slot", headgear.slot);
      const nowhere = await typed("% increased maximum life");
      check("an affix this type can't have: says what can", nowhere.length === 1 && /^Not on this item type\. "#% increased maximum Life" is found on: Amulet, Body Armour$/.test(nowhere[0]), nowhere.join("; "));
      await shot("elsewhere.png");
      await pick("up-slot", necklace.slot);
      const there = await typed("%life");
      check("% increased maximum Life is there for amulets, however it's typed", there.some((x) => /^#% increased maximum Life3 to 8/.test(x)) && there.length >= 8, there.join("; "));
    }
    selling = belt;
    await pick("up-slot", slots.find((x) => x.type === "Belt").slot);
    await pick("up-resists", "keep");
    const cold = await typed("cold resistance");
    check("totals come first among the must-haves", /total to Cold Resistance.*pseudo/.test(cold[0]), cold.join("; "));
    await shot("total.png");
    await app(`document.querySelector("#up-suggest button").click()`);
    await app(`{const i=document.querySelector("#up-chosen input"); i.value=50; i.dispatchEvent(new Event("change"))}`);
    const beforeTotal = seen.length;
    await app(`document.getElementById("up-go").click()`);
    await until(async () => seen.slice(beforeTotal).some((r) => r.kind === "search"), "search for a total", 60_000);
    const wantsCold = seen.slice(beforeTotal).find((r) => r.kind === "search").body.query.stats[0].filters.filter((f) => f.id === "pseudo.pseudo_total_cold_resistance");
    check("the search asks for the total, once, with at least my minimum", wantsCold.length === 1 && wantsCold[0].value.min >= 50, JSON.stringify(wantsCold));
    await app("window.api.stopUpgrades()");
    await until(async () => (await state()).status !== "running", "stopped");
    await app(`document.querySelector("#up-chosen .link").click()`);

    // Nothing for sale: untick an affix and search again, without scoring everything anew.
    selling = belt;
    await pick("up-slot", slots.find((x) => x.type === "Belt").slot);
    await pick("up-resists", "keep");
    // With a must-have, so there's always something left when another affix is unticked.
    await app(`{const a=document.getElementById("up-affix"); a.value="maximum life"; a.dispatchEvent(new Event("input")); [...document.querySelectorAll("#up-suggest button")].find((b) => /^\\+?# to maximum Life/.test(b.textContent)).click()}`);
    totals.push(0, 0);
    await app(`document.getElementById("up-go").click()`);
    await sleep(500);
    s = await until(async () => { const x = await state(); return x.status !== "running" && x; }, "nothing found");
    await sleep(200);
    await shot("nothing.png");
    const ticks = () => app(`[...document.querySelectorAll(".up-picks input")].map((x) => x.checked)`);
    check("the best set is picked, with all of its affixes", (await app(`document.querySelector("input[name=up-set]").checked`)) && (await ticks()).length === s.sets[0].affixes.length && (await ticks()).every(Boolean));
    check("nothing found: says what to untick", /Untick/.test(await app(`document.getElementById("up-results").textContent`)), await app(`document.getElementById("up-results").textContent`));
    const refineOff = () => app(`document.getElementById("up-refine").disabled`);
    check("the same search can't be sent again", await refineOff());
    const special = s.sets[0].affixes.findIndex((a) => a.special && !a.required);
    const off = special >= 0 ? special : s.sets[0].affixes.findIndex((a) => !a.required);
    const offId = s.sets[0].affixes[off].name;
    const quiet = seen.length;
    await app(`document.querySelectorAll(".up-picks input")[${off}].click()`);
    check("unticking sends nothing yet", seen.length === quiet && !(await refineOff()));
    // Without this it's the search that just found nothing, which isn't sent twice.
    await app(`document.getElementById("up-price").value="9"`);
    const first20Refined = async () => {
      await app(`document.getElementById("up-refine").click()`);
      await sleep(300);
      const x = await until(async () => { const y = await state(); return (y.status !== "running" || y.results.length >= 20) && y; }, "refined");
      await app("window.api.stopUpgrades()");
      await until(async () => (await state()).status !== "running", "stopped");
      await sleep(200);
      return x;
    };
    s = await first20Refined();
    const names2 = (x) => [...x.search.asked.all, ...x.search.asked.any].map((a) => a.text);
    check("searches without it, and keeps the resistances", s.results.length === 20 && !JSON.stringify(bodies().at(-1)).includes("458438597") &&
      s.needs.filter((n) => /fire|cold|lightning/.test(n.id)).every((n) => all(bodies().at(-1)).find((f) => f.id === n.id)?.value.min >= n.min), `without ${offId}: ${names2(s).join(", ")}`);
    check("the affix stays unticked", (await ticks())[off] === false && (await app(`document.querySelectorAll(".up-card").length`)) > 0);
    check("shows what was searched for", (await app(`document.getElementById("up-asked").textContent`)).includes(names2(s)[0]));
    await shot("refined.png");
    await app(`{const p=document.getElementById("up-price"); p.value="7"; p.dispatchEvent(new Event("input"));}`);
    check("another price can be searched with the same affixes", !(await refineOff()));
    if (s.sets.length > 1) {
      await app(`document.querySelectorAll("input[name=up-set]")[1].click()`);
      s = await first20Refined();
      check("another set can be searched, with the new price", s.choice.set === 1 && seen.filter((r) => r.kind === "search").at(-1).body.query.filters.trade_filters.filters.price.max === 7);
      await shot("second-set.png");
    }
    // The site takes fewer filters than it used to.
    await app(`{const p=document.getElementById("up-price"); p.value="8"; p.dispatchEvent(new Event("input"));}`);
    const full = bodies().length;
    refuse = true;
    s = await first20Refined();
    const [big, small] = bodies().slice(full);
    check("too complex: tries again with fewer filters", !s.message.includes("complex") && s.results.length === 20 && bodies().length === full + 2 && all(small).length < all(big).length, `${all(big)?.length} -> ${all(small)?.length} ${s.message}`);
    check("never over the limits", over === 0);
  }
} catch (err) {
  check("test run", false, err.stack);
}
if (child) try { execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" }); } catch { /* already gone */ }
server.close();
console.log(failed ? `\n${failed} failed` : "\nall passed", "\nscreenshots in", out);
process.exit(failed ? 1 : 0);
