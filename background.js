const tabDomains = new Map();
let dailyUsage = {};
let lastReset = Date.now();
let quotaLimitGB = 140;
let notifiedThresholds = { 80: false, 90: false };
let saveTimeout = null;
let lastRenderedPct = -1;
let stateReadyPromise = null;

// Realistic fallback estimates (in bytes) when Content-Length is omitted
const FALLBACK_BYTES_BY_TYPE = {
  media: 256 * 1024,          // Chunked audio/video segments
  main_frame: 35 * 1024,      // Streaming HTML documents
  sub_frame: 25 * 1024,       // Embedded frames
  image: 24 * 1024,           // Chunked/progressive images
  script: 18 * 1024,          // Compressed JS bundles
  font: 18 * 1024,            // Web fonts
  xmlhttprequest: 12 * 1024,  // Fetch / XHR JSON payloads
  stylesheet: 10 * 1024,      // CSS payloads
  websocket: 4 * 1024,        // Handshake/frame estimate
  other: 2 * 1024,
  ping: 0,
  csp_report: 0
};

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

function updateTabDomain(tabId, url) {
  const host = getHostname(url);
  if (host) tabDomains.set(tabId, host);
}

// Hydrates persisted state & open tabs once per service worker lifecycle
function ensureStateLoaded() {
  if (!stateReadyPromise) {
    stateReadyPromise = (async () => {
      const [res, tabs] = await Promise.all([
        chrome.storage.local.get([
          "dailyUsage",
          "usageData",
          "lastReset",
          "quotaLimitGB",
          "notifiedThresholds"
        ]),
        chrome.tabs.query({})
      ]);

      if (res.dailyUsage) {
        dailyUsage = res.dailyUsage;
      } else if (res.usageData) {
        dailyUsage[getTodayKey()] = res.usageData;
      }
      if (res.lastReset) lastReset = res.lastReset;
      if (res.quotaLimitGB) quotaLimitGB = res.quotaLimitGB;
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

  const limitBytes = quotaLimitGB * 1024 ** 3;
  const pct = limitBytes > 0 ? (totalBytes / limitBytes) * 100 : 0;
  return { totalBytes, pct };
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

function updateDynamicIcon(force = false) {
  const { totalBytes, pct } = getCycleStats();

  checkQuotaAlerts(totalBytes);

  const clampedPct = Math.min(100, pct);
  if (!force && Math.abs(clampedPct - lastRenderedPct) < 0.5) return;
  lastRenderedPct = clampedPct;

  let ringColor = "#ff5500"; // Orange (< 75%)
  if (pct >= 90) ringColor = "#fa5252"; // Red (>= 90%)
  else if (pct >= 75) ringColor = "#fcc419"; // Yellow (75% - 89%)

  const sizes = [16, 32, 48];
  const imageData = {};

  for (const size of sizes) {
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext("2d");
    const r = size * 0.22;

    // 1. Dark rounded background
    ctx.fillStyle = "#141519";
    ctx.beginPath();
    ctx.roundRect(0, 0, size, size, r);
    ctx.fill();

    // 2. Empty background track ring
    const cx = size / 2;
    const cy = size / 2;
    const radius = size * 0.33;
    const lineWidth = Math.max(2, size * 0.14);

    ctx.strokeStyle = "#2c2e38";
    ctx.lineWidth = lineWidth;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.stroke();

    // 3. Filled quota arc
    if (clampedPct > 0) {
      const startAngle = -Math.PI / 2;
      const endAngle = startAngle + Math.PI * 2 * (clampedPct / 100);
      ctx.strokeStyle = ringColor;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.arc(cx, cy, radius, startAngle, endAngle);
      ctx.stroke();
    }

    // 4. Center dot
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

function estimateBytes(details) {
  if (details.responseHeaders) {
    for (const h of details.responseHeaders) {
      if (h.name.toLowerCase() === "content-length" && h.value) {
        const parsed = parseInt(h.value, 10);
        if (!Number.isNaN(parsed) && parsed > 0) return parsed;
      }
    }
  }
  return FALLBACK_BYTES_BY_TYPE[details.type] ?? FALLBACK_BYTES_BY_TYPE.other;
}

function scheduleSave() {
  if (saveTimeout) return;
  saveTimeout = setTimeout(async () => {
    await ensureStateLoaded();
    await chrome.storage.local.set({ dailyUsage, lastReset, quotaLimitGB });
    updateDynamicIcon(false);
    saveTimeout = null;
  }, 1500);
}

// Register all event listeners synchronously at top level
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url) updateTabDomain(tabId, changeInfo.url);
  else if (tab?.url) updateTabDomain(tabId, tab.url);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabDomains.delete(tabId);
});

chrome.webRequest.onCompleted.addListener(
  async (details) => {
    if (details.fromCache) return;

    const bytes = estimateBytes(details);
    if (bytes === 0) return;

    await ensureStateLoaded();

    const domain =
      tabDomains.get(details.tabId) ||
      getHostname(details.initiator || details.url) ||
      "background-browser";

    const today = getTodayKey();
    if (!dailyUsage[today]) dailyUsage[today] = {};
    dailyUsage[today][domain] = (dailyUsage[today][domain] || 0) + bytes;

    scheduleSave();
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === "RESET_QUOTA") {
    ensureStateLoaded().then(() => {
      dailyUsage = {};
      lastReset = Date.now();
      notifiedThresholds = { 80: false, 90: false };
      chrome.storage.local.remove("usageData");
      chrome.storage.local.set({ dailyUsage, lastReset, notifiedThresholds }, () => {
        updateDynamicIcon(true);
        sendResponse({ ok: true, lastReset });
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

// Initialize on worker wake-up
ensureStateLoaded().then(() => updateDynamicIcon(true));
