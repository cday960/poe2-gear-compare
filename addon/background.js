"use strict";

// Firefox loads app-client.js from the manifest; Chrome starts only this file.
if (typeof importScripts === "function") importScripts("app-client.js");

// Answers through sendResponse: not every Chrome version accepts a returned promise.
browser.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "compare") {
    callPaired("/compare", { itemText: msg.itemText }).then(sendResponse, (err) =>
      sendResponse({ ok: false, code: "error", error: `The addon hit a problem: ${err.message}` }),
    );
    return true; // the answer comes later
  }
  if (msg?.type === "setup") void browser.runtime.openOptionsPage();
});

browser.runtime.onInstalled.addListener(async ({ reason }) => {
  // Firefox doesn't grant sites added by an update, so the setup page has to ask for them.
  const origins = browser.runtime.getManifest().host_permissions;
  if (reason === "install" || !(await browser.permissions.contains({ origins }))) {
    await browser.runtime.openOptionsPage();
  }
});
