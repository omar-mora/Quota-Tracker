// Runs in the page's own JavaScript world (manifest "world": "MAIN") so it can
// wrap RTCPeerConnection. WebRTC media (Google Meet, Zoom/Teams on the web, etc.)
// never goes through chrome.webRequest, so we read the connection's own byte
// counters via getStats() and report the growth to webrtc-bridge.js.
(() => {
  "use strict";

  const Native = window.RTCPeerConnection;
  if (!Native || Native.__quotaTrackerWrapped) return;

  const MSG_SOURCE = "quota-tracker-webrtc";
  const POLL_MS = 3000;

  const states = new WeakMap(); // RTCPeerConnection -> { pc, last: Map(id -> total) }
  const active = new Set();
  let timer = null;

  function report(bytes) {
    if (bytes > 0) window.postMessage({ source: MSG_SOURCE, bytes }, "*");
  }

  // Bytes sent + received since the last poll for one peer connection.
  async function pollPeer(state) {
    let stats;
    try {
      stats = await state.pc.getStats();
    } catch (_) {
      return 0;
    }

    const transports = [];
    const pairs = [];
    stats.forEach((r) => {
      if (r.type === "transport") transports.push(r);
      else if (r.type === "candidate-pair" && (r.nominated || r.selected)) pairs.push(r);
    });

    // One transport report covers all media + data channels on it, so summing
    // transports avoids double counting. Fall back to candidate pairs if absent.
    const source = transports.length ? transports : pairs;
    let delta = 0;
    for (const r of source) {
      const total = (r.bytesSent || 0) + (r.bytesReceived || 0);
      const prev = state.last.get(r.id) || 0;
      if (total > prev) delta += total - prev;
      state.last.set(r.id, total);
    }
    return delta;
  }

  async function pollAll() {
    const results = await Promise.all([...active].map(pollPeer));
    report(results.reduce((sum, n) => sum + n, 0));

    for (const state of [...active]) {
      if (state.pc.signalingState === "closed") active.delete(state);
    }
    if (active.size === 0 && timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function track(pc) {
    const state = { pc, last: new Map() };
    states.set(pc, state);
    active.add(state);
    if (!timer) timer = setInterval(pollAll, POLL_MS);
  }

  class TrackedPeerConnection extends Native {
    constructor(...args) {
      super(...args);
      try {
        track(this);
      } catch (_) {}
    }

    close() {
      // Grab a final snapshot just before the connection goes away.
      try {
        const state = states.get(this);
        if (state) pollPeer(state).then(report);
      } catch (_) {}
      return super.close();
    }
  }

  Object.defineProperty(TrackedPeerConnection, "name", { value: Native.name });
  Object.defineProperty(TrackedPeerConnection, "__quotaTrackerWrapped", { value: true });

  window.RTCPeerConnection = TrackedPeerConnection;
  if (window.webkitRTCPeerConnection) window.webkitRTCPeerConnection = TrackedPeerConnection;
})();
