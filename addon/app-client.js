// Talks to the PoE2 Gear Compare desktop app. Only the background script and the setup page
// load this: the pairing token never reaches the trade page.
"use strict";

// Chrome's name for the same API.
globalThis.browser ??= chrome;

const APP_URL = "http://127.0.0.1:47821";

async function callApp(path, body = {}, token) {
  let res;
  try {
    res = await fetch(APP_URL + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
      // Chrome stops a background script that waits 30 s for an answer.
      signal: AbortSignal.timeout(28_000),
    });
  } catch (err) {
    if (err.name === "TimeoutError") return { ok: false, code: "timeout", error: "The app took too long to answer." };
    return {
      ok: false,
      code: "offline",
      error: "Can't reach the PoE2 Gear Compare app. Start it, and check that the trade site addon is switched on in its Settings.",
    };
  }
  try {
    return await res.json();
  } catch {
    return { ok: false, code: "error", error: "The app sent an unexpected answer." };
  }
}

async function callPaired(path, body) {
  const { token } = await browser.storage.local.get("token");
  if (!token) return { ok: false, code: "not-paired", error: "This browser isn't paired with the app yet." };
  return callApp(path, body, token);
}
