// Runs in the page's own JavaScript world (manifest "world": "MAIN") so it can
// wrap RTCPeerConnection. WebRTC media (Google Meet, Zoom/Teams on the web, etc.)
// never goes through chrome.webRequest, so we read the connection's own byte
// counters via getStats() and report the growth, split into bytes sent and
// received, to webrtc-bridge.js. Calls whose other end is on the local network
// (casting, LAN calls) are skipped because they never reach the ISP.
(() => {
  "use strict";

  const Native = window.RTCPeerConnection;
  if (!Native || Native.__quotaTrackerWrapped) return;

  const MSG_SOURCE = "quota-tracker-webrtc";
  const POLL_MS = 3000;

  // Same rule as isPrivateHost() in background.js (page and extension code can't share files).
  function isPrivateHost(host) {
    host = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
    if (!host) return false;
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
    if (host.includes(":")) return host === "::1" || /^f[cd]/.test(host) || /^fe[89ab]/.test(host);
    const m = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (m) {
      const a = Number(m[1]);
      const b = Number(m[2]);
      return (
        a === 0 || a === 10 || a === 127 ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168)
      );
    }
    return !host.includes(".");
  }

  const states = new WeakMap(); // RTCPeerConnection -> { pc, last: Map(id -> { total, sent }) }
  const active = new Set();
  let timer = null;

  function report({ total, sent }) {
    if (total > 0) window.postMessage({ source: MSG_SOURCE, bytes: total, sent }, "*");
  }

  // Is the remote end of this candidate pair on the local network?
  function pairIsLocal(pair, byId) {
    const remote = pair && byId.get(pair.remoteCandidateId);
    const address = remote && (remote.address || remote.ip);
    return !!address && isPrivateHost(address);
  }

  // Bytes sent / sent + received since the last poll for one peer connection.
  async function pollPeer(state) {
    let stats;
    try {
      stats = await state.pc.getStats();
    } catch (_) {
      return { total: 0, sent: 0 };
    }

    const byId = new Map();
    const transports = [];
    const pairs = [];
    stats.forEach((r) => {
      byId.set(r.id, r);
      if (r.type === "transport") transports.push(r);
      else if (r.type === "candidate-pair" && (r.nominated || r.selected)) pairs.push(r);
    });

    // One transport report covers all media + data channels on it, so summing
    // transports avoids double counting. Fall back to candidate pairs if absent.
    const source = transports.length ? transports : pairs;
    let total = 0;
    let sent = 0;
    for (const r of source) {
      const nowSent = r.bytesSent || 0;
      const nowTotal = nowSent + (r.bytesReceived || 0);
      const prev = state.last.get(r.id) || { total: 0, sent: 0 };
      state.last.set(r.id, { total: nowTotal, sent: nowSent });

      const local =
        r.type === "transport"
          ? pairIsLocal(byId.get(r.selectedCandidatePairId), byId)
          : pairIsLocal(r, byId);
      if (local) continue;

      if (nowTotal > prev.total) total += nowTotal - prev.total;
      if (nowSent > prev.sent) sent += nowSent - prev.sent;
    }
    return { total, sent };
  }

  async function pollAll() {
    const results = await Promise.all([...active].map(pollPeer));
    report({
      total: results.reduce((sum, r) => sum + r.total, 0),
      sent: results.reduce((sum, r) => sum + r.sent, 0)
    });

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
