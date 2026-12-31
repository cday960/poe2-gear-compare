// Checks the trade site client: it must never go over a rate limit. No network access.
//   node tools/upgrade-test/limits.mjs
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { constants, setPriority, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Whatever you're doing (playing) goes first. Programs started from here inherit this.
setPriority(constants.priority.PRIORITY_BELOW_NORMAL);

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const { buildSync } = createRequire(join(root, "app", "package.json"))("esbuild");
const dir = mkdtempSync(join(tmpdir(), "trade-test-"));
const load = async (name) => {
  buildSync({ entryPoints: [join(root, "app", "src", "main", "trade", `${name}.ts`)], bundle: true, format: "esm", platform: "node", outfile: join(dir, `${name}.mjs`) });
  return import(pathToFileURL(join(dir, `${name}.mjs`)));
};
let failed = 0;
const check = (name, ok, extra = "") => { console.log(ok ? "PASS" : "FAIL", name, extra); if (!ok) failed++; };

/** A site counting requests the strict way: every moving window, over everything from this address. */
function site(rules, clock) {
  const hits = [];
  const s = { over: 0, locked: 0, hits,
    request(ours = true) {
      const now = clock.t;
      if (now < s.locked) { if (ours) s.over++; return { status: 429, headers: s.headers(Math.ceil((s.locked - now) / 1000)) }; }
      hits.push(now);
      for (const [max, period, penalty] of rules) {
        if (hits.filter((t) => t > now - period * 1000).length > max) { s.locked = now + penalty * 1000; if (ours) s.over++; }
      }
      return { status: now < s.locked ? 429 : 200, headers: s.headers(Math.max(0, Math.ceil((s.locked - now) / 1000))) };
    },
    headers(locked) {
      const state = rules.map(([, period]) => `${hits.filter((t) => t > clock.t - period * 1000).length}:${period}:${locked}`).join(",");
      return new Headers({ "X-Rate-Limit-Policy": "trade-search-request-limit", "X-Rate-Limit-Rules": "Ip", "X-Rate-Limit-Ip": rules.map((r) => r.join(":")).join(","), "X-Rate-Limit-Ip-State": state, ...(locked ? { "Retry-After": String(locked) } : {}) });
    } };
  return s;
}

try {
  const [{ RateLimiter }, { TradeClient }] = await Promise.all([load("rate-limiter"), load("client")]);
  let seed = 5;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;

  for (const [name, rules, others] of [
    ["usual limits", [[5, 10, 60], [15, 60, 300], [30, 300, 1800]], 0],
    ["tight limits", [[2, 5, 60], [4, 60, 600]], 0],
    ["one request at a time", [[1, 10, 60]], 0],
    ["another tool searching too", [[5, 10, 60], [15, 60, 300], [30, 300, 1800]], 0.15],
    ["a six-hour limit as well", [[5, 10, 60], [15, 60, 300], [30, 300, 1800], [200, 21600, 3600]], 0],
  ]) {
    const clock = { t: 1_000_000_000 };
    const s = site(rules, clock);
    let saved;
    // Only the site's own rules here. Our own limit on everything together is checked below.
    const overall = { max: Infinity, period: 1 };
    let limiter = new RateLimiter({ now: () => clock.t, overall, save: (x) => (saved = JSON.stringify(x)) });
    const start = clock.t;
    for (let i = 0; i < 300; i++) {
      for (let w; (w = limiter.waitFor("search")) > 0; ) {
        clock.t += Math.min(w, 1000);
        if (random() < others / 10) s.request(false);
      }
      limiter.sent("search");
      clock.t += 50 + random() * 900; // on its way
      const r = s.request();
      clock.t += 50 + random() * 200;
      limiter.received("search", r.status, r.headers);
      if (i % 40 === 39) limiter = new RateLimiter({ now: () => clock.t, overall, saved: JSON.parse(saved), save: (x) => (saved = JSON.stringify(x)) }); // app restarted
    }
    check(`300 requests, ${name}: never over the limit`, s.over === 0, `${s.over} over, ${((clock.t - start) / 300_000).toFixed(1)} s each`);
  }

  // Requests from hours ago count for the long limit, but must not hold up the short ones.
  {
    const clock = { t: 100_000_000 };
    const s = site([[5, 10, 60], [15, 60, 300], [30, 300, 1800], [600, 21600, 3600]], clock);
    for (let i = 0; i < 59; i++) s.hits.push(clock.t - 7_200_000 - i * 20_000);
    const limiter = new RateLimiter({ now: () => clock.t });
    limiter.sent("search");
    const r = s.request();
    limiter.received("search", r.status, r.headers);
    // They're placed at the latest time they can have been made, so the safety margin still applies.
    check("old requests by others don't cause a long wait", limiter.waitFor("search") <= 2000, `${limiter.waitFor("search")} ms`);
  }

  // The site blocks an address after a burst of both kinds, without having named a limit.
  {
    const clock = { t: 900_000_000 };
    const limiter = new RateLimiter({ now: () => clock.t });
    const sent = [];
    const rules = (kind, state) => new Headers({ "X-Rate-Limit-Policy": `trade-${kind}-request-limit`, "X-Rate-Limit-Rules": "Ip", "X-Rate-Limit-Ip": "50:10:60,100:300:300", "X-Rate-Limit-Ip-State": state });
    for (let i = 0; i < 90; i++) {
      const kind = i % 2 ? "fetch" : "search";
      for (let w; (w = limiter.waitFor(kind)) > 0; ) clock.t += w;
      limiter.sent(kind);
      sent.push(clock.t);
      limiter.received(kind, 200, rules(kind, "1:10:0,1:300:0"));
    }
    const most = Math.max(...sent.map((t) => sent.filter((x) => x > t - 300_000 && x <= t).length));
    check("never more than 30 requests of both kinds in 5 minutes", most === 30 && sent[29] - sent[0] < 60_000, `${most}, the first 30 in ${(sent[29] - sent[0]) / 1000} s`);
    // The browser's requests, as the site counts them.
    const shared = new RateLimiter({ now: () => clock.t });
    shared.sent("search");
    shared.received("search", 200, rules("search", "1:10:0,31:300:0"));
    check("requests by the browser count too", shared.waitFor("fetch") > 2000, `${shared.waitFor("fetch") / 1000} s`);
  }

  // Told to wait: nothing goes out until then, also after a restart.
  {
    const clock = { t: 5_000_000 };
    let saved;
    const limiter = new RateLimiter({ now: () => clock.t, save: (x) => (saved = JSON.stringify(x)) });
    limiter.sent("search");
    limiter.received("search", 429, new Headers({ "Retry-After": "120" }));
    const again = new RateLimiter({ now: () => clock.t, saved: JSON.parse(saved) });
    check("Retry-After is respected, also after a restart", again.waitFor("search") >= 120_000 && again.waitFor("fetch") >= 120_000);
    limiter.received("search", 429, new Headers());
    check("429 without a time: a long break", limiter.blockedFor() >= 300_000, `${limiter.blockedFor() / 1000} s`);
    for (const bad of [null, "nonsense", { rules: {} }]) new RateLimiter({ saved: bad }).waitFor("search");
    check("a damaged history file doesn't break it", true);
  }

  // The client around it.
  const client = (reply) => {
    const calls = [];
    const limiter = new RateLimiter();
    const c = new TradeClient("http://test", limiter, async (url, init) => { calls.push([url, init]); return reply(url, init); });
    return { calls, search: (signal = new AbortController().signal) => c.search("A B", { q: 1 }, signal, () => {}).then((r) => r, (e) => e) };
  };
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });
  {
    const t = client(() => json({ id: "abc", total: 2, result: ["x", "y"] }));
    const r = await t.search();
    check("search works", r.id === "abc" && r.result.length === 2 && t.calls[0][0].endsWith("/api/trade2/search/poe2/A%20B"));
    check("no cookies or login are sent", t.calls[0][1].credentials === "omit" && !Object.keys(t.calls[0][1].headers).some((h) => /cookie|auth/i.test(h)));
  }
  for (const [name, reply, code] of [
    ["rate limited", () => new Response("", { status: 429, headers: { "Retry-After": "60" } }), "rate-limited"],
    ["Cloudflare check", () => new Response("<html>Just a moment...</html>", { status: 403 }), "blocked"],
    ["HTML instead of data", () => new Response("<html></html>", { status: 200 }), "blocked"],
  ]) {
    const t = client(reply);
    const first = await t.search();
    const second = await t.search();
    check(`${name}: stops, and the next search sends nothing`, first.code === code && second.code === "rate-limited" && t.calls.length === 1, first.message);
  }
  check("an error of the site's own is explained", /problem of its own/.test((await client(() => json({ error: { code: 1, message: "Internal error" } }, 500)).search()).message));
  {
    const t = client(() => json({ error: { code: 2, message: "Query is too complex" } }, 400));
    check("the site's own error is shown", /too complex/.test((await t.search()).message));
    await t.search();
    const stop = new AbortController();
    const waiting = t.search(stop.signal);
    setTimeout(() => stop.abort(), 100);
    check("stopping while waiting sends nothing", (await waiting).code === "stopped" && t.calls.length === 2);
  }
  // Several at once, against a site that counts and takes its time.
  {
    const rules = { fetch: [[12, 4, 10], [16, 12, 300], [50, 300, 300]], search: [[5, 10, 60], [15, 60, 300], [30, 300, 1800]] };
    const clock = { get t() { return Date.now(); } };
    const sites = { fetch: site(rules.fetch, clock), search: site(rules.search, clock) };
    let busy = 0, most = 0, sent = 0;
    const slow = async (url) => {
      const kind = url.includes("/fetch/") ? "fetch" : "search";
      sent++;
      most = Math.max(most, ++busy);
      const r = sites[kind].request();
      await new Promise((done) => setTimeout(done, 100 + random() * 300));
      busy--;
      r.headers.set("X-Rate-Limit-Policy", `trade-${kind}-request-limit`);
      return new Response(JSON.stringify(kind === "fetch" ? { result: [{ id: "x", item: {} }] } : { id: "q", total: 1, result: ["x"] }), { status: r.status, headers: r.headers });
    };
    const c = new TradeClient("http://test", new RateLimiter(), slow);
    const signal = new AbortController().signal;
    const begun = Date.now();
    await c.search("A", {}, signal, () => {});
    await Promise.all(Array.from({ length: 16 }, (_, i) => c.listings([String(i)], "q", signal, () => {})));
    const took = (Date.now() - begun) / 1000;
    check("16 loads at once: at most 3 on their way, never over the limits", most === 3 && sent === 17 && !sites.fetch.over && !sites.search.over, `${most} at once, ${took.toFixed(1)} s`);
    // A search that has to wait doesn't hold up listings.
    const order = [];
    const quick = new TradeClient("http://test", { blockedFor: () => 0, waitFor: (k) => (k === "search" && order.length < 1 ? 100 : 0), sent: (k) => order.push(k), received() {}, block() {} }, slow);
    await Promise.all([quick.search("A", {}, signal, () => {}), quick.listings(["1"], "q", signal, () => {})]);
    check("listings don't wait behind a search", order.join() === "fetch,search", order.join());
  }
  {
    let sent = 0;
    const c = new TradeClient("http://test", new RateLimiter(), async () => { sent++; await new Promise((done) => setTimeout(done, 100)); return new Response("", { status: 429, headers: { "Retry-After": "600" } }); });
    const replies = await Promise.all([1, 2, 3, 4, 5, 6].map((i) => c.listings([String(i)], "q", new AbortController().signal, () => {}).then(() => "ok", (e) => e.code)));
    check("told to wait during a burst: only what was already on its way was sent", sent <= 3 && replies.every((r) => r === "rate-limited"), `${sent} sent, ${replies}`);
  }

  // What's asked for when there's too much for sale. Each step has to find fewer items, never others.
  {
    const { levels, buildSearch } = await load("query");
    const stat = (id, min) => ({ id, text: id, min });
    const weights = ["a", "b", "c", "d", "e"].map((id, i) => ({ id, text: `${id} name`, gain: 0.05 - i / 100, weight: 0.5 - i / 10 }));
    const base = { sets: [], needs: [], limits: { str: 100, dex: 100, int: 100 }, level: 80, query: "weapon.twosword", weights };
    const req = { listing: "securable", rarity: "any", mustHave: [], attributes: "need" };
    const focus = (roll, any) => ({ roll, score: 1.1, core: [stat("a", 10 * roll)], any: any.map((id) => stat(id, 10 * roll)) });
    const counts = (plan, simple) => levels(plan).map((l) => buildSearch(plan, req, l, simple).query.stats.filter((g) => g.type === "count").map((g) => g.value.min).join("+"));
    const best = { ...base, focus: focus(1, ["b"]) };
    check("very good gear: narrows by other affixes", counts(best).join(" ") === "1 1+1 1+2", counts(best).join(" "));
    const last = buildSearch(best, req, levels(best).at(-1)).query.stats;
    check("those are other ones, at a decent roll", last.length === 3 && last[2].filters.map((f) => f.id).join("") === "cde" && last[2].filters.every((f) => f.value.min === 60), JSON.stringify(last[2]));
    check("but not unticked ones", !JSON.stringify(buildSearch({ ...best, off: ["c name"] }, req, { focus: best.focus, any: 1, more: 1 })).includes('"c"'));
    const weak = { ...base, focus: focus(0.6, ["b", "c", "d"]), strict: focus(0.8, ["b", "c", "d"]), top: focus(1, ["b", "c", "d"]) };
    check("weak gear: better rolls first, then more affixes", counts(weak).join(" ") === "1 1 2 2 3", counts(weak).join(" "));
    check("a search for one unique has nothing to narrow", levels({ ...base, weights: [] }).length === 1);
  }
} catch (err) {
  check("test run", false, err.stack);
}
rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
