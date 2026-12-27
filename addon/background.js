"use strict";

browser.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "compare") return callPaired("/compare", { itemText: msg.itemText });
  if (msg?.type === "setup") return browser.runtime.openOptionsPage();
});

browser.runtime.onInstalled.addListener(async ({ reason }) => {
  // Firefox doesn't grant sites added by an update, so the setup page has to ask for them.
  const origins = browser.runtime.getManifest().host_permissions;
  if (reason === "install" || !(await browser.permissions.contains({ origins }))) {
    await browser.runtime.openOptionsPage();
  }
});
