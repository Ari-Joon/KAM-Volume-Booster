# Chrome Web Store submission notes

Copy for the developer dashboard, kept in the repo so it stays consistent
between versions. Nothing here is loaded by the extension.

---

## Store listing

**Name**
```
KAM Volume Booster
```

**Short description** (132 char limit — this is 110)
```
Hear quiet lectures and videos clearly. Boost any tab up to 400% with clean limiting that prevents distortion.
```

**Category:** Accessibility (alternative: Productivity/Tools)

**Language:** English

### Detailed description

```
Some lectures are just too quiet. The recording was made with a mic at the back
of the hall, your laptop is already at 100%, and you're still straining to catch
half of it.

KAM Volume Booster raises the volume of any audio or video in a Chrome tab up to
400% — four times past the browser's built-in ceiling — so quiet educational
content becomes properly audible.

BUILT FOR STUDYING

• Works inside iframes, so embedded lecture-capture and course-platform players
  are covered, not just the page around them
• Finds media inside Shadow DOM players, including ones that load their video late
• Remembers your level per site, so a platform you use every week is already at
  the right volume when you open it — through reloads and browser restarts
• Set an exact percentage by typing it, not just by dragging
• The toolbar icon shows each site's boost level, so you know a page will be
  loud before it plays
• The popup shows the level the tab is really playing at, and Turn Off always
  works
• Keeps control of a tab that's already playing when the extension updates, so
  you don't have to reload the page mid-lecture

It's just as useful for badly mastered uploads and conference calls mixed too
low, but quiet coursework is the case it was built and tuned for.

WHY IT DOESN'T JUST SOUND LOUDER AND WORSE

Turning the gain up naively clips the audio into crackle, which is exactly what
you don't want when you're trying to make out speech. This extension runs a
proper mastering-style chain instead:

• A soft-clip stage with 4x oversampling rounds peaks so overshoot saturates
  smoothly rather than distorting harshly.
• A brick-wall limiter catches what's left.
• A subsonic filter strips inaudible rumble that would otherwise waste headroom.

The processing scales with how hard you push it. At modest boosts the limiter
sits idle and the chain is essentially a transparent wire — small increases
sound untouched, not "processed". Only at high boost does the limiter
progressively take control.

Volume changes ramp smoothly, so there are no clicks or zipper noise when you
move the slider. And if a site can't be boosted, it tells you plainly instead of
pretending it worked.

PRIVACY

No data collection. No analytics. No network requests. Nothing leaves your
device. The only thing saved is a number per website — the boost level you
picked — kept locally on your computer.

Open source: https://github.com/Ari-Joon/KAM-Volume-Booster

KNOWN LIMITATION

Some sites deliver video under cross-origin rules that make browser audio
processing impossible — the browser would silence the audio entirely rather
than boost it. On those sites the extension deliberately steps aside so
playback stays normal, and tells you why. This is a Chrome security rule that
no extension can work around.
```

---

## Privacy practices tab

**Single purpose**
```
Increase the playback volume of audio and video in the user's current tab
beyond the browser's 100% limit.
```

**Data usage:** tick *nothing*. The extension collects no user data.
Certify all three compliance checkboxes.

**Privacy policy URL**
```
https://github.com/Ari-Joon/KAM-Volume-Booster/blob/main/PRIVACY.md
```

### Permission justifications

One field each, 1,000 character limit. These are the usual rejection points, so
keep them specific — vague justifications get bounced more often than broad
permissions do.

**`activeTab`**
```
activeTab is used to apply the volume boost to the tab the user is currently
viewing, at the moment they interact with the extension's popup. Without it the
extension cannot act on the page the user is looking at when they move the
volume slider.
```

**`scripting`**
```
chrome.scripting.executeScript injects the audio-processing content script into
the current tab so the Web Audio graph can be attached to that page's <audio>
and <video> elements.

This is needed for tabs that were already open before the extension was
installed or updated, where the declared content script has not run. Injection
targets all frames because media players are frequently hosted inside an iframe.
```

**`storage`**
```
chrome.storage.local stores a single number per website: the boost percentage
the user selected for that origin (for example, 250 for youtube.com). This is
what allows a site to keep its preferred volume after a page reload or a browser
restart. Setting a site back to 100% deletes its entry.

chrome.storage.session briefly holds one more thing: after the extension
updates, the tab IDs and boost levels of tabs that were being boosted at that
moment, so the popup can tell the user such a tab needs a reload. It contains
no URLs and is cleared when the browser closes.

No other data is stored, and nothing is transmitted anywhere.
```

**`tabs`**
```
The tabs permission is used to read tab IDs and URLs for three purposes.

First, to identify which tab the popup is controlling, and to derive the origin
under which the user's chosen boost level is saved.

Second, to show the boost level remembered for a site as a badge on the
toolbar icon when a tab loads that site. Boosts restore automatically, so the
badge is how the user knows a page is about to play louder than normal. This
uses the tab's URL only to look up the saved level for its origin. The same
lookup runs once across open tabs after an update, to restore their badges.

Third, to recognise pages where boosting is impossible (chrome:// pages, the
Chrome Web Store, view-source:) so the popup can display "Unavailable here"
rather than appearing to work and then failing silently.

Tab URLs are never recorded, transmitted, or used to build any browsing history.
```

**Host permission (`<all_urls>`)**
```
Audio and video can appear on any website, and the extension has no way to know
in advance which sites the user will want to boost, so the host permission
cannot be narrowed to a fixed list.

Broad host access is also required because media players are very commonly
embedded in third-party iframes. Lecture-capture and course platforms are the
main use case for this extension, and the audio processing has to be applied
inside that iframe's own frame, not just the top-level page.

The extension only reads and modifies audio output through the Web Audio API. It
does not read, collect, or transmit page content, and it makes no network
requests of any kind.
```

