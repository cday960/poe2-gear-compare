"use strict";

browser.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "compare") return callPaired("/compare", { itemText: msg.itemText });
  if (msg?.type === "setup") return browser.runtime.openOptionsPage();
});

browser.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === "install") void browser.runtime.openOptionsPage();
});
