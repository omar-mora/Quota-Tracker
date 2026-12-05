const tabDomains = new Map();
let dailyUsage = {};
// Same shape as dailyUsage (date -> domain -> bytes), split by how the size was
// known: dailyEstimated = guessed because the response reported no size;
// dailyExact = Content-Length, byte ranges or WebRTC stats. Both only cover
// traffic counted since this feature was added, so the popup computes the
// estimated share from these two alone (older days in dailyUsage are untracked).
let dailyEstimated = {};
let dailyExact = {};
let lastReset = Date.now();
let quotaLimitGB = 140;
let notifiedThresholds = { 80: false, 90: false };
let saveTimeout = null;
let lastSaveAt = 0;
let calibration = 1;
let lastRenderedPct = -1;

// Persist at most once per interval, but write immediately when idle so an
// MV3 service-worker shutdown loses as little data as possible.
const SAVE_INTERVAL_MS = 2000;
const RETENTION_DAYS = 400;
let stateReadyPromise = null;

// Realistic fallback estimates (in bytes) when Content-Length & byte-range are omitted
const FALLBACK_BYTES_BY_TYPE = {
  media: 256 * 1024,
  main_frame: 35 * 1024,
  sub_frame: 25 * 1024,
  image: 24 * 1024,
  script: 18 * 1024,
  font: 18 * 1024,
  xmlhttprequest: 16 * 1024,
  stylesheet: 10 * 1024,
  websocket: 4 * 1024,
  other: 2 * 1024,
  ping: 0,
  csp_report: 0
};

const STREAMING_CDN_RE = /(googlevideo\.com|nflxvideo\.net|ttvnw\.net|akamaihd\.net|cdninstagram\.com)/i;

// Map known media CDNs to their parent site when tabId is missing (-1)
const CDN_PARENT_MAP = [
  { pattern: /(googlevideo\.com|ytimg\.com|ggpht\.com)$/i, parent: "youtube.com" },
  { pattern: /nflxvideo\.net$/i, parent: "netflix.com" },
  { pattern: /ttvnw\.net$/i, parent: "twitch.tv" },
  { pattern: /(fbcdn\.net|cdninstagram\.com)$/i, parent: "facebook.com" }
];

function getTodayKey(timestamp = Date.now()) {
  const d = new Date(timestamp);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function getHostname(url) {
  try {
    const u = new URL(url);
    if (u.protocol === "http:" || u.protocol === "https:") {
      return u.hostname.replace(/^www\./, "");
    }
  } catch (_) {}
  return null;
}

function resolveDomain(details) {
  if (details.tabId >= 0 && tabDomains.has(details.tabId)) {
    return tabDomains.get(details.tabId);
  }
  const rawHost = getHostname(details.initiator || details.url);
  if (rawHost) {
    for (const { pattern, parent } of CDN_PARENT_MAP) {
      if (pattern.test(rawHost)) return parent;
    }
    return rawHost;
  }
  return "background-browser";
}

function updateTabDomain(tabId, url) {
  const host = getHostname(url);
  if (host) tabDomains.set(tabId, host);
}

function ensureStateLoaded() {
  if (!stateReadyPromise) {
    stateReadyPromise = (async () => {
      const [res, tabs] = await Promise.all([
        chrome.storage.local.get([
          "dailyUsage",
          "dailyEstimated",
          "dailyExact",
          "usageData",
          "lastReset",
          "quotaLimitGB",
          "calibration",
          "notifiedThresholds"
        ]),
        chrome.tabs.query({})
      ]);

      if (res.dailyUsage) {
        dailyUsage = res.dailyUsage;
      } else if (res.usageData) {
        dailyUsage[getTodayKey()] = res.usageData;
      }
      if (res.dailyEstimated) dailyEstimated = res.dailyEstimated;
      if (res.dailyExact) dailyExact = res.dailyExact;
      if (res.lastReset) lastReset = res.lastReset;
      if (res.quotaLimitGB) quotaLimitGB = res.quotaLimitGB;
      if (res.calibration > 0) calibration = res.calibration;
      if (res.notifiedThresholds) notifiedThresholds = res.notifiedThresholds;

      for (const t of tabs) {
        if (t.id && t.url) updateTabDomain(t.id, t.url);
      }
    })();
  }
  return stateReadyPromise;
}

function getCycleStats() {
  const resetKey = getTodayKey(lastReset);
  let totalBytes = 0;

  for (const [dateKey, domains] of Object.entries(dailyUsage)) {
    if (dateKey < resetKey) continue;
    for (const bytes of Object.values(domains)) {
      totalBytes += bytes;
    }
  }

  // Raw counts are estimates; the calibration factor lines them up with the ISP meter.
  totalBytes *= calibration;

  const limitBytes = quotaLimitGB * 1024 ** 3;
  const pct = limitBytes > 0 ? (totalBytes / limitBytes) * 100 : 0;
  return { totalBytes, pct };
}

function pruneOldDays() {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - RETENTION_DAYS);
  const cutoffKey = getTodayKey(cutoff.getTime());
  for (const dateKey of Object.keys(dailyUsage)) {
    if (dateKey < cutoffKey) delete dailyUsage[dateKey];
  }
  for (const dateKey of Object.keys(dailyEstimated)) {
    if (dateKey < cutoffKey) delete dailyEstimated[dateKey];
  }
  for (const dateKey of Object.keys(dailyExact)) {
    if (dateKey < cutoffKey) delete dailyExact[dateKey];
  }
}

