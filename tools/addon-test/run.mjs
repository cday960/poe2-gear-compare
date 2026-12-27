// End-to-end check of the Firefox addon: real app + real Firefox (throwaway profiles),
// with a mock results page served at the trade site's address. Nothing contacts GGG.
// Usage (app built, port 47821 free): node tools/addon-test/run.mjs [output-dir]
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..");
const out = resolve(process.argv[2] ?? join(tmpdir(), "poe2-addon-test"));
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "app"), { recursive: true });
mkdirSync(join(out, "firefox"), { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TRADE = "https://www.pathofexile.com/trade2/search/poe2/Test";
const TRADE_NEW = "https://pathofexile2.com/trade/search/poe2/Test";
const children = [];
let failed = 0;
const check = (name, ok, extra = "") => { console.log(ok ? "PASS" : "FAIL", name, extra); if (!ok) failed++; };

async function until(fn, what, ms = 12000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
    await sleep(250);
  }
  throw new Error(`timed out: ${what} ${last?.message ?? ""}`);
}
async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("no socket")); });
  let id = 0; const waiting = new Map(); const handlers = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (waiting.has(m.id)) { const [res, rej] = waiting.get(m.id); waiting.delete(m.id);
      m.error ? rej(new Error(`${JSON.stringify(m.error)} ${m.message ?? ""}`)) : res(m.result); }
    else handlers.forEach((h) => h(m));
  };
  return { on: (h) => handlers.push(h), send: (method, params = {}) => new Promise((res, rej) => { waiting.set(++id, [res, rej]); ws.send(JSON.stringify({ id, method, params })); }) };
}

