let cachedDailyUsage = {};
let cachedDailyEstimated = {};
let cachedDailyExact = {};
let cachedDailyUploaded = {};
let cachedDailyOverhead = {};
let cachedLimitGB = 140;
let cachedLastReset = Date.now();
let cachedCalibration = 1;
let datesInitialized = false;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// Smooth green -> yellow -> orange -> red as usage grows (hue 120 down to 0).
// Keep in sync with usageColor() in background.js.
function usageColor(pct) {
  const t = Math.min(100, Math.max(0, pct)) / 100;
  return `hsl(${Math.round(120 * (1 - t))}, 75%, 50%)`;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(2)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function getDateKey(dateObj) {
  const year = dateObj.getFullYear();
  const month = String(dateObj.getMonth() + 1).padStart(2, "0");
  const day = String(dateObj.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function initDateDropdowns(prefix, defaultDateKey, earliestYear) {
  const [defYear, defMonth, defDay] = defaultDateKey.split("-");
  const daySel = document.getElementById(`${prefix}Day`);
  const monthSel = document.getElementById(`${prefix}Month`);
  const yearSel = document.getElementById(`${prefix}Year`);

  daySel.innerHTML = "";
  for (let d = 1; d <= 31; d++) {
    const val = String(d).padStart(2, "0");
    daySel.add(new Option(val, val, false, val === defDay));
  }

  monthSel.innerHTML = "";
  MONTHS.forEach((m, idx) => {
    const val = String(idx + 1).padStart(2, "0");
    monthSel.add(new Option(m, val, false, val === defMonth));
  });

  yearSel.innerHTML = "";
  const currentYear = new Date().getFullYear();
  const firstYear = Math.min(earliestYear || currentYear, currentYear - 1);
  for (let y = firstYear; y <= currentYear; y++) {
    const val = String(y);
    yearSel.add(new Option(val, val, false, val === defYear));
  }
}

function getSelectedDateKey(prefix) {
  const y = document.getElementById(`${prefix}Year`).value;
  const m = document.getElementById(`${prefix}Month`).value;
  const d = document.getElementById(`${prefix}Day`).value;
  return `${y}-${m}-${d}`;
}

// Sum a date -> domain -> bytes map over the selected period. The calibration
// factor is applied to byte totals but not when comparing shares (ratios).
function aggregateByPeriod(periodValue, source = cachedDailyUsage, scale = cachedCalibration) {
  const totals = {};
  const now = new Date();
  let startKey = null;
  let endKey = null;

  if (periodValue === "reset") {
    startKey = getDateKey(new Date(cachedLastReset));
  } else if (periodValue === "custom") {
    startKey = getSelectedDateKey("start");
    endKey = getSelectedDateKey("end");
  } else if (periodValue !== "all") {
    const days = parseInt(periodValue, 10);
    const cutoffDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1));
    startKey = getDateKey(cutoffDate);
  }

  for (const [dateKey, domains] of Object.entries(source)) {
    if (startKey && dateKey < startKey) continue;
    if (endKey && dateKey > endKey) continue;
    for (const [domain, bytes] of Object.entries(domains)) {
      totals[domain] = (totals[domain] || 0) + bytes * scale;
    }
  }
  return totals;
}

function sumValues(obj) {
  return Object.values(obj).reduce((sum, v) => sum + v, 0);
}

function renderList() {
  const periodValue = document.getElementById("periodSelect").value;
  const customRow = document.getElementById("customDateRow");
  customRow.classList.toggle("active", periodValue === "custom");

  const query = document.getElementById("searchInput").value.trim().toLowerCase();
  const minBytes = parseInt(document.getElementById("minSizeSelect").value, 10) || 0;

  const periodUsage = aggregateByPeriod(periodValue);
  const allEntries = Object.entries(periodUsage).sort((a, b) => b[1] - a[1]);

  const totalBytes = allEntries.reduce((sum, [, val]) => sum + val, 0);
  const limitBytes = cachedLimitGB * 1024 ** 3;
  const pct = Math.min(100, (totalBytes / limitBytes) * 100);

  document.getElementById("totalUsed").textContent = `${formatBytes(totalBytes)} used`;
  document.getElementById("pctUsed").textContent = `${pct.toFixed(1)}%`;
  const barFill = document.getElementById("barFill");
  barFill.style.width = `${pct}%`;
  barFill.style.background = usageColor(pct);

  // How much of the counted traffic was guessed (response reported no size)?
  // Measured only over traffic recorded since this tracking was added.
  const estByDomain = aggregateByPeriod(periodValue, cachedDailyEstimated, 1);
  const exactByDomain = aggregateByPeriod(periodValue, cachedDailyExact, 1);
  const estTotal = sumValues(estByDomain);
  const trackedTotal = estTotal + sumValues(exactByDomain);
  const estLine = document.getElementById("estLine");
  if (trackedTotal > 0) {
    const estPct = Math.round((estTotal / trackedTotal) * 100);
    estLine.textContent = `~${estPct}% of counted traffic is estimated (no size reported)`;
    estLine.title =
      "Sites that don't send a Content-Length header are counted with a fixed guess per " +
      "file type, which can be far from the real size. A high share means the total is " +
      "less reliable. Measured since this feature was added.";
  } else {
    estLine.textContent = "";
    estLine.title = "";
  }

  // Direction split: uploaded bytes are part of the total, so download = total - upload.
  // Header overhead is also part of the total, shown separately because it is an estimate.
  const upByDomain = aggregateByPeriod(periodValue, cachedDailyUploaded);
  const upTotal = sumValues(upByDomain);
  const overheadTotal = sumValues(aggregateByPeriod(periodValue, cachedDailyOverhead));
  const dirLine = document.getElementById("dirLine");
  if (upTotal > 0 || overheadTotal > 0) {
    const downTotal = Math.max(0, totalBytes - upTotal);
    let text = `↓ ${formatBytes(downTotal)} · ↑ ${formatBytes(upTotal)}`;
    if (overheadTotal > 0) text += ` · incl. ~${formatBytes(overheadTotal)} header overhead`;
    dirLine.textContent = text;
    dirLine.title =
      "Download and upload add up to the total above. Uploads include request bodies, " +
      "WebSocket messages and call media you send. Header overhead is an estimate of the " +
      "HTTP header bytes (not content) and is included in both directions.";
  } else {
    dirLine.textContent = "";
    dirLine.title = "";
  }

  const filtered = allEntries.filter(
    ([domain, bytes]) => domain.toLowerCase().includes(query) && bytes >= minBytes
  );

  const list = document.getElementById("siteList");
  list.innerHTML = "";

  if (allEntries.length === 0) {
    list.innerHTML = `<div class="empty">No traffic logged for this period.</div>`;
    return;
  }

  if (filtered.length === 0) {
    list.innerHTML = `<div class="empty">No sites match the current filter.</div>`;
    return;
  }

  for (const [domain, bytes] of filtered) {
    const row = document.createElement("div");
    row.className = "row";

    const domainEl = document.createElement("span");
    domainEl.className = "domain";
    domainEl.title = domain;
    domainEl.textContent = domain;

    const sizeEl = document.createElement("span");
    sizeEl.className = "size";
    sizeEl.textContent = formatBytes(bytes);

    // Mark sites whose size is mostly a guess with "~".
    const siteEst = estByDomain[domain] || 0;
    const siteTracked = siteEst + (exactByDomain[domain] || 0);
    if (siteTracked > 0 && siteEst / siteTracked >= 0.5) {
      sizeEl.classList.add("guess");
      sizeEl.textContent = `~${formatBytes(bytes)}`;
      sizeEl.title = `${Math.round((siteEst / siteTracked) * 100)}% of this site's traffic had no reported size, so it is estimated`;
    }

    const right = document.createElement("span");
    right.className = "right";

    // Show the upload amount when a site sends a noticeable part of its traffic.
    const siteUp = upByDomain[domain] || 0;
    if (siteUp >= 1024 * 1024 && siteUp / bytes >= 0.1) {
      const upEl = document.createElement("span");
      upEl.className = "up";
      upEl.textContent = `↑ ${formatBytes(siteUp)}`;
      upEl.title = "Uploaded to this site (included in the total)";
      right.append(upEl);
    }

    right.append(sizeEl);
    row.append(domainEl, right);
    list.appendChild(row);
  }
}

function loadAndRender() {
  const todayKey = getDateKey(new Date());

  chrome.storage.local.get(
    [
      "dailyUsage",
      "dailyEstimated",
      "dailyExact",
      "dailyUploaded",
      "dailyOverhead",
      "lastReset",
      "quotaLimitGB",
      "calibration"
    ],
    (res) => {
      cachedDailyUploaded = res.dailyUploaded || {};
      cachedDailyOverhead = res.dailyOverhead || {};
      cachedDailyUsage = res.dailyUsage || {};
      cachedDailyEstimated = res.dailyEstimated || {};
      cachedDailyExact = res.dailyExact || {};
      cachedLimitGB = res.quotaLimitGB || 140;
      cachedLastReset = res.lastReset || Date.now();
      cachedCalibration = res.calibration > 0 ? res.calibration : 1;

      document.getElementById("limitInput").value = cachedLimitGB;
      document.getElementById("calibrationInput").value = cachedCalibration;
      document.getElementById("sinceDate").textContent =
        "Reset: " + new Date(cachedLastReset).toLocaleDateString();

      // Only build the date dropdowns once so a reset or limit change
      // doesn't wipe the custom range the user picked.
      if (!datesInitialized) {
        const recordedDates = Object.keys(cachedDailyUsage).sort();
        const earliestKey = recordedDates[0] || todayKey;
        const earliestYear = parseInt(earliestKey.slice(0, 4), 10);
        initDateDropdowns("start", earliestKey, earliestYear);
        initDateDropdowns("end", todayKey, earliestYear);
        datesInitialized = true;
      }

      renderList();
    }
  );
}

document.getElementById("periodSelect").addEventListener("change", renderList);
["startDay", "startMonth", "startYear", "endDay", "endMonth", "endYear"].forEach((id) => {
  document.getElementById(id).addEventListener("change", renderList);
});
document.getElementById("searchInput").addEventListener("input", renderList);
document.getElementById("minSizeSelect").addEventListener("change", renderList);

document.getElementById("resetBtn").addEventListener("click", () => {
  if (confirm("Clear all recorded history and start a fresh quota cycle?")) {
    chrome.runtime.sendMessage({ type: "RESET_QUOTA" }, () => loadAndRender());
  }
});

// Apply the bundle size as soon as the user types it (debounced), not only on
// blur/Enter: the popup often closes before a "change" event ever fires.
let limitTimer = null;
function applyLimit(raw) {
  const val = parseFloat(raw);
  if (val > 0 && val !== cachedLimitGB) {
    chrome.runtime.sendMessage({ type: "SET_LIMIT", limitGB: val }, () => loadAndRender());
  }
}
const limitInput = document.getElementById("limitInput");
limitInput.addEventListener("input", (e) => {
  clearTimeout(limitTimer);
  const raw = e.target.value;
  limitTimer = setTimeout(() => applyLimit(raw), 400);
});
limitInput.addEventListener("change", (e) => {
  clearTimeout(limitTimer);
  applyLimit(e.target.value);
});

document.getElementById("calibrationInput").addEventListener("change", (e) => {
  const val = parseFloat(e.target.value);
  if (val > 0 && val <= 10) {
    chrome.runtime.sendMessage({ type: "SET_CALIBRATION", factor: val }, () => loadAndRender());
  } else {
    e.target.value = cachedCalibration;
  }
});

// Auto-refresh UI in real time whenever background.js saves new traffic
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") return;

  let shouldRender = false;
  if (changes.dailyUsage) {
    cachedDailyUsage = changes.dailyUsage.newValue || {};
    shouldRender = true;
  }
  if (changes.dailyEstimated) {
    cachedDailyEstimated = changes.dailyEstimated.newValue || {};
    shouldRender = true;
  }
  if (changes.dailyExact) {
    cachedDailyExact = changes.dailyExact.newValue || {};
    shouldRender = true;
  }
  if (changes.dailyUploaded) {
    cachedDailyUploaded = changes.dailyUploaded.newValue || {};
    shouldRender = true;
  }
  if (changes.dailyOverhead) {
    cachedDailyOverhead = changes.dailyOverhead.newValue || {};
    shouldRender = true;
  }
  if (changes.quotaLimitGB) {
    cachedLimitGB = changes.quotaLimitGB.newValue || 140;
    document.getElementById("limitInput").value = cachedLimitGB;
    shouldRender = true;
  }
  if (changes.calibration) {
    cachedCalibration = changes.calibration.newValue > 0 ? changes.calibration.newValue : 1;
    document.getElementById("calibrationInput").value = cachedCalibration;
    shouldRender = true;
  }
  if (changes.lastReset) {
    cachedLastReset = changes.lastReset.newValue || Date.now();
    document.getElementById("sinceDate").textContent =
      "Reset: " + new Date(cachedLastReset).toLocaleDateString();
    shouldRender = true;
  }

  if (shouldRender) renderList();
});

loadAndRender();