// Add bytes to a date -> domain -> bytes map.
// Negative amounts are allowed (used to correct earlier guesses); totals never go below 0.
function addBytes(map, dateKey, domain, bytes) {
  if (!map[dateKey]) map[dateKey] = {};
  map[dateKey][domain] = Math.max(0, (map[dateKey][domain] || 0) + bytes);
}

// ---- Media reconciliation -------------------------------------------------
// Some players (YouTube's current one, for example) fetch video in responses
// that report no size, so every request is counted as a fixed guess. The page's
// <video>/<audio> elements keep a count of the bytes they really decoded, which
// the media-bytes.js content script reports as MEDIA_BYTES. Per tab we keep a
// running ledger of guessed media bytes, exact media bytes and decoded bytes, and
// make the guessed part add up to the measured total. Tabs whose media sizes
// were reported exactly are left alone, so nothing is counted twice.
const mediaLedgers = new Map(); // tabId -> ledger

function getLedger(tabId) {
  let ledger = mediaLedgers.get(tabId);
  if (!ledger) {
    ledger = {
      guessed: new Map(), // domain -> guessed media bytes counted so far
      guessedTotal: 0,
      exact: 0, // media bytes whose size was reported exactly
      decoded: 0, // bytes the page's media elements decoded
      applied: new Map(), // domain -> correction applied so far
      moved: new Map() // domain -> guessed bytes already re-labelled as measured
    };
    mediaLedgers.set(tabId, ledger);
  }
  return ledger;
}

function noteMedia(tabId, domain, bytes, exact) {
  if (!(tabId >= 0)) return;
  const ledger = getLedger(tabId);
  if (exact) {
    ledger.exact += bytes;
    return;
  }
  ledger.guessed.set(domain, (ledger.guessed.get(domain) || 0) + bytes);
  ledger.guessedTotal += bytes;
}

