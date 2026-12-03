/**
 * background.js — MV3 service worker.
 *
 * Two jobs:
 *
 * 1. Tell a content script in an opaque-origin subframe what boost applies to
 *    its tab. Normal frames resolve the tab's origin themselves (via
 *    location.ancestorOrigins) and read storage directly; only sandboxed frames
 *    can't, and they ask here. sender.tab.url is the *top-level* tab URL even
 *    when the sender is a subframe, which is the origin the boost belongs to.
 *
 * 2. Keep the toolbar badge in step with the remembered boost whenever a tab
 *    loads a page. Boosts restore themselves silently on load, so without the
 *    badge a site can come back at 400% with nothing on screen to say so.
 *
 * The cost of job 2, stated plainly: the worker now wakes on page loads. In
 * 1.2.0 it almost never started, which was a deliberate efficiency choice. A
 * worker wake is a few milliseconds and Chrome keeps it alive briefly between
 * events, so the trade buys a visible safety signal for very little. The
 * per-tab badge has to be set from here because Chrome keeps it across
 * navigations — something must clear it when you leave a boosted site.
 *
 * 3. After an update, note which open tabs the previous version was boosting.
 *    From 1.3.1 a new copy of the content script takes over the old one's
 *    audio graph (see content.js), but 1.2.0 and 1.3.0 have no handover: their
 *    tabs stay boosted and can't be reached until the page is reloaded. The
 *    popup reads this note so it can say that and offer the reload, instead of
 *    showing controls that do nothing.
 *
 * The worker holds no state of its own, so MV3 is free to evict it between
 * events. The note in job 3 lives in chrome.storage.session.
 */

importScripts("config.js");

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type !== "GET_STORED_GAIN") return false;

  const origin = KAM_VB.originOf(sender.tab?.url);
  if (!origin) {
    // No persistable origin (file://, chrome://, no tab). Nothing remembered.
    sendResponse({ percent: KAM_VB.MIN_PERCENT });
    return false;
  }

  const key = KAM_VB.storageKey(origin);
  chrome.storage.local
    .get(key)
    .then((items) => sendResponse({ percent: items[key] ?? KAM_VB.MIN_PERCENT }))
    .catch(() => sendResponse({ percent: KAM_VB.MIN_PERCENT }));

  return true; // keep the channel open for the async sendResponse
});

/**
 * Set a tab's badge from the boost remembered for the page it's loading. This
 * is the same value the page's content script adopts, so the badge matches
 * what the tab is actually doing.
 * @param {number} tabId
 * @param {string} url
 */
async function showRememberedBoost(tabId, url) {
  const origin = KAM_VB.originOf(url);
  let percent = KAM_VB.MIN_PERCENT;
  if (origin) {
    const key = KAM_VB.storageKey(origin);
    try {
      percent = (await chrome.storage.local.get(key))[key] ?? KAM_VB.MIN_PERCENT;
    } catch (_) {
      /* fall through with no boost */
    }
  }
  const { text, color } = KAM_VB.badgeFor(percent);
  try {
    if (color) await chrome.action.setBadgeBackgroundColor({ tabId, color });
    await chrome.action.setBadgeText({ tabId, text });
  } catch (_) {
    // Tab closed between the event and here. Nothing to update.
  }
}

/** Drop a tab from the "held by the previous version" note. */
async function releaseTab(tabId) {
  try {
    const { [KAM_VB.HELD_KEY]: held } = await chrome.storage.session.get(KAM_VB.HELD_KEY);
    if (!held || !(tabId in held)) return;
    delete held[tabId];
    await chrome.storage.session.set({ [KAM_VB.HELD_KEY]: held });
  } catch (_) {
    /* the note is advisory; never let it break the badge */
  }
}

// "loading" fires once per page load, including reloads, which is exactly
// when the content script re-reads storage. Other updates (title, favicon,
// "complete") are ignored. A page load also replaces whatever old copy of the
// content script the tab was holding.
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== "loading") return;
  releaseTab(tabId);
  if (tab.url) showRememberedBoost(tabId, tab.url);
});

chrome.tabs.onRemoved.addListener(releaseTab);

// An update wipes every badge and orphans the content script in every open
// tab. Put the badges back, and note which tabs were being boosted.
chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  if (reason !== "update") return;
  try {
    const [tabs, items] = await Promise.all([
      chrome.tabs.query({}),
      chrome.storage.local.get(null),
    ]);
    const held = {};
    for (const tab of tabs) {
      const origin = KAM_VB.originOf(tab.url);
      const percent = origin ? items[KAM_VB.storageKey(origin)] : undefined;
      if (!(percent > KAM_VB.MIN_PERCENT)) continue;
      held[tab.id] = percent;
      showRememberedBoost(tab.id, tab.url);
    }
    await chrome.storage.session.set({ [KAM_VB.HELD_KEY]: held });
  } catch (_) {
    /* advisory only */
  }
});
