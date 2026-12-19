// Runs in the page's own JavaScript world (manifest "world": "MAIN") so it can
// wrap WebSocket. Messages sent over a WebSocket never show up as separate web
// requests, so chat apps (WhatsApp Web, Discord), live dashboards and some
// streaming sites would otherwise be invisible after their first handshake.
// We count the size of every message in each direction and report the totals,
// batched, to webrtc-bridge.js. Sockets to the local network are skipped.
//
// Limits: only sockets created on the page itself (not inside Web Workers) are
// seen, sizes are those of the decoded messages (a socket that negotiated
// compression sent fewer bytes on the wire), and ping/close frames are ignored.
(() => {
  "use strict";

  const Native = window.WebSocket;
  if (!Native || Native.__quotaTrackerWrapped) return;

  const MSG_SOURCE = "quota-tracker-ws";
  const FLUSH_MS = 3000;
  // Per-message framing: client frames carry a 2-byte header plus a 4-byte mask;
  // server frames are usually a 2-4 byte header.
  const FRAME_SENT = 6;
  const FRAME_RECEIVED = 4;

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

  function utf8Length(str) {
    let bytes = 0;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      if (c < 0x80) bytes += 1;
      else if (c < 0x800) bytes += 2;
      else if (c >= 0xd800 && c <= 0xdbff) {
        bytes += 4; // surrogate pair
        i++;
      } else bytes += 3;
    }
    return bytes;
  }

  function payloadSize(data) {
    if (typeof data === "string") return utf8Length(data);
    if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) return data.byteLength;
    if (typeof Blob !== "undefined" && data instanceof Blob) return data.size;
    return 0;
  }

  let sent = 0;
  let received = 0;
  let timer = null;

  function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (sent + received > 0) {
      window.postMessage({ source: MSG_SOURCE, sent, received }, "*");
      sent = 0;
      received = 0;
    }
  }

  function add(sentBytes, receivedBytes) {
    sent += sentBytes;
    received += receivedBytes;
    if (!timer) timer = setTimeout(flush, FLUSH_MS);
  }

  const localSockets = new WeakSet();

  class TrackedWebSocket extends Native {
    constructor(...args) {
      super(...args);
      try {
        if (isPrivateHost(new URL(this.url).hostname)) {
          localSockets.add(this);
          return;
        }
      } catch (_) {}
      this.addEventListener("message", (event) => {
        add(0, payloadSize(event.data) + FRAME_RECEIVED);
      });
    }

    send(data) {
      const result = super.send(data); // throws (and counts nothing) if the socket isn't open
      if (!localSockets.has(this)) add(payloadSize(data) + FRAME_SENT, 0);
      return result;
    }
  }

  Object.defineProperty(TrackedWebSocket, "name", { value: Native.name });
  Object.defineProperty(TrackedWebSocket, "__quotaTrackerWrapped", { value: true });

  window.WebSocket = TrackedWebSocket;

  window.addEventListener("pagehide", flush);
})();
