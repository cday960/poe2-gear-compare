// End-to-end check of the stash list: the real app reads saved pictures of stash tabs, with prices from a
// mock of the currency exchange file on this PC. No windows, and nothing contacts GGG.
//   node tools/stash-test/run.mjs [output-dir]      (app built; needs ffmpeg)
// The pictures aren't in the repository. STASH_SHOTS: folder with <tab>.png of a 1440 high game window and
// truth.json: { "<tab>": { tab, dx, counts: [per slot] } }, dx = pixels missing at the left of the picture.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { constants, setPriority, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

setPriority(constants.priority.PRIORITY_BELOW_NORMAL);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const shots = resolve(process.env.STASH_SHOTS ?? join(root, "stash-screenshots"));
if (!existsSync(join(shots, "truth.json"))) {
  console.log("SKIP no pictures of stash tabs in", shots);
  process.exit(0);
}
const out = resolve(process.argv[2] ?? join(tmpdir(), "poe2-stash-test"));
const port = Number(process.env.TEST_PORT) || 9349;
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "app"), { recursive: true });
let failed = 0;
const check = (name, ok, extra = "") => { console.log(ok ? "PASS" : "FAIL", name, ok ? "" : extra); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 60_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) { try { const v = await fn(); if (v) return v; } catch { /* not yet */ } }
  throw new Error(`timed out: ${what}`);
}

const truth = JSON.parse(readFileSync(join(shots, "truth.json"), "utf8"));
const layouts = JSON.parse(readFileSync(join(root, "app", "src", "main", "stash", "layouts.json"), "utf8"));
const files = readdirSync(shots).filter((f) => /\.png$/i.test(f));
/** The game's window at another height, with what's missing at the left put back. */
function prepare(folder, height, tabs = Object.keys(truth)) {
  mkdirSync(folder);
  for (const name of tabs) {
    const file = files.find((f) => f.toLowerCase() === `${name}.png`);
    execFileSync("ffmpeg", ["-v", "error", "-i", join(shots, file), "-vf", `crop=1000:1440:0:0,pad=1010:1440:${truth[name].dx}:0,crop=1000:1440:0:0,scale=${Math.round((1000 * height) / 1440)}:${height}:flags=area`, "-frames:v", "1", join(folder, `${name}.png`)]);
  }
}

// --- the exchange: 1 divine = 100 exalted = 20 chaos
const id = (x) => `Metadata/Items/Currency/${x}`;
const [DIV, EX, CHAOS] = ["CurrencyModValues", "CurrencyAddModToRare", "CurrencyRerollRare"].map(id);
const nameOf = Object.fromEntries(layouts.flatMap((l) => l.slots.filter((s) => s.id).map((s) => [s.name, s.id])));
let league = "";
const market = (a, b, va, vb, low, high) => ({ league, market_pair: [a, b], volume_traded: { [a]: va, [b]: vb }, lowest_ratio: low ?? { [a]: va, [b]: vb }, highest_ratio: high ?? { [a]: va, [b]: vb } });
const UNTRADED = nameOf["Greater Iron Rune"], RARE = nameOf["Orb of Annulment"], TWICE = nameOf["Vaal Orb"];
let requests = 0, broken = false;
const server = createServer((req, res) => {
  if (!req.url.startsWith("/api/currency-exchange/poe2/")) return res.writeHead(404).end();
  requests++;
  if (broken) return res.writeHead(500).end();
  const plain = [...new Set(Object.values(nameOf))].filter((x) => ![DIV, EX, CHAOS, UNTRADED, RARE, TWICE].includes(x));
  res.end(JSON.stringify({ markets: [
    // One silly trade: the lowest and highest are far apart, the average isn't.
    market(DIV, EX, 1000, 100_000, { [DIV]: 1, [EX]: 4 }, { [DIV]: 1, [EX]: 101 }),
    market(CHAOS, EX, 1000, 5000),
    market(RARE, DIV, 4, 2),
    // Little traded for divine at a silly price, a lot for exalted.
    market(TWICE, DIV, 1, 1), market(EX, TWICE, 2000, 1000),
    ...plain.map((x) => market(x, EX, 500, 250)),
    { ...market(UNTRADED, DIV, 9, 9), league: "Another" },
  ] }));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));

const cache = process.env.TEST_CHARACTER ?? join(process.env.APPDATA, "Path of Building Community (PoE2)", "poe_api_response.json");
league = JSON.parse(readFileSync(cache, "utf8")).character?.league ?? JSON.parse(readFileSync(cache, "utf8")).league;
writeFileSync(join(out, "app", "settings.json"), JSON.stringify({ pobCachePath: cache, hotkey: { key: "F9", ctrl: true, shift: true, alt: true } }));

