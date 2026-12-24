"use strict";

const status = document.getElementById("status");
const code = document.getElementById("code");
const origins = browser.runtime.getManifest().host_permissions;
let granted = false;

function show(text, cls = "") {
  status.textContent = text;
  status.className = cls;
}

async function check() {
  granted = await browser.permissions.contains({ origins });
  if (!granted) {
    return show("Firefox hasn't given the addon access yet. It will ask when you click Pair.", "bad");
  }
  const r = await callPaired("/status");
  if (r.ok) show("Connected and paired. You're all set.", "ok");
  else show(r.error, "bad");
}

document.getElementById("pair").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    // Must be the first await: Firefox only allows this prompt directly from a click.
    granted ||= await browser.permissions.request({ origins });
  } catch (err) {
    return show(`Firefox couldn't ask for access: ${err.message}`, "bad");
  }
  if (!granted) return show("The addon needs that access to work.", "bad");
  const r = await callApp("/pair", { code: code.value.trim() });
  if (!r.ok) return show(r.error, "bad");
  await browser.storage.local.set({ token: r.token });
  code.value = "";
  await check();
});

void check();
