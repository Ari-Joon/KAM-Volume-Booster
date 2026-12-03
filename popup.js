/**
 * popup.js
 *
 * Drives the popup UI and pushes gain changes to the content script in the
 * active tab. Messages are sent to ALL frames (the booster may live in an
 * iframe), and the content script is injected as a fallback for tabs that were
 * already open before the extension loaded.
 *
 * Boosts are remembered per origin in chrome.storage.local, so a site keeps its
 * preferred level across reloads and browser restarts. The content script picks
 * that value up on load.
 *
 * The popup shows what the tab is actually doing, which it gets by asking the
 * frames, not by reading storage. The two can disagree: a local file has no
 * storage key, the popup can be closed before a save lands, and another tab on
 * the same site can change the saved level. Up to 1.3.0 the popup trusted
 * storage, so a boosted tab could open showing 100% with a button that did
 * nothing.
 *
 * The status line reports what the frames actually did (see summarize), not
 * what was requested — a boost the browser refused to apply must not be
 * reported as a boost.
 *
 * Depends on config.js (loaded immediately before it) for KAM_VB.
 */

const { MIN_PERCENT, MAX_PERCENT, STEP_PERCENT } = KAM_VB;

const slider = document.getElementById("slider");
const percentInput = document.getElementById("percent");
const toggleBtn = document.getElementById("toggle");
const statusEl = document.getElementById("status");

// Bounds come from shared config rather than markup, so the ceiling can't drift
// out of sync with the audio chain's tuning. See config.js.
for (const input of [slider, percentInput]) {
  input.min = String(MIN_PERCENT);
  input.max = String(MAX_PERCENT);
  input.step = String(STEP_PERCENT);
}

let tabId = null;

/** URL of the active tab, for status messages that depend on the page type. */
let pageUrl = "";

/** Last level actually applied, so an invalid entry can be reverted to it. */
let appliedPercent = MIN_PERCENT;

/** Counts apply() calls, so init can tell the user acted while it was waiting. */
let applyCount = 0;

/**
 * True when the tab is still boosted by the previous version of the extension
 * and nothing here can reach it. The button then reloads the page instead.
 */
let needsReload = false;

/**
 * chrome.storage.local key for the active tab's origin, or null when the page
 * has no persistable origin (file://, etc). Null means "boost still works,
 * just isn't remembered".
 */
let storageKey = null;

/** Clamp an arbitrary number into the valid percent range. */
function clamp(percent) {
  if (Number.isNaN(percent)) return MIN_PERCENT;
  return Math.min(MAX_PERCENT, Math.max(MIN_PERCENT, Math.round(percent)));
}

/** Sync slider, input, and toggle-button to a percent. */
function reflect(percent) {
  slider.value = String(percent);
  percentInput.value = String(percent);
  const isOff = percent <= MIN_PERCENT;
  toggleBtn.textContent = isOff ? "Boost Off" : "Turn Off";
  toggleBtn.classList.toggle("is-off", isOff);
}

function setStatus(msg, isError = false) {
  if (!statusEl) return;
  statusEl.textContent = msg;
  statusEl.style.color = isError ? "#c0392b" : "#2e7d32";
}

/**
 * Ensure the content script is present in all frames, then message it.
 *
 * We inject first (executeScript is idempotent — the script's own
 * window.__volumeBooster guard prevents double-init) so there is always a
 * receiver before we send. A short retry covers the rare race where the
 * listener hasn't registered in the few ms after injection.
 *
 * @param {object} message
 * @returns {Promise<object[]>} one reply per frame that answered.
 */
async function sendToTab(message) {
  // Inject into all frames (idempotent; the __volumeBooster guard prevents
  // double-init) so a receiver exists even in cross-origin iframes. config.js
  // must come first — content.js reads KAM_VB at load.
  let frameIds = [];
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ["config.js", "content.js"],
    });
    frameIds = results.map((r) => r.frameId);
  } catch (_) {
    // Injection can fail on privileged frames; fall back to top frame only.
  }

  // Send to each frame individually. tabs.sendMessage without a frameId only
  // reaches the top frame, so iframe-hosted players (e.g. Panopto) are missed.
  if (frameIds.length === 0) frameIds = [0];

  // Every reply is kept. Keeping only the last one let a frame that wired
  // nothing overwrite the frame that actually did the work.
  const responses = [];
  await Promise.all(
    frameIds.map(async (frameId) => {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await chrome.tabs.sendMessage(tabId, message, {
            frameId,
          });
          if (res) responses.push(res);
          return;
        } catch (err) {
          if (attempt === 2) return; // frame may have no listener; skip quietly
          await new Promise((r) => setTimeout(r, 60));
        }
      }
    })
  );
  return responses;
}