let child;
async function start(folder) {
  child = spawn(join(root, "app", "node_modules", "electron", "dist", "electron.exe"), [".", `--user-data-dir=${join(out, "app")}`, "--background", "--settings", ...(folder ? ["--test-stash", folder] : []), `--remote-debugging-port=${port}`],
    { cwd: join(root, "app"), stdio: "ignore", env: { ...process.env, TRADE_MOCK_HOST: `http://127.0.0.1:${server.address().port}` } });
  const page = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => /settings\.html/.test(t.url)), "settings window");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let n = 0; const waiting = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); waiting.get(m.id)?.(m); };
  const cdp = (method, params = {}) => new Promise((r) => { waiting.set(++n, r); ws.send(JSON.stringify({ id: n, method, params })); });
  const app = async (expression) => { const r = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? expression); return r.result.result.value; };
  const shot = async (name) => { const m = await app("({w:innerWidth,h:document.documentElement.scrollHeight})"); writeFileSync(join(out, name), Buffer.from((await cdp("Page.captureScreenshot", { captureBeyondViewport: true, clip: { x: 0, y: 0, width: m.w, height: Math.min(m.h, 2400), scale: 1 } })).result.data, "base64")); };
  await until(() => app(`!!document.body.dataset.ready && window.api.stashState().then((s) => !!s.league)`), "a league");
  await app(`document.getElementById("tab-stash").click()`);
  return { app, shot };
}
async function stop() {
  const gone = new Promise((r) => child.once("exit", r));
  child.kill();
  await gone;
  child = undefined;
}

/** Everything read, against what's really there. */
function compare(state, height) {
  let right = 0, unsure = 0;
  const wrong = [];
  for (const [name, t] of Object.entries(truth)) {
    const layout = layouts.find((l) => l.tab === t.tab), found = state.tabs.find((x) => x.tab === t.tab);
    if (!found) { wrong.push(`${name}: not recognised`); continue; }
    const counts = new Map(found.items.map((i) => [i.id, i]));
    let others = 0;
    layout.slots.forEach((s, i) => {
      const want = t.counts[i] || 0;
      if (!s.id) { if (want) others++; return; }
      const got = counts.get(s.id);
      if ((got?.count ?? 0) === want) { if (want) right++; } else wrong.push(`${s.name}: ${got?.count}, really ${want}`);
      if (got && !got.sure) unsure++;
    });
    if (others !== found.others || found.covered) wrong.push(`${name}: ${found.others} others, really ${others}; ${found.covered} covered`);
  }
  check(`${height}: every tab, item and number is right (${right} numbers, ${unsure} marked to check)`, !wrong.length && right > 100, wrong.slice(0, 8).join(" | "));
}