function reconcileMedia(tabId, decodedBytes) {
  const ledger = getLedger(tabId);
  ledger.decoded += decodedBytes;

  // Nothing was guessed, or sizes were mostly exact: the counts are already right.
  if (ledger.guessedTotal <= 0 || ledger.guessedTotal < ledger.exact) return;

  const wanted = Math.max(ledger.decoded - ledger.exact, 0);
  const today = getTodayKey();
  for (const [domain, guessed] of ledger.guessed) {
    const correction = wanted * (guessed / ledger.guessedTotal) - guessed;
    const delta = Math.round(correction - (ledger.applied.get(domain) || 0));
    const unmoved = guessed - (ledger.moved.get(domain) || 0);
    if (delta === 0 && unmoved <= 0) continue;

    addBytes(dailyUsage, today, domain, delta);
    if (unmoved > 0) {
      // These bytes are now backed by a measurement, so they are no longer "estimated".
      addBytes(dailyEstimated, today, domain, -unmoved);
      addBytes(dailyExact, today, domain, unmoved);
      ledger.moved.set(domain, guessed);
    }
    addBytes(dailyExact, today, domain, delta);
    ledger.applied.set(domain, (ledger.applied.get(domain) || 0) + delta);
  }
  scheduleSave();
}

function checkQuotaAlerts(totalBytes) {
  const limitBytes = quotaLimitGB * 1024 ** 3;
  if (limitBytes <= 0) return;

  const pct = (totalBytes / limitBytes) * 100;
  const usedGB = (totalBytes / 1024 ** 3).toFixed(2);
  let updated = false;

  if (pct >= 90 && !notifiedThresholds[90]) {
    notifiedThresholds[90] = true;
    notifiedThresholds[80] = true;
    updated = true;

    chrome.notifications.create("quota-alert-90", {
      type: "basic",
      iconUrl: "icons/icon128.png",
      title: "Critical: 90% of Internet Quota Used",
      message: `You have used ${usedGB} GB of your ${quotaLimitGB} GB bundle (${pct.toFixed(1)}%).`,
      priority: 2
    });
  } else if (pct >= 80 && !notifiedThresholds[80]) {
    notifiedThresholds[80] = true;
    updated = true;

    chrome.notifications.create("quota-alert-80", {
      type: "basic",
      iconUrl: "icons/icon128.png",
      title: "Warning: 80% of Internet Quota Used",
      message: `You have used ${usedGB} GB of your ${quotaLimitGB} GB bundle (${pct.toFixed(1)}%).`,
      priority: 1
    });
  }

  if (updated) {
    chrome.storage.local.set({ notifiedThresholds });
  }
}

// Smooth green -> yellow -> orange -> red as usage grows (hue 120 down to 0).
// Keep in sync with usageColor() in popup.js.
function usageColor(pct) {
  const t = Math.min(100, Math.max(0, pct)) / 100;
  return `hsl(${Math.round(120 * (1 - t))}, 75%, 50%)`;
}

function updateDynamicIcon(force = false) {
  const { totalBytes, pct } = getCycleStats();

  checkQuotaAlerts(totalBytes);

  const clampedPct = Math.min(100, pct);
  if (!force && Math.abs(clampedPct - lastRenderedPct) < 0.5) return;
  lastRenderedPct = clampedPct;

  const ringColor = usageColor(pct);

  const sizes = [16, 32, 48];
  const imageData = {};

  for (const size of sizes) {
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext("2d");
    const r = size * 0.22;

    ctx.fillStyle = "#141519";
    ctx.beginPath();
    ctx.roundRect(0, 0, size, size, r);
    ctx.fill();

    const cx = size / 2;
    const cy = size / 2;
    const radius = size * 0.33;
    const lineWidth = Math.max(2, size * 0.14);

    ctx.strokeStyle = "#2c2e38";
    ctx.lineWidth = lineWidth;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.stroke();

    if (clampedPct > 0) {
      const startAngle = -Math.PI / 2;
      const endAngle = startAngle + Math.PI * 2 * (clampedPct / 100);
      ctx.strokeStyle = ringColor;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.arc(cx, cy, radius, startAngle, endAngle);
      ctx.stroke();
    }

    ctx.fillStyle = ringColor;
    ctx.beginPath();
    ctx.arc(cx, cy, Math.max(1.5, size * 0.1), 0, Math.PI * 2);
    ctx.fill();

    imageData[size] = ctx.getImageData(0, 0, size, size);
  }

  chrome.action.setIcon({ imageData });

  const usedGB = (totalBytes / 1024 ** 3).toFixed(2);
  chrome.action.setTitle({
    title: `Quota Tracker: ${usedGB} GB / ${quotaLimitGB} GB (${pct.toFixed(1)}%)`
  });
}