**Remote code: No.**

Answer "No, I am not using remote code". Every script is bundled in the package
(`config.js`, `content.js`, `background.js`, `popup.js`), all `<script>` tags in
`popup.html` use local relative paths, and there is no `eval`, no `new
Function`, no string-form `setTimeout`/`setInterval`, and no dynamic `import()`.
Answering yes is inaccurate and triggers a deeper review for no reason.

---

## Assets

- [x] **Screenshots** — three 1280×800 PNGs in `promo/`, upload in this order:
      1. `promo/shot-1-lectures.png` — the core pitch
      2. `promo/shot-2-remembers.png` — per-site memory
      3. `promo/shot-3-embedded.png` — iframe and Shadow DOM players

      Regenerate them after any popup UI change; see `promo/README.md`.
- [x] **Privacy policy URL** — published, see above.
- [x] **Promo tiles** — `promo/tile-small-440x280.png` and
      `promo/tile-marquee-1400x560.png`. Regenerate the marquee after any popup
      UI change; it shows the popup.

## GitHub metadata

Kept here so it can't drift from the store copy. All of it has to be set through
the GitHub web UI.

**About field** (Settings gear on the repo home page)
```
Hear quiet lectures clearly. Chrome extension that boosts any tab up to 400% without clipping it into crackle. Built because half my lecture recordings were too quiet to follow.
```

**Topics** — same panel as the About field. These are what surface the repo in
GitHub search:
```
chrome-extension  manifest-v3  web-audio-api  volume-booster  audio-processing
javascript  accessibility  dsp  built-with-ai
```

**Release notes** for the `v1.3.1` tag:

```
One bug fix, found by using it.

- If the extension updated or was reloaded while a boosted tab was open, the
  tab stayed boosted but the popup showed 100% and Turn Off did nothing. The
  only way out was reloading the page. From this version the new copy of the
  extension takes over the audio that's already playing, so the popup shows
  the real level and every control works.
- Tabs that were boosted by 1.2.0 or 1.3.0 at the moment of updating can't be
  taken over, because those versions have no handover. The popup now says so
  and gives you a Reload page button. After that one reload it won't come up
  again.
- The popup now shows what the tab is actually playing at, not the saved
  value. They could differ on local files, or when another tab on the same
  site changed the level.
- Turn Off always sends, even when the popup already reads 100%.
- Your level is saved before the page is contacted, so closing the popup
  quickly can't leave the tab and the saved level out of step.

No change to the audio chain or its latency.

Install: download the zip below, unzip it, then chrome://extensions →
Developer mode → Load unpacked.
```

**Release notes** for the `v1.3.0` tag:

```
Fixes and one new feature. Same audio chain, same latency.

Fixes:

- "Turn Off" is actually off now. The soft clipper used to add about 3 dB to
  quiet audio even at 100%. Below -3 dBFS it's now a straight wire: measured
  +0.00 dB and 0.00% distortion.
- Cleaner at high boost. Distortion at 400% on normal-level audio dropped from
  8.9% to 2.9%, because loud peaks now round off instead of hitting a hard edge.
- Players that render their video late inside Shadow DOM were being missed
  entirely. They're found now, and moving the slider rescans for anything
  that slipped past.
- A video whose source was set after it appeared could go completely silent.
  Media is now held back until its source is known.
- Pressing Turn Off on a page you never boosted no longer starts audio
  processing in every iframe on it.
- The popup now says when it couldn't reach a page at all, instead of claiming
  to wait for audio. Local files get a pointer to the setting that allows them.
- Clearing the percentage box no longer quietly turns the boost off.
- The status line under the controls no longer repeats the level or the on/off
  state already shown above it. It only reports what you can't see: whether
  audio was found, and what to do if something blocked it.

New:

- The toolbar icon shows the current boost as a badge, green to red as it gets
  louder. Boosts restore themselves when you revisit a site, so this is how you
  know a page is going to be loud before it plays.

Install: download the zip below, unzip it, then chrome://extensions →
Developer mode → Load unpacked.
```

**Release notes** for the `v1.2.0` tag (Releases → Draft a new release →
choose the existing tag). Attach `kam-volume-booster-1.2.0.zip` so people can
install without cloning:

```
First public release.

Boosts any Chrome tab up to 400%. The point of it is quiet lecture recordings —
mic at the back of the hall, laptop already maxed out, still can't follow it.

What's in it:

- A mastering-style chain instead of raw gain, so it gets louder without
  clipping into crackle. Soft clipping, brick-wall limiting, and processing
  that scales with the boost so small increases still sound untouched.
- Levels saved per site, and they come back on reload and after a restart.
- Works inside iframes, which is what most lecture-capture platforms use, and
  finds media inside Shadow DOM that other boosters miss.
- Tells you when a site can't be boosted instead of pretending it worked.

Measured, not estimated: 10.05 ms of latency through the chain at 48 kHz and
about 1% of one core while boosting. A tab you never boost builds no
AudioContext at all. The numbers and how they were taken are in the README.

Install: download the zip below, unzip it, then chrome://extensions →
Developer mode → Load unpacked.
```

## Pre-submission checklist

- [ ] Bump `version` in `manifest.json` (the Web Store rejects re-uploads of an
      existing version number).
- [ ] Run `node tools/smoke-test.mjs .` and the upgrade form against the
      previous release (`--upgrade-from <unzipped previous version>`).
- [ ] Rebuild the package after any change.
- [ ] Load the zip's contents unpacked once and re-test before uploading.
