// Runs in the extension's isolated content-script world. Receives byte counts
// posted by webrtc-hook.js (which runs in the page world) and forwards them,
// batched, to the background service worker.
(() => {
  "use strict";

  const MSG_SOURCE = "quota-tracker-webrtc";
  const FLUSH_MS = 5000;
  const MAX_CHUNK_BYTES = 256 * 1024 * 1024; // ignore absurd single reports

  let pending = 0;
  let timer = null;

  function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (pending <= 0) return;

    const bytes = pending;
    pending = 0;
    try {
      chrome.runtime.sendMessage({ type: "WEBRTC_BYTES", bytes }).catch(() => {});
    } catch (_) {
      // Extension was reloaded or updated; this page's script is orphaned.
    }
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== MSG_SOURCE) return;

    const bytes = data.bytes;
    if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0 || bytes > MAX_CHUNK_BYTES) {
      return;
    }

    pending += bytes;
    if (!timer) timer = setTimeout(flush, FLUSH_MS);
  });

  window.addEventListener("pagehide", flush);
})();