// Returns { bytes, exact, media }. exact is false when the size is a guess because
// the response carried no Content-Length / Content-Range and the URL had no range.
// media marks streaming-media responses (the ones media reconciliation can fix).
function estimateBytes(details) {
  const media = details.type === "media" || STREAMING_CDN_RE.test(details.url);
  return { ...estimateSize(details), media };
}

function estimateSize(details) {
  // 1. Exact Content-Length or Content-Range header
  if (details.responseHeaders) {
    for (const h of details.responseHeaders) {
      const name = h.name.toLowerCase();
      if (name === "content-length" && h.value) {
        const parsed = parseInt(h.value, 10);
        if (!Number.isNaN(parsed) && parsed > 0) return { bytes: parsed, exact: true };
      }
      if (name === "content-range" && h.value) {
        const match = h.value.match(/bytes\s+(\d+)-(\d+)\//i);
        if (match) {
          const len = parseInt(match[2], 10) - parseInt(match[1], 10) + 1;
          if (len > 0) return { bytes: len, exact: true };
        }
      }
    }
  }

  // 2. Exact byte-range query parameter (used by YouTube/DASH videoplayback URLs)
  try {
    const rangeParam = new URL(details.url).searchParams.get("range");
    if (rangeParam && rangeParam.includes("-")) {
      const [startStr, endStr] = rangeParam.split("-");
      const start = parseInt(startStr, 10);
      const end = parseInt(endStr, 10);
      if (!Number.isNaN(start) && !Number.isNaN(end) && end >= start) {
        return { bytes: end - start + 1, exact: true };
      }
    }
  } catch (_) {}

  // 3. Streaming CDN fallback when both headers and range are absent
  if (STREAMING_CDN_RE.test(details.url)) {
    return { bytes: FALLBACK_BYTES_BY_TYPE.media, exact: false };
  }

  // 4. Resource-type fallback
  return {
    bytes: FALLBACK_BYTES_BY_TYPE[details.type] ?? FALLBACK_BYTES_BY_TYPE.other,
    exact: false
  };
}

async function flushSave() {
  if (saveTimeout) {
    clearTimeout(saveTimeout);
    saveTimeout = null;
  }
  await ensureStateLoaded();
  lastSaveAt = Date.now();
  pruneOldDays();
  try {
    await chrome.storage.local.set({
      dailyUsage,
      dailyEstimated,
      dailyExact,
      lastReset,
      quotaLimitGB
    });
  } catch (err) {
    console.error("Quota Tracker: failed to save usage", err);
  }
  updateDynamicIcon(false);
}

// Leading + trailing throttle: save right away if we have been idle,
// otherwise make sure a save happens when the interval is up.
function scheduleSave() {
  if (saveTimeout) return;
  const wait = Math.max(0, SAVE_INTERVAL_MS - (Date.now() - lastSaveAt));
  if (wait === 0) {
    flushSave();
    return;
  }
  saveTimeout = setTimeout(flushSave, wait);
}

// Best-effort flush when Chrome is about to stop the service worker.
chrome.runtime.onSuspend.addListener(() => {
  flushSave();
});

// Attribute a navigation to the new site before its sub-resources complete,
// instead of waiting for tabs.onUpdated (which can arrive late).
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId >= 0) {
      updateTabDomain(details.tabId, details.url);
      mediaLedgers.delete(details.tabId); // new page, start a fresh media ledger
    }
  },
  { urls: ["<all_urls>"], types: ["main_frame"] }
);

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url) updateTabDomain(tabId, changeInfo.url);
  else if (tab?.url) updateTabDomain(tabId, tab.url);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabDomains.delete(tabId);
  mediaLedgers.delete(tabId);
});

