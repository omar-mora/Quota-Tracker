let cachedDailyUsage = {};
let cachedLimitGB = 140;
let cachedLastReset = Date.now();

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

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

function initDateDropdowns(prefix, defaultDateKey) {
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
  for (let y = currentYear - 1; y <= currentYear + 1; y++) {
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

function aggregateByPeriod(periodValue) {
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

  for (const [dateKey, domains] of Object.entries(cachedDailyUsage)) {
    if (startKey && dateKey < startKey) continue;
    if (endKey && dateKey > endKey) continue;
    for (const [domain, bytes] of Object.entries(domains)) {
      totals[domain] = (totals[domain] || 0) + bytes;
    }
  }
  return totals;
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
  document.getElementById("barFill").style.width = `${pct}%`;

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
    row.innerHTML = `
      <span class="domain" title="${domain}">${domain}</span>
      <span class="size">${formatBytes(bytes)}</span>
    `;
    list.appendChild(row);
  }
}

function loadAndRender() {
  const todayKey = getDateKey(new Date());
  initDateDropdowns("start", todayKey);
  initDateDropdowns("end", todayKey);

  chrome.storage.local.get(["dailyUsage", "lastReset", "quotaLimitGB"], (res) => {
    cachedDailyUsage = res.dailyUsage || {};
    cachedLimitGB = res.quotaLimitGB || 140;
    cachedLastReset = res.lastReset || Date.now();

    document.getElementById("limitInput").value = cachedLimitGB;
    document.getElementById("sinceDate").textContent =
      "Reset: " + new Date(cachedLastReset).toLocaleDateString();

    const recordedDates = Object.keys(cachedDailyUsage).sort();
    const earliestKey = recordedDates[0] || todayKey;
    initDateDropdowns("start", earliestKey);
    initDateDropdowns("end", todayKey);

    renderList();
  });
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

document.getElementById("limitInput").addEventListener("change", (e) => {
  const val = parseFloat(e.target.value);
  if (val > 0) {
    chrome.runtime.sendMessage({ type: "SET_LIMIT", limitGB: val }, () => loadAndRender());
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
  if (changes.quotaLimitGB) {
    cachedLimitGB = changes.quotaLimitGB.newValue || 140;
    document.getElementById("limitInput").value = cachedLimitGB;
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
