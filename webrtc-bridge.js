// Runs in the extension's isolated content-script world. Receives byte counts
// posted by webrtc-hook.js and websocket-hook.js (which run in the page world)
// and forwards them, batched, to the background service worker.
(() => {
  "use strict";

  const RTC_SOURCE = "quota-tracker-webrtc";
  const WS_SOURCE = "quota-tracker-ws";
  const FLUSH_MS = 5000;
  const MAX_CHUNK_BYTES = 256 * 1024 * 1024; // ignore absurd single reports

  const pending = { rtcBytes: 0, rtcSent: 0, wsSent: 0, wsReceived: 0 };
  let timer = null;

  function send(message) {
    try {
      chrome.runtime.sendMessage(message).catch(() => {});
    } catch (_) {
      // Extension was reloaded or updated; this page's script is orphaned.
    }
  }

  function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (pending.rtcBytes > 0) {
      send({ type: "WEBRTC_BYTES", bytes: pending.rtcBytes, sent: pending.rtcSent });
    }
    if (pending.wsSent + pending.wsReceived > 0) {
      send({ type: "WS_BYTES", sent: pending.wsSent, received: pending.wsReceived });
    }
    pending.rtcBytes = pending.rtcSent = pending.wsSent = pending.wsReceived = 0;
  }

  function valid(n) {
    return typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= MAX_CHUNK_BYTES;
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data) return;

    if (data.source === RTC_SOURCE) {
      if (!valid(data.bytes) || data.bytes === 0) return;
      pending.rtcBytes += data.bytes;
      if (valid(data.sent)) pending.rtcSent += Math.min(data.sent, data.bytes);
    } else if (data.source === WS_SOURCE) {
      if (!valid(data.sent) || !valid(data.received) || data.sent + data.received === 0) return;
      pending.wsSent += data.sent;
      pending.wsReceived += data.received;
    } else {
      return;
    }

    if (!timer) timer = setTimeout(flush, FLUSH_MS);
  });

  window.addEventListener("pagehide", flush);
})();
