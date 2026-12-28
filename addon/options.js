"use strict";

const status = document.getElementById("status");
const code = document.getElementById("code");
const allow = document.getElementById("allow");
const origins = browser.runtime.getManifest().host_permissions;
let granted = false;

function show(text, cls = "") {
  status.textContent = text;
  status.className = cls;
}

async function check() {
  granted = await browser.permissions.contains({ origins });
  allow.hidden = granted;
  if (!granted) return show("The browser hasn't given the addon access to every trade site yet.", "bad");
  const r = await callPaired("/status");
  if (r.ok) show("Connected and paired. You're all set.", "ok");
  else show(r.error, "bad");
}

/** Must be the first await after a click: browsers only allow the prompt directly from one. */
async function askAccess() {
  try {
    granted ||= await browser.permissions.request({ origins });
  } catch (err) {
    show(`The browser couldn't ask for access: ${err.message}`, "bad");
    return false;
  }
  if (!granted) show("The addon needs that access to work.", "bad");
  return granted;
}

allow.addEventListener("click", async () => {
  if (await askAccess()) await check();
});

document.getElementById("pair").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!(await askAccess())) return;
  const r = await callApp("/pair", { code: code.value.trim() });
  if (!r.ok) return show(r.error, "bad");
  await browser.storage.local.set({ token: r.token });
  code.value = "";
  await check();
});

void check();