chrome.webRequest.onCompleted.addListener(
  async (details) => {
    if (details.fromCache) return;

    const { bytes, exact, media } = estimateBytes(details);
    if (bytes === 0) return;

    await ensureStateLoaded();

    const domain = resolveDomain(details);
    const today = getTodayKey();
    addBytes(dailyUsage, today, domain, bytes);
    addBytes(exact ? dailyExact : dailyEstimated, today, domain, bytes);
    if (media) noteMedia(details.tabId, domain, bytes, exact);

    scheduleSave();
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Byte counts from WebRTC calls (Meet, etc.), reported by the content scripts.
  if (msg.type === "WEBRTC_BYTES") {
    const bytes = Number(msg.bytes);
    if (!Number.isFinite(bytes) || bytes <= 0 || bytes > 256 * 1024 * 1024) return;

    ensureStateLoaded().then(() => {
      const tabId = sender.tab?.id;
      const domain =
        (tabId !== undefined && tabDomains.get(tabId)) ||
        getHostname(sender.tab?.url || sender.url) ||
        "background-browser";

      const today = getTodayKey();
      addBytes(dailyUsage, today, domain, Math.round(bytes));
      addBytes(dailyExact, today, domain, Math.round(bytes));
      scheduleSave();
    });
    return;
  }

  // Bytes decoded by the page's own <video>/<audio> elements (see media-bytes.js).
  if (msg.type === "MEDIA_BYTES") {
    const bytes = Number(msg.bytes);
    const tabId = sender.tab?.id;
    if (!Number.isFinite(bytes) || bytes <= 0 || bytes > 256 * 1024 * 1024) return;
    if (!(tabId >= 0)) return;

    ensureStateLoaded().then(() => reconcileMedia(tabId, Math.round(bytes)));
    return;
  }

  if (msg.type === "RESET_QUOTA") {
    ensureStateLoaded().then(() => {
      dailyUsage = {};
      dailyEstimated = {};
      dailyExact = {};
      mediaLedgers.clear();
      lastReset = Date.now();
      notifiedThresholds = { 80: false, 90: false };
      chrome.storage.local.remove("usageData");
      chrome.storage.local.set(
        { dailyUsage, dailyEstimated, dailyExact, lastReset, notifiedThresholds },
        () => {
          updateDynamicIcon(true);
          sendResponse({ ok: true, lastReset });
        }
      );
    });
    return true;
  }

  if (msg.type === "SET_CALIBRATION") {
    ensureStateLoaded().then(() => {
      const factor = Number(msg.factor);
      if (factor > 0 && factor <= 10) calibration = factor;
      const { pct } = getCycleStats();
      if (pct < 80) notifiedThresholds[80] = false;
      if (pct < 90) notifiedThresholds[90] = false;

      chrome.storage.local.set({ calibration, notifiedThresholds }, () => {
        updateDynamicIcon(true);
        sendResponse({ ok: true, calibration });
      });
    });
    return true;
  }

  if (msg.type === "SET_LIMIT") {
    ensureStateLoaded().then(() => {
      quotaLimitGB = msg.limitGB;
      const { pct } = getCycleStats();
      if (pct < 80) notifiedThresholds[80] = false;
      if (pct < 90) notifiedThresholds[90] = false;

      chrome.storage.local.set({ quotaLimitGB, notifiedThresholds }, () => {
        updateDynamicIcon(true);
        sendResponse({ ok: true });
      });
    });
    return true;
  }
});

chrome.runtime.onStartup.addListener(async () => {
  await ensureStateLoaded();
  updateDynamicIcon(true);
});

ensureStateLoaded().then(() => updateDynamicIcon(true));
