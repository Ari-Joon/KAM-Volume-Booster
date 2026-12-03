/**
 * tools/smoke-test.mjs
 *
 * Loads the extension into real Chrome and drives background.js, content.js
 * and popup.js against a local test page. Not part of the package.
 *
 *   node tools/smoke-test.mjs <extension dir>
 *   node tools/smoke-test.mjs <new extension dir> --upgrade-from <old extension dir>
 *
 * The second form boosts a tab with the old version, swaps the new files in,
 * reloads the extension, and checks the popup still controls that tab. That is
 * what a Web Store update does to every tab a user already has open.
 *
 * One shortcut: a script can't click the toolbar icon, so the popup is opened
 * as a page with chrome.tabs.query pointed at the test tab. Everything else it
 * calls (scripting, messaging, storage, the badge) is the real thing.
 *
 * Needs Node 22+ and Chrome. Set CHROME to the browser binary if it isn't in
 * the default Windows location. Exit code 0 means every check passed.
 */
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
const upgradeAt = args.indexOf("--upgrade-from");
const oldDir = upgradeAt >= 0 ? args.splice(upgradeAt, 2)[1] : null;
const extDir = args[0];
if (!extDir) {
  console.error("usage: node tools/smoke-test.mjs <extension dir> [--upgrade-from <old dir>]");
  process.exit(2);
}
const CHROME = process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kam-vb-smoke-"));
const profileDir = path.join(tmp, "profile");

// --- test site -------------------------------------------------------------
function wav() {
  const sr = 48000, n = sr * 2, buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24); buf.writeUInt32LE(sr * 2, 28); buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34); buf.write("data", 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(3000 * Math.sin((2 * Math.PI * 440 * i) / sr)), 44 + i * 2);
  return buf;
}
const pages = {
  "/top.html": `<!doctype html><title>top</title><h1>top</h1><iframe src="/frame.html" width=300 height=100></iframe>`,
  "/frame.html": `<!doctype html><audio id=a src="/tone.wav" loop autoplay></audio>`,
  "/empty.html": `<!doctype html><title>empty</title><p>no media`,
};
const server = http.createServer((req, res) => {
  const p = req.url.split("?")[0];
  if (p === "/tone.wav") { res.writeHead(200, { "content-type": "audio/wav" }); return res.end(wav()); }
  if (pages[p]) { res.writeHead(200, { "content-type": "text/html" }); return res.end(pages[p]); }
  res.writeHead(404); res.end();
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${server.address().port}`;
const key = `boost:${origin}`;
const topUrl = `${origin}/top.html`;

// --- chrome over the debugging pipe ----------------------------------------
const chrome = spawn(CHROME, [
  "--headless=new", "--remote-debugging-pipe", "--enable-unsafe-extension-debugging",
  `--user-data-dir=${profileDir}`, "--no-first-run", "--no-default-browser-check",
  "--autoplay-policy=no-user-gesture-required", "--mute-audio", "about:blank",
], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });

let nextId = 1, inbuf = Buffer.alloc(0);
const pending = new Map(), events = [];
chrome.stdio[4].on("data", (d) => {
  inbuf = Buffer.concat([inbuf, d]);
  let i;
  while ((i = inbuf.indexOf(0)) >= 0) {
    const msg = JSON.parse(inbuf.subarray(0, i).toString()); inbuf = inbuf.subarray(i + 1);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id); pending.delete(msg.id);
      msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result);
    } else if (msg.method) events.push(msg);
  }
});
function send(method, params = {}, sessionId) {
  const id = nextId++;
  chrome.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + "\0");
  return new Promise((res, rej) => pending.set(id, { res, rej }));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function attach(targetId) {
  return (await send("Target.attachToTarget", { targetId, flatten: true })).sessionId;
}
async function evalIn(sessionId, expression) {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  -> " + detail : ""}`);
}