/**
 * Sum the per-frame tallies into one picture of the tab.
 * @param {object[]} responses
 * @returns {{wired: number, cors: number, failed: number, silenced: number}}
 */
function summarize(responses) {
  const total = { wired: 0, cors: 0, failed: 0, silenced: 0 };
  for (const res of responses) {
    if (!res?.found) continue;
    for (const key of Object.keys(total)) total[key] += res.found[key] || 0;
  }
  return total;
}

/**
 * The level the tab is really playing at: the highest gain any frame reports,
 * as a percent. Null when no frame answered.
 * @param {object[]} responses
 * @returns {number|null}
 */
function livePercent(responses) {
  let max = 0;
  for (const res of responses) {
    if (Number.isFinite(res?.gain)) max = Math.max(max, res.gain);
  }
  return max > 0 ? clamp(max * 100) : null;
}

/** True when some frame is playing at a different level than `percent`. */
function outOfStep(responses, percent) {
  return responses.some(
    (res) => Number.isFinite(res?.gain) && clamp(res.gain * 100) !== percent
  );
}

/**
 * Turn the summary into an honest status line.
 *
 * "wired" is the only outcome that means audio is genuinely being boosted.
 * CORS-restricted media is a browser rule the extension can't work around, and
 * a pre-bound element needs a reload — both are worth saying out loud rather
 * than silently claiming success.
 *
 * No replies at all means the popup never reached the page, which is different
 * from reaching it and finding no media yet. 1.2.0 reported both as "waiting
 * for audio", which was wrong for local files and pages the extension can't
 * script.
 *
 * @param {number} percent
 * @param {object[]} responses  one reply per frame that answered
 * @returns {{msg: string, error: boolean}}
 */
function statusFor(percent, responses) {
  // The status line only says what the controls above it can't: whether audio
  // was actually found, and what went wrong if not. The level is already in
  // the number box and on/off is already on the button, so it never repeats
  // either.
  if (percent <= MIN_PERCENT) return { msg: "", error: false };
  if (responses.length === 0) {
    if (pageUrl.startsWith("file:")) {
      return {
        msg: "Turn on \"Allow access to file URLs\" for this extension to boost local files.",
        error: true,
      };
    }
    return { msg: "Couldn't reach this page, so it can't be boosted.", error: true };
  }
  const total = summarize(responses);
  if (total.silenced) {
    return { msg: "A video switched to a source that blocks boosting. Reload the page to hear it.", error: true };
  }
  if (total.wired && (total.cors || total.failed)) {
    return { msg: "Some audio on this page can't be boosted.", error: false };
  }
  if (total.wired) return { msg: "Audio found and boosted.", error: false };
  if (total.cors) {
    return { msg: "This site's player blocks boosting, so it plays at normal volume.", error: true };
  }
  if (total.failed) {
    return { msg: "Reload the page to boost this audio.", error: true };
  }
  // Nothing found yet. The boost is armed and will apply as soon as media
  // appears, so this is a wait, not a failure.
  return { msg: "No audio yet. Boost applies once it plays.", error: false };
}

/**
 * Persist (or clear) the boost for this origin.
 *
 * 100% is stored as absence rather than as a value: it's the default, and
 * writing it would grow storage by one key per site the user ever visited with
 * the popup open.
 *
 * @param {number} percent
 */
async function persist(percent) {
  if (!storageKey) return;
  if (percent <= MIN_PERCENT) {
    await chrome.storage.local.remove(storageKey);
  } else {
    await chrome.storage.local.set({ [storageKey]: percent });
  }
}

/**
 * Show the boost on the toolbar icon for this tab. The service worker sets it
 * when a boosted site loads; this keeps it current when the user changes it.
 * @param {number} percent
 */
async function updateBadge(percent) {
  const { text, color } = KAM_VB.badgeFor(percent);
  try {
    if (color) await chrome.action.setBadgeBackgroundColor({ tabId, color });
    await chrome.action.setBadgeText({ tabId, text });
  } catch (_) {
    // Badge is a convenience; never let it break applying the boost.
  }
}

/** Apply a percent: update UI, push to tab, persist per-origin. */
async function apply(percent) {
  percent = clamp(percent);
  appliedPercent = percent;
  applyCount++;
  reflect(percent);
  if (!tabId) return;

  // Save before talking to the page. Both calls are issued right here, so they
  // complete even if the popup closes a moment later. 1.3.0 saved after the
  // page had answered, and a popup closed in that gap left the tab at one
  // level and the saved value at another.
  const saved = persist(percent).then(() => null, (err) => err);
  const badged = updateBadge(percent);

  try {
    const responses = await sendToTab({ type: "SET_GAIN", value: percent / 100 });
    const saveError = await saved;
    if (saveError) throw saveError;
    await badged;
    const { msg, error } = statusFor(percent, responses);
    setStatus(msg, error);
  } catch (err) {
    setStatus(`Failed: ${err.message}`, true);
    console.error("[Volume Booster] apply error:", err);
  }
}