try {
  prepare(join(out, "1440"), 1440);
  prepare(join(out, "1080"), 1080);
  // Not a stash tab.
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=0x202428:s=1000x1440", "-frames:v", "1", join(out, "1440", "zz-nothing.png")]);
  let { app, shot } = await start(join(out, "1440"));
  const state = () => app("window.api.stashState()");
  const log = () => readFileSync(join(out, "app", "debug.log"), "utf8");
  await until(() => /no tab recognised/.test(log()), "all pictures read");
  await sleep(500);
  let s = await state();
  compare(s, 1440);
  check("a picture without a stash tab adds nothing", s.tabs.length === Object.keys(truth).length, s.tabs.length);
  check("and is kept, to find out why", existsSync(join(out, "app", "stash-last.png")));
  check("one request per hour of prices", requests === 3, requests);

  check("Stash is the first tab and opens by itself", await app(`document.querySelector(".tabs button").id === "tab-stash" && [...document.querySelectorAll(".tabs button")].map((b) => b.textContent).join()`) === "Stash,Find upgrades,Price check,Settings");
  const top = await until(() => app(`document.getElementById("top-rates").textContent`), "the rates at the top");
  check("the top shows what a divine and a chaos are worth", top === "1d = 100ex = 20c1c = 5ex", top);
  check("and stays in view", await app(`(() => { window.scrollTo(0, 5000); const y = document.querySelector(".top").getBoundingClientRect().top; window.scrollTo(0, 0); return y; })()`) === 0);
  const near = (a, b) => Math.abs(a - b) < b * 1e-6;
  check("rates come from everything traded, not the extremes", near(s.worths.exalted, 0.01) && near(s.worths.chaos, 0.05), JSON.stringify(s.worths));
  check("a price comes from the biggest market", near(s.prices[TWICE].worth, 0.02), JSON.stringify(s.prices[TWICE]));
  check("another league's prices aren't used", !s.prices[UNTRADED]);

  const rows = () => app(`[...document.querySelectorAll("#st-list .st-line")].map((r) => ({ name: r.children[0].firstChild.textContent, rare: !!r.querySelector(".pc-badge"), count: r.querySelector("input").value, doubt: r.querySelector("input").classList.contains("doubt"), each: r.children[2].textContent, total: r.children[3].textContent }))`);
  const show = (tab) => app(`(() => { const v = document.getElementById("st-view"); v.value = ${JSON.stringify(tab)}; v.dispatchEvent(new Event("change")); })()`);
  const inTab = (tab) => s.tabs.find((t) => t.tab === tab).items;
  const newest = [...s.tabs].sort((a, b) => b.at - a.at)[0];
  check("it shows the tab scanned last", (await app(`document.getElementById("st-view").value`)) === newest.tab, newest.tab);
  await show("currency");
  await shot("0-one-tab.png");
  check("a tab shows every item in it, with a price", (await rows()).length === inTab("currency").length && (await rows()).every((x) => x.each && x.total), (await rows()).length);
  await show("");
  await app(`(() => { const b = document.getElementById("st-below"); b.value = "1"; b.dispatchEvent(new Event("change")); })()`);
  let r = await rows();
  const of = (name) => r.find((x) => x.name === name);
  const have = (name) => s.tabs.flatMap((t) => t.items).find((i) => i.name === name)?.count;
  check("the list shows amount and value", of("Divine Orb")?.total === `${have("Divine Orb")}d` && of("Divine Orb").each === "1d", JSON.stringify(of("Divine Orb")));
  check("the most valuable is first", r[0].name === "Divine Orb" || parseFloat(r[0].total) >= have("Divine Orb"), JSON.stringify(r[0]));
  check("cheap ones are hidden", r.length > 20 && r.length < s.tabs.flatMap((t) => t.items).length && !!(await app(`document.getElementById("st-hidden").textContent`)));
  await shot("1-list.png");
  await app(`(() => { const b = document.getElementById("st-below"); b.value = "0"; b.dispatchEvent(new Event("change")); })()`);
  r = await rows();
  check("0 shows everything", r.length === s.tabs.flatMap((t) => t.items).length, r.length);
  check("cheap ones read like in the game", of("Scroll of Wisdom")?.each === "2 for 1ex", JSON.stringify(of("Scroll of Wisdom")));
  check("few trades are marked", have("Orb of Annulment") ? of("Orb of Annulment").rare : !r.some((x) => x.rare));

  const set = (name, value) => app(`(() => { const row = [...document.querySelectorAll("#st-list .st-line")].find((r) => r.children[0].firstChild.textContent === ${JSON.stringify(name)}); const i = row.querySelector("input"); i.focus(); i.value = ${JSON.stringify(value)}; i.dispatchEvent(new Event("change")); i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" })); })()`);
  await set("Divine Orb", "700");
  await sleep(300);
  r = await rows();
  check("a corrected number counts", of("Divine Orb")?.total === "700d" && r[0].name === "Divine Orb", JSON.stringify(of("Divine Orb")));
  const doubt = r.find((x) => x.doubt);
  if (doubt) {
    await set(doubt.name, doubt.count);
    await sleep(300);
    r = await rows();
    check("Enter confirms a number that was marked", !of(doubt.name).doubt, JSON.stringify(of(doubt.name)));
  }
  await app(`[...document.querySelectorAll("#st-tabs .st-tab")].find((t) => t.firstChild.textContent === "Delirium").querySelector("button").click()`);
  await sleep(300);
  check("a tab can be removed", !(await state()).tabs.some((t) => t.tab === "delirium"));
  await stop();

  // Again without prices, then at another size.
  broken = true;
  ({ app, shot } = await start());
  await until(() => requests >= 4, "prices asked for");
  await sleep(500);
  s = await state();
  check("the list is still there after a restart", s.tabs.length === Object.keys(truth).length - 1 && s.tabs.flatMap((t) => t.items).find((i) => i.name === "Divine Orb").count === 700);
  await app(`(() => { const v = document.getElementById("st-view"); v.value = ""; v.dispatchEvent(new Event("change")); })()`);
  check("without prices it says so and shows what's there", /No prices/.test(await app(`document.getElementById("st-status").textContent`)) && (await rows()).length > 100);
  await shot("2-no-prices.png");
  await stop();
  broken = false;
  rmSync(join(out, "app", "debug.log"), { force: true });
  ({ app, shot } = await start(join(out, "1080")));
  await until(async () => (await state()).tabs.length === Object.keys(truth).length && (log().match(/stash: read/g) ?? []).length === Object.keys(truth).length, "the smaller pictures");
  compare(await state(), 1080);
} catch (err) {
  console.log("FAIL", err.stack);
  failed++;
} finally {
  if (child) child.kill();
  server.close();
}
console.log(failed ? `${failed} FAILED` : "all passed", out);
process.exit(failed ? 1 : 0);