let exitCode = 0;
try {
  await sleep(1500);
  // Upgrade mode loads the old version from a working copy so the new files
  // can be swapped in underneath it.
  const workDir = oldDir ? path.join(tmp, "ext") : path.resolve(extDir);
  if (oldDir) fs.cpSync(path.resolve(oldDir), workDir, { recursive: true });
  const { id: extId } = await send("Extensions.loadUnpacked", { path: workDir });

  // Evaluate in the service worker, waking it first if it has gone to sleep.
  async function sw(expr) {
    for (let attempt = 0; attempt < 20; attempt++) {
      const { targetInfos } = await send("Target.getTargets");
      const t = targetInfos.find((x) => x.type === "service_worker" && x.url.includes(extId));
      if (t) {
        const s = await attach(t.targetId);
        try { return await evalIn(s, expr); } finally { await send("Target.detachFromTarget", { sessionId: s }).catch(() => {}); }
      }
      const { targetId } = await send("Target.createTarget", { url: `chrome-extension://${extId}/popup.html` });
      await sleep(400); await send("Target.closeTarget", { targetId });
    }
    throw new Error("service worker never appeared");
  }
  const version = () => sw("chrome.runtime.getManifest().version");
  console.log(`extension ${extId}, version ${await version()}`);

  const errors = [];
  let pageS, tabId, pop, st;

  async function openPage(url) {
    const { targetId } = await send("Target.createTarget", { url });
    pageS = await attach(targetId);
    await send("Runtime.enable", {}, pageS);
    await sleep(1500);
    tabId = await sw(`chrome.tabs.query({}).then(ts => ts.find(t => t.url.startsWith(${JSON.stringify(origin)})).id)`);
  }
  async function goto(url) { await send("Page.navigate", { url }, pageS); await sleep(1500); }

  // The popup, running its real code, with only chrome.tabs.query redirected.
  async function openPopup(forUrl = topUrl) {
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const s = await attach(targetId);
    await send("Page.enable", {}, s); await send("Runtime.enable", {}, s);
    await send("Page.addScriptToEvaluateOnNewDocument", {
      source: `if (globalThis.chrome?.tabs) { chrome.tabs.query = async () => [{ id: ${tabId}, url: ${JSON.stringify(forUrl)} }]; }
               window.addEventListener("error", e => (window.__errs ||= []).push(String(e.message)));
               window.addEventListener("unhandledrejection", e => (window.__errs ||= []).push(String(e.reason)));`,
    }, s);
    await send("Page.navigate", { url: `chrome-extension://${extId}/popup.html` }, s);
    await sleep(1800);
    return { s, targetId };
  }
  async function closePopup(p) {
    errors.push(...(await evalIn(p.s, ui)).errs);
    await send("Target.closeTarget", { targetId: p.targetId });
  }
  const ui = `({slider: slider.value, percent: percentInput.value, button: toggleBtn.textContent, status: statusEl.textContent, disabled: slider.disabled, errs: window.__errs || []})`;
  const typePercent = (p, v) => evalIn(p.s, `percentInput.value=${JSON.stringify(String(v))}; percentInput.dispatchEvent(new Event("change")); new Promise(r=>setTimeout(r,1300))`);
  const turnOff = (p) => evalIn(p.s, `toggleBtn.click(); new Promise(r=>setTimeout(r,1300))`);

  // Gain of every audio engine in the page, read from the extension's own
  // script world. This is what the tab is really playing at, whatever the
  // popup or storage claim.
  async function engineGains() {
    await send("Runtime.disable", {}, pageS); events.length = 0;
    await send("Runtime.enable", {}, pageS); await sleep(400);
    const ctxs = events
      .filter((e) => e.sessionId === pageS && e.method === "Runtime.executionContextCreated" &&
        e.params.context.auxData?.type === "isolated" && /KAM/.test(e.params.context.name))
      .map((e) => e.params.context.id);
    const out = [];
    for (const contextId of ctxs) {
      const r = await send("Runtime.evaluate", { expression: "window.__volumeBooster ? window.__volumeBooster.getGain() : null", contextId, returnByValue: true }, pageS);
      if (typeof r.result.value === "number") out.push(r.result.value);
    }
    return out;
  }
  const allAt = (gains, g) => gains.length > 0 && gains.every((x) => Math.abs(x - g) < 1e-6);
  const stored = () => sw(`chrome.storage.local.get(${JSON.stringify(key)}).then(r=>r[${JSON.stringify(key)}] ?? null)`);
  const badge = () => sw(`chrome.action.getBadgeText({tabId:${tabId}})`);
  const setFrames = (gain) => sw(`(async()=>{const fs=await chrome.scripting.executeScript({target:{tabId:${tabId},allFrames:true},func:()=>0});for(const f of fs){await chrome.tabs.sendMessage(${tabId},{type:"SET_GAIN",value:${gain}},{frameId:f.frameId})}})()`);
  async function reloadExtension() {
    // Loading the same folder again is what the Reload button on
    // chrome://extensions does: same ID, every existing content script orphaned.
    const again = await send("Extensions.loadUnpacked", { path: workDir });
    if (again.id !== extId) throw new Error(`extension came back as ${again.id}`);
    await sleep(2500);
  }

  if (!oldDir) {
    console.log("\n-- remembered boost and the badge");
    await openPage(topUrl);
    check("no badge on an unboosted site", (await badge()) === "");
    await sw(`chrome.storage.local.set({${JSON.stringify(key)}: 250})`);
    await send("Page.reload", {}, pageS); await sleep(2500);
    check("badge shows the remembered boost after a reload", (await badge()) === "250%", await badge());
    check("iframe audio restored without opening the popup", allAt(await engineGains(), 2.5), JSON.stringify(await engineGains()));

    console.log("\n-- popup basics");
    pop = await openPopup();
    st = await evalIn(pop.s, ui);
    check("popup opens at the remembered 250%", st.slider === "250" && st.percent === "250" && st.button === "Turn Off");
    check("status reports audio found", st.status === "Audio found and boosted.", st.status);
    await typePercent(pop, 300);
    st = await evalIn(pop.s, ui);
    check("typing 300 applies it", st.slider === "300" && allAt(await engineGains(), 3), st.status);
    check("300 saved, badge follows", (await stored()) === 300 && (await badge()) === "300%");
    await evalIn(pop.s, `percentInput.value=""; percentInput.dispatchEvent(new Event("change")); new Promise(r=>setTimeout(r,300))`);
    st = await evalIn(pop.s, ui);
    check("clearing the box reverts instead of turning off", st.percent === "300" && st.slider === "300");
    await turnOff(pop);
    st = await evalIn(pop.s, ui);
    check("Turn Off: 100%, 'Boost Off', empty status", st.slider === "100" && st.button === "Boost Off" && st.status === "", JSON.stringify(st));
    check("saved level removed, badge cleared, tab at 100%", (await stored()) === null && (await badge()) === "" && allAt(await engineGains(), 1));
    await closePopup(pop);

    console.log("\n-- tab boosted with nothing saved");
    await setFrames(2.5);
    check("setup: tab at 250%, nothing stored", allAt(await engineGains(), 2.5) && (await stored()) === null);
    pop = await openPopup();
    st = await evalIn(pop.s, ui);
    check("popup shows the tab's real level", st.slider === "250" && st.percent === "250" && st.button === "Turn Off", JSON.stringify(st));
    check("opening the popup saved nothing", (await stored()) === null);
    check("badge shows the real level", (await badge()) === "250%", await badge());
    await turnOff(pop);
    check("Turn Off works on it", allAt(await engineGains(), 1), JSON.stringify(await engineGains()));
    await closePopup(pop);

    console.log("\n-- tab boosted while the popup shows 100%");
    pop = await openPopup();
    await setFrames(3);
    st = await evalIn(pop.s, ui);
    check("setup: popup at 100%, tab at 300%", st.slider === "100" && allAt(await engineGains(), 3));
    await turnOff(pop);
    check("'Boost Off' pressed at 100% still turns the tab off", allAt(await engineGains(), 1), JSON.stringify(await engineGains()));
    await closePopup(pop);

    console.log("\n-- site has a remembered level this tab isn't playing at");
    await sw(`chrome.storage.local.set({${JSON.stringify(key)}: 180})`);
    pop = await openPopup();
    st = await evalIn(pop.s, ui);
    check("remembered level is shown and applied", st.slider === "180" && allAt(await engineGains(), 1.8), JSON.stringify([st.slider, await engineGains()]));
    await turnOff(pop); await closePopup(pop);

    console.log("\n-- extension reloaded under an open, boosted tab");
    pop = await openPopup();
    await typePercent(pop, 250); await closePopup(pop);
    check("setup: boosted to 250% and saved", allAt(await engineGains(), 2.5) && (await stored()) === 250);
    await reloadExtension();
    check("boost keeps playing after the reload", allAt(await engineGains(), 2.5), JSON.stringify(await engineGains()));
    pop = await openPopup();
    st = await evalIn(pop.s, ui);
    check("popup shows 250% and reaches the page", st.slider === "250" && st.status === "Audio found and boosted.", JSON.stringify(st));
    await typePercent(pop, 300);
    check("popup can change the level", allAt(await engineGains(), 3), JSON.stringify(await engineGains()));
    await turnOff(pop);
    st = await evalIn(pop.s, ui);
    check("popup can turn it off", allAt(await engineGains(), 1) && st.button === "Boost Off" && (await stored()) === null, JSON.stringify(await engineGains()));
    await closePopup(pop);

    console.log("\n-- other page types");
    await goto(`${origin}/empty.html`);
    pop = await openPopup(`${origin}/empty.html`);
    await evalIn(pop.s, `slider.value="200"; slider.dispatchEvent(new Event("input")); slider.dispatchEvent(new Event("change")); new Promise(r=>setTimeout(r,1300))`);
    st = await evalIn(pop.s, ui);
    check("page with no media reports waiting", st.status === "No audio yet. Boost applies once it plays.", st.status);
    await turnOff(pop); await closePopup(pop);
    pop = await openPopup("chrome://extensions/");
    st = await evalIn(pop.s, ui);
    check("restricted page disables controls and says why", st.disabled && st.button === "Unavailable here" && st.status === "Chrome doesn't allow extensions on this page.", st.status);
    await closePopup(pop);
  } else {
    console.log("\n-- update under a tab the old version is boosting");
    await openPage(topUrl);
    pop = await openPopup();
    await typePercent(pop, 250); await closePopup(pop);
    check("setup: old version boosting at 250%, saved", allAt(await engineGains(), 2.5) && (await stored()) === 250);
    const from = await version();
    fs.cpSync(path.resolve(extDir), workDir, { recursive: true });
    await reloadExtension();
    console.log(`updated ${from} -> ${await version()}`);
    const before = await engineGains();
    check("old boost still playing after the update", before.length > 0 && before.includes(2.5), JSON.stringify(before));
    check("badge is back after the update", (await badge()) === "250%", await badge());
    pop = await openPopup();
    st = await evalIn(pop.s, ui); console.log("popup after update:", JSON.stringify(st));
    check("popup shows the true 250%", st.slider === "250" && st.percent === "250", JSON.stringify(st));

    if (st.button === "Reload page") {
      // Old copy has no handover (1.2.0, 1.3.0): the popup must say so and offer the reload.
      check("controls it can't honour are disabled, with the reason", st.disabled && /Reload the page/.test(st.status), st.status);
      await evalIn(pop.s, `toggleBtn.click(); 1`).catch(() => {});
      await sleep(3000);
      await send("Target.closeTarget", { targetId: pop.targetId }).catch(() => {});
      pop = await openPopup();
      st = await evalIn(pop.s, ui); console.log("popup after page reload:", JSON.stringify(st));
      check("after the reload the popup is normal again", st.slider === "250" && st.button === "Turn Off" && !st.disabled && st.status === "Audio found and boosted.", JSON.stringify(st));
      check("and the new version is doing the boosting", allAt(await engineGains(), 2.5), JSON.stringify(await engineGains()));
    } else {
      // Old copy hands over (1.3.1+): nothing for the user to do.
      check("popup reaches the old audio graph", st.button === "Turn Off" && !st.disabled && st.status === "Audio found and boosted.", JSON.stringify(st));
    }
    await typePercent(pop, 300);
    check("level can be changed", (await engineGains()).includes(3) && !(await engineGains()).includes(2.5), JSON.stringify(await engineGains()));
    await turnOff(pop);
    st = await evalIn(pop.s, ui);
    check("Turn Off silences the tab", allAt(await engineGains(), 1) && st.button === "Boost Off" && (await stored()) === null, JSON.stringify(await engineGains()));
    await closePopup(pop);
  }

  check("no uncaught errors in the popup", errors.length === 0, errors.join(" | "));
  if (results.some((r) => !r.ok)) exitCode = 1;
  console.log(`\n${results.filter((r) => r.ok).length}/${results.length} passed`);
} catch (e) {
  console.error("HARNESS ERROR", e); exitCode = 2;
} finally {
  try { await send("Browser.close"); } catch {}
  chrome.kill(); server.close();
  await sleep(500);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  process.exit(exitCode);
}