try {
  // --- app
  const electron = join(root, "app", "node_modules", "electron", "dist", "electron.exe");
  writeFileSync(join(out, "app", "settings.json"), "{}");
  children.push(spawn(electron, [".", `--user-data-dir=${join(out, "app")}`, "--settings", "--remote-debugging-port=9333"], { cwd: join(root, "app"), stdio: "ignore" }));
  const page = await until(async () => (await (await fetch("http://127.0.0.1:9333/json")).json()).find((t) => /settings\.html/.test(t.url)), "settings window");
  const cdp = await connect(page.webSocketDebuggerUrl);
  const app = async (js) => { const r = await cdp.send("Runtime.evaluate", { expression: js, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description); return r.result.value; };
  await until(() => app(`!!(document.getElementById("addon-on") && document.querySelector("#skills input"))`), "character loaded");
  const post = (path, headers = {}, body = "{}") => fetch(`http://127.0.0.1:47821${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body });
  check("connection is off by default", await post("/status").then(() => false, () => true));
  await app(`document.getElementById("addon-on").click()`);
  await until(() => app(`!document.getElementById("addon-pair").disabled`), "server on");

  // --- it must refuse everyone but a paired extension
  const ext = "moz-extension://00000000-0000-0000-0000-000000000000";
  check("web page origin refused", (await post("/pair", { Origin: "https://www.pathofexile.com" })).status === 403);
  check("no origin refused", (await post("/status")).status === 403);
  check("unpaired extension refused", (await post("/compare", { Origin: ext, Authorization: "Bearer nope" })).status === 401);
  check("pairing without a code refused", (await (await post("/pair", { Origin: ext }, `{"code":"000000"}`)).json()).code === "no-code");

  // --- firefox
  children.push(spawn("C:/Program Files/Mozilla Firefox/firefox.exe", ["--headless", "--no-remote", "--profile", join(out, "firefox"), "--remote-debugging-port", "9334", "--width", "1400", "--height", "1500"], {
    stdio: "ignore",
    // Lets the test script the addon's own setup page. Only for this throwaway Firefox.
    env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" },
  }));
  const ff = await until(() => connect("ws://127.0.0.1:9334/session"), "firefox");
  await ff.send("session.new", { capabilities: {} });
  await ff.send("session.subscribe", { events: ["network.beforeRequestSent", "browsingContext.contextCreated"] });
  const outside = [];
  ff.on((m) => {
    if (m.method !== "network.beforeRequestSent" || !m.params.isBlocked) return;
    const { request, url } = m.params.request;
    const isPage = url === TRADE || url === TRADE_NEW;
    // The second site's rows go without data-id, which the addon must not depend on there.
    const html = isPage ? readFileSync(join(here, "results.html"), "utf8") : "";
    if (!isPage) outside.push(url);
    void ff.send("network.provideResponse", { request, statusCode: isPage ? 200 : 404, reasonPhrase: "OK",
      headers: [{ name: "Content-Type", value: { type: "string", value: "text/html; charset=utf-8" } }],
      body: { type: "string", value: url === TRADE_NEW ? html.replaceAll("data-id=", "data-test=") : html } }).catch(() => {});
  });
  await ff.send("network.addIntercept", { phases: ["beforeRequestSent"], urlPatterns: [{ type: "pattern", hostname: "www.pathofexile.com" }, { type: "pattern", hostname: "pathofexile2.com" }] });
  await ff.send("webExtension.install", { extensionData: { type: "path", path: join(root, "addon") } });

  const contexts = async () => (await ff.send("browsingContext.getTree")).contexts;
  const evalIn = async (context, js) => { const r = await ff.send("script.evaluate", { expression: js, target: { context }, awaitPromise: true, userActivation: true }); if (r.type === "exception") throw new Error(r.exceptionDetails.text); return r.result.value; };
  const shot = async (context, name) => writeFileSync(join(out, name), Buffer.from((await ff.send("browsingContext.captureScreenshot", { context, origin: "document" })).data, "base64"));

  const setup = await until(async () => (await contexts()).find((c) => /^moz-extension:.*options\.html/.test(c.url)), "setup page opens on install");
  check("setup page opens on install", true);

  const trade = (await ff.send("browsingContext.create", { type: "tab" })).context;
  await ff.send("browsingContext.navigate", { context: trade, url: TRADE, wait: "complete" });
  await until(() => evalIn(trade, `document.querySelectorAll(".pgc-compare").length === 4`), "4 buttons");
  check("one button per listing, including late ones", true);
  check("button sits beside Teleport", await evalIn(trade, `document.querySelector("[data-id=new] .direct-btn").nextElementSibling.matches(".pgc-compare")`));
  const click = (id) => evalIn(trade, `document.querySelector("[data-id=${id}] .pgc-compare").click()`);
  const panel = (id) => evalIn(trade, `document.querySelector("[data-id=${id}] .pgc-panel")?.innerText ?? ""`);
  const result = async (id) => { await click(id); return until(async () => { const t = await panel(id); return t && !t.startsWith("Comparing") && t; }, `result ${id}`); };

  const before = await result("new");
  check("unpaired click explains itself", /isn't paired/.test(before), JSON.stringify(before));
  await click("new");

  // --- pair through both UIs
  await app(`document.getElementById("addon-pair").click()`);
  const code = await until(() => app(`document.getElementById("addon-code").textContent`), "code shown");
  // Firefox doesn't allow simulated mouse/keyboard input on extension pages, so submit by script.
  const type = (c) => evalIn(setup.context, `document.getElementById("code").value = "${c}"; document.querySelector("#pair button").click()`);
  const status = () => evalIn(setup.context, `document.getElementById("status").textContent`);
  await type(code === "111111" ? "222222" : "111111");
  check("wrong code refused", await until(async () => /doesn't match/.test(await status()), "wrong code").then(() => true, () => false), await status());
  await type(code);
  check("pairs with the right code", await until(async () => /all set/.test(await status()), "paired", 8000).then(() => true, () => false), await status());
  check("code is single-use", (await app(`document.getElementById("addon-code").textContent`)) === "");
  check("paired token stored only as a hash", /"tokenHash"/.test(readFileSync(join(out, "app", "addon-pairings.json"), "utf8")));

  const a = await result("new");
  const b = await result("old");
  const c = await result("late");
  console.log(`\n${a}\n`);
  check("result names both ring slots", /Ring 1/.test(a) && /Ring 2/.test(a));
  check("both page layouts give the same answer", a === b);
  check("a magic listing works too", /imported in PoB2/.test(c), c.slice(0, 80));
  const text = await evalIn(trade, `${readFileSync(join(root, "addon", "listing.js"), "utf8")}; readListing(document.querySelector("[data-id=armour]"))`);
  check("runes, quality, sockets etc. read correctly", text === readFileSync(join(here, "armour.txt"), "utf8").trim(), text);
  check("that item compares too", /Helmet/.test(await result("armour")));

  const trade2 = (await ff.send("browsingContext.create", { type: "tab" })).context;
  await ff.send("browsingContext.navigate", { context: trade2, url: TRADE_NEW, wait: "complete" });
  const onNew = (rest) => `document.querySelector("[data-test=new] ${rest}`;
  await until(() => evalIn(trade2, onNew(`.pgc-compare")?.click() ?? !!document.querySelector(".pgc-panel")`)), "button on pathofexile2.com").catch(() => {});
  const n = await until(async () => { const t = await evalIn(trade2, onNew(`.pgc-panel")?.innerText ?? ""`)); return t && !t.startsWith("Comparing") && t; }, "result on pathofexile2.com").catch((e) => e.message);
  check("pathofexile2.com/trade gives the same answer", n === a, n === a ? "" : n);
  await shot(trade2, "trade-poe2.png");
  await shot(trade, "trade.png");
  await shot(setup.context, "setup.png");
  await click("new");
  check("second click closes it", (await panel("new")) === "");

  await app(`document.getElementById("addon-unpair").click()`);
  await sleep(300);
  check("unpairing cuts the addon off", /isn't paired/.test(await result("new")));
  await click("new");
  await app(`document.getElementById("addon-on").click()`);
  await sleep(300);
  check("switched off: says it can't reach the app", /Can't reach/.test(await result("new")));
  check("no extra requests to the trade site", outside.filter((u) => !/favicon/.test(u)).length === 0, outside.join(" "));
  void ff.send("browser.close").catch(() => {});
  await sleep(1500);
} catch (err) {
  check("test run", false, err.stack);
} finally {
  for (const c of children) if (c.exitCode === null) spawn("taskkill", ["/PID", String(c.pid), "/T", "/F"], { stdio: "ignore" });
  await sleep(1000);
}
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
