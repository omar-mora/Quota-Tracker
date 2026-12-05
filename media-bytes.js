// Runs in the extension's isolated content-script world, in every frame.
//
// Chromium keeps, per <video>/<audio> element, a count of the bytes its decoders
// have consumed (webkitVideoDecodedByteCount / webkitAudioDecodedByteCount). For
// players that fetch media in responses with no reported size, this is a far
// better measure than a fixed guess per request. Every few seconds we report how
// much those counters grew; background.js uses it to correct guessed media sizes.
(() => {
  "use strict";

  const REPORT_MS = 5000;
  const MAX_CHUNK_BYTES = 256 * 1024 * 1024; // ignore absurd single reports

  const lastTotal = new WeakMap(); // media element -> last total we saw
  let timer = null;

  function decodedTotal(el) {
    return (el.webkitVideoDecodedByteCount || 0) + (el.webkitAudioDecodedByteCount || 0);
  }

  // Start counting from "now" so bytes decoded before we noticed the element are
  // not reported. Live streams (camera, WebRTC calls) are skipped on purpose:
  // the WebRTC hook already counts those from the connection's own statistics.
  function sight(el) {
    if (!(el instanceof HTMLMediaElement) || el.srcObject) return;
    if (!lastTotal.has(el)) lastTotal.set(el, decodedTotal(el));
    ensureTimer();
  }

  function sample() {
    const elements = document.querySelectorAll("video, audio");
    if (elements.length === 0) {
      clearInterval(timer);
      timer = null;
      return;
    }

    let delta = 0;
    for (const el of elements) {
      if (el.srcObject) continue;
      const now = decodedTotal(el);
      if (!lastTotal.has(el)) {
        lastTotal.set(el, now);
        continue;
      }
      const prev = lastTotal.get(el);
      // A smaller number means the element loaded new media and its counter restarted.
      delta += now >= prev ? now - prev : now;
      lastTotal.set(el, now);
    }

    if (delta > 0 && delta <= MAX_CHUNK_BYTES) {
      try {
        chrome.runtime.sendMessage({ type: "MEDIA_BYTES", bytes: delta }).catch(() => {});
      } catch (_) {
        // Extension was reloaded or updated; this page's script is orphaned.
      }
    }
  }

  function ensureTimer() {
    if (!timer) timer = setInterval(sample, REPORT_MS);
  }

  // Media events don't bubble, so listen in the capture phase on the document.
  for (const type of ["loadstart", "play", "playing"]) {
    document.addEventListener(type, (event) => sight(event.target), true);
  }

  // Elements that already exist (or were already playing) when the page loaded.
  function scanExisting() {
    for (const el of document.querySelectorAll("video, audio")) sight(el);
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", scanExisting, { once: true });
  } else {
    scanExisting();
  }

  // Report what we have when the page is hidden or closed.
  window.addEventListener("pagehide", sample);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") sample();
  });
})();