// --- Events ---

slider.addEventListener("input", () => {
  percentInput.value = slider.value;
});

slider.addEventListener("change", () => {
  apply(Number(slider.value));
});

percentInput.addEventListener("change", () => {
  // An empty or non-numeric entry reverts to the current level. 1.2.0 treated
  // it as 100%, so clearing the field and clicking away turned the boost off.
  const raw = percentInput.value.trim();
  const value = Number(raw);
  if (raw === "" || !Number.isFinite(value)) {
    reflect(appliedPercent);
    return;
  }
  apply(value);
});

percentInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") percentInput.blur();
});

toggleBtn.addEventListener("click", () => {
  if (needsReload) {
    chrome.tabs.reload(tabId);
    window.close();
    return;
  }
  // Always sent, even when the popup already shows 100%. Off has to work when
  // the popup is wrong about the tab, and at 100% the content script builds
  // nothing, so a redundant press costs nothing.
  apply(MIN_PERCENT);
});

// --- Init ---

(async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab?.id;

  const url = tab?.url || "";
  pageUrl = url;
  const restricted =
    /^(chrome|edge|brave|about|chrome-extension|view-source):/i.test(url) ||
    url.startsWith("https://chrome.google.com/webstore") ||
    url.startsWith("https://chromewebstore.google.com");

  if (!tabId || restricted) {
    // The percent field is type="number" — assigning a non-numeric string like
    // "—" throws. Blank it and let the placeholder show instead.
    percentInput.value = "";
    slider.disabled = true;
    percentInput.disabled = true;
    toggleBtn.disabled = true;
    toggleBtn.textContent = "Unavailable here";
    // The button already says it's unavailable; say why instead.
    setStatus("Chrome doesn't allow extensions on this page.", true);
    return;
  }

  const origin = KAM_VB.originOf(url);
  storageKey = origin ? KAM_VB.storageKey(origin) : null;

  let stored = MIN_PERCENT;
  if (storageKey) {
    const items = await chrome.storage.local.get(storageKey);
    stored = clamp(Number(items[storageKey] ?? MIN_PERCENT));
  }

  // Show the remembered level straight away, then check it against the tab.
  appliedPercent = stored;
  reflect(stored);

  const started = applyCount;
  let responses = await sendToTab({ type: "GET_GAIN" });
  if (applyCount !== started) return; // the user already moved a control

  // A tab the previous version was boosting when the extension updated. If a
  // frame took over the old audio graph (relayed), everything works as usual.
  // If none did, the old copy is from before 1.3.1 and can't be reached: say
  // so and offer the reload, since every other control here would do nothing.
  let held;
  try {
    held = (await chrome.storage.session.get(KAM_VB.HELD_KEY))[KAM_VB.HELD_KEY]?.[tabId];
  } catch (_) {}
  if (held > MIN_PERCENT && !responses.some((res) => res?.relayed)) {
    needsReload = true;
    appliedPercent = clamp(held);
    reflect(appliedPercent);
    slider.disabled = true;
    percentInput.disabled = true;
    toggleBtn.textContent = "Reload page";
    toggleBtn.classList.remove("is-off");
    setStatus("The extension updated while this tab was open. Reload the page to change its volume.", true);
    return;
  }

  const live = livePercent(responses);

  if (live !== null && live > MIN_PERCENT) {
    // The tab is boosted, so that is what the popup shows, whatever storage
    // says. Nothing is saved here: opening the popup must not change what the
    // site remembers.
    appliedPercent = live;
    reflect(live);
    updateBadge(live);
    if (outOfStep(responses, live)) {
      // A frame that loaded after the boost was set; bring it along.
      responses = await sendToTab({ type: "SET_GAIN", value: live / 100 });
      if (applyCount !== started) return;
    }
    const { msg, error } = statusFor(live, responses);
    setStatus(msg, error);
    return;
  }

  // The tab is at 100%. With nothing remembered there is nothing to say: the
  // "Boost Off" button already covers it.
  if (stored <= MIN_PERCENT) return;

  // The site has a remembered boost this tab isn't playing at yet (it was set
  // in another tab, or the page was open before the extension loaded). Apply
  // it, so the level on screen is the level you hear.
  if (responses.length > 0) {
    responses = await sendToTab({ type: "SET_GAIN", value: stored / 100 });
    if (applyCount !== started) return;
  }
  const { msg, error } = statusFor(stored, responses);
  setStatus(msg, error);
})();
