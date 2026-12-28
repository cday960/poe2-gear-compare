// Drives a throwaway, headless Chrome for run.mjs. Host lookups are switched off, so nothing
// but this PC can be reached; the trade pages are mock ones.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const CHROME = process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";

/** DevTools over a pipe: Chrome only loads an addon for a test this way. */
function connectPipe(child) {
  let id = 0, rest = Buffer.alloc(0);
  const waiting = new Map(), handlers = [];
  child.stdio[4].on("data", (chunk) => {
    rest = Buffer.concat([rest, chunk]);
    for (let end; (end = rest.indexOf(0)) >= 0; rest = rest.subarray(end + 1)) {
      const m = JSON.parse(rest.subarray(0, end).toString());
      const w = waiting.get(m.id);
      if (!w) { handlers.forEach((h) => h(m)); continue; }
      waiting.delete(m.id);
      m.error ? w[1](new Error(m.error.message)) : w[0](m.result);
    }
  });
  child.stdio[3].on("error", () => {});
  child.stdio[4].on("error", () => {});
  return {
    on: (h) => handlers.push(h),
    send: (method, params = {}, sessionId) => new Promise((res, rej) => {
      waiting.set(++id, [res, rej]);
      child.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + "\0");
    }),
  };
}

export async function startChrome({ out, addon, pages, pageFor, outside, children, check }) {
  const child = spawn(CHROME, [
    "--headless=new", `--user-data-dir=${join(out, "chrome")}`, "--no-first-run", "--no-default-browser-check",
    "--remote-debugging-pipe", "--enable-unsafe-extension-debugging", "--window-size=1400,1500",
    "--disable-background-networking", "--disable-component-update", "--disable-sync",
    "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
  ], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  children.push(child);
  const cdp = connectPipe(child);
  console.log("  browser:", (await cdp.send("Browser.getVersion")).product);

  const { id } = await cdp.send("Extensions.loadUnpacked", { path: addon });
  const { key } = JSON.parse(readFileSync(join(addon, "manifest.json"), "utf8"));
  const expected = createHash("sha256").update(Buffer.from(key, "base64")).digest("hex").slice(0, 32)
    .replace(/./g, (c) => String.fromCharCode(97 + parseInt(c, 16)));
  check("the addon has its fixed id", id === expected, id);

  const sessions = new Map();
  const attach = async (targetId) => {
    if (!sessions.has(targetId)) {
      sessions.set(targetId, (await cdp.send("Target.attachToTarget", { targetId, flatten: true })).sessionId);
    }
    return sessions.get(targetId);
  };
  cdp.on((m) => {
    if (m.method !== "Fetch.requestPaused") return;
    const { requestId, request } = m.params;
    const isPage = pages.includes(request.url);
    if (!isPage) outside.push(request.url);
    void cdp.send("Fetch.fulfillRequest", {
      requestId, responseCode: isPage ? 200 : 404,
      responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }],
      body: Buffer.from(isPage ? pageFor(request.url) : "").toString("base64"),
    }, m.sessionId).catch(() => {});
  });

  const evalIn = async (targetId, expression) => {
    const r = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true }, await attach(targetId));
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  return {
    contexts: async () => (await cdp.send("Target.getTargets")).targetInfos.filter((t) => t.type === "page").map((t) => ({ context: t.targetId, url: t.url })),
    evalIn,
    shot: async (targetId, name) => {
      await cdp.send("Target.activateTarget", { targetId }); // a tab in the background isn't drawn
      const session = await attach(targetId);
      const { data } = await cdp.send("Page.captureScreenshot", { captureBeyondViewport: true }, session);
      writeFileSync(join(out, name), Buffer.from(data, "base64"));
    },
    openTab: async (url) => {
      const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
      const session = await attach(targetId);
      await cdp.send("Fetch.enable", {}, session);
      const { errorText } = await cdp.send("Page.navigate", { url }, session);
      if (errorText) throw new Error(errorText);
      return targetId;
    },
    /** Chrome does this to an idle addon after 30 s. */
    stopBackground: async () => {
      const running = async () => (await cdp.send("Target.getTargets")).targetInfos.find((t) => t.type === "service_worker" && t.url.includes(id));
      const worker = await running();
      if (worker) await cdp.send("Target.closeTarget", { targetId: worker.targetId });
      for (let i = 0; i < 20 && (await running()); i++) await new Promise((r) => setTimeout(r, 100));
      return !!worker && !(await running());
    },
    close: () => cdp.send("Browser.close"),
  };
}
