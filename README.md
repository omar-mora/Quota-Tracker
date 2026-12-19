# Quota Tracker

A lightweight, privacy-first Manifest V3 browser extension for Chromium browsers (Brave, Chrome, Edge) that tracks internet data consumption per website, displays a live-filling quota gauge on your toolbar, and lets you reset usage on your exact ISP recharge cycle.

## Features
- **Per-Website Bandwidth Breakdown:** Ranks domains by data consumed (`B`, `KB`, `MB`, `GB`) and attributes media CDN traffic (e.g., `googlevideo.com`) to the active tab's site.
- **Live Toolbar Quota Gauge:** Dynamically draws a circular progress ring on the extension icon using `OffscreenCanvas` that fills up as you use data and changes color gradually, from green through yellow and orange to red, as you approach your bundle limit.
- **One-Click Recharge Reset & Custom Date Ranges:** Reset counters whenever you renew your ISP quota, or filter consumption by **Today**, **Last 7 Days**, **Last 30 Days**, or a **Custom Date Range**.
- **Domain & Size Filters:** Search specific websites or filter out minor background traffic (`> 1 MB`, `> 10 MB`, `> 100 MB`, `> 1 GB`).
- **Desktop Quota Alerts:** Triggers native OS notifications at **80%** and **90%** bundle usage.
- **Video Calls (WebRTC):** Counts Google Meet and other browser-based calls (Zoom/Teams on the web, etc.) by reading each connection's own byte counters, since this traffic never appears in normal web requests.
- **Measured Video Playback:** Corrects the size of streamed video and audio using the player's own decoded-byte counters, instead of a fixed guess per request.
- **Calibration Factor:** Counts are estimates, so you can set a multiplier to match your ISP's meter (see below).
- **100% Local & Zero Telemetry:** All usage logs are stored locally via `chrome.storage.local`—no external servers, analytics, or tracking.

## Installation (Brave / Chrome / Edge)
1. Clone or download this repository:
   ```bash
   git clone https://github.com/omar-mora/Quota-Tracker.git
   ```
2. Open `brave://extensions` or `chrome://extensions` in your browser.
3. Enable **Developer mode** in the top-right corner.
4. Click **Load unpacked** and select the cloned `Quota-Tracker` folder.
5. Pin **Quota Tracker** to your toolbar and set your monthly **Bundle (GB)** limit.

## How It Works
- Listens passively to `chrome.webRequest.onCompleted` headers (`Content-Length`) excluding cached responses (`details.fromCache`).
- A small content script wraps `RTCPeerConnection` on web pages and reports the growth of its `getStats()` byte counters (sent + received) for calls. This is why the extension injects scripts into pages, even though it never reads page content.
- Uploads: request bodies are counted from `onBeforeRequest` (falling back to the `Content-Length` header) and shown as `↑` next to the `↓` download share in the popup.
- A second page script wraps `WebSocket` and counts message sizes in both directions, batched every few seconds.
- Traffic to local addresses (`localhost`, `*.local`, `10.x`, `172.16-31.x`, `192.168.x`, link-local, IPv6 private ranges and single-label hostnames) is skipped, since it never uses the ISP quota. Rows recorded before v1.6.0 stay until you press Reset.
- Buckets daily byte totals by calendar date (`YYYY-MM-DD`) in `chrome.storage.local` for fast rolling-window and custom date queries.

## Accuracy & Calibration
Usage is estimated from response headers, so it will not match your ISP's meter exactly. It does not include TLS overhead, other browsers, or other devices (a browser extension cannot see them). Video calls are counted from WebRTC statistics, which measure media payload only (no packet headers), so they read slightly low. Where `Content-Length` is missing, a per-resource-type estimate is used.

**Estimated share.** Many sites compress responses on the fly and send no `Content-Length`, and the browser doesn't expose the real transfer size to extensions. For those responses a fixed per-file-type guess is used (for example 18 KB per script). Under the progress bar the popup shows what share of the counted traffic was guessed (`~62% of counted traffic is estimated`), and sites that are mostly guessed are marked with `~`. The higher the share, the less the total should be trusted, and the more likely it reads low. The share is measured only over traffic recorded since this feature was added (v1.4.0), and Reset clears it with everything else.

**Video and audio players.** Many players (YouTube's current one, for example) download media in responses that report no size, which would otherwise be counted as a fixed 256 KB guess per request. A small content script reads the byte counters Chromium keeps on each page's `<video>`/`<audio>` elements (`webkitVideoDecodedByteCount` and `webkitAudioDecodedByteCount`) and reports how much grew every few seconds. For a tab whose media was mostly guessed, the guessed part is corrected to add up to that measured total, and those bytes then count as measured instead of estimated. Tabs whose media sizes were reported exactly are left alone, and live streams (calls, camera) are skipped because the WebRTC counters already cover them. Limits: the counters measure what the player has decoded, so video that was downloaded ahead but not yet played is only counted once it plays; when several frames of one tab play media at the same time the correction is shared between them; and the counters are a non-standard Chromium feature.

**Uploads, WebSockets and header overhead (v1.6.0).** Uploads count the request body plus request headers; these show under `↑`. WebSocket messages are counted in both directions, plus a few bytes of framing per message. Limits: sockets opened inside Web Workers are not seen, and sizes are those of decoded messages, so a socket using compression reads slightly high. HTTP header bytes are added as their own "overhead" bucket, shown as `incl. ~X header overhead`. Modern HTTP/2 and HTTP/3 compress headers, and the browser does not say which protocol was used, so raw header size is multiplied by `HEADER_WIRE_FACTOR = 0.3` in `background.js`; adjust it if you want. Overhead is separate from the estimated share, so it doesn't change that percentage.

To calibrate: compare the total shown in the popup with your ISP's usage figure, then set **Calibration ×** to `current factor × (ISP figure ÷ popup figure)`. For example, at 1.00, if the popup shows 40 GB and your ISP says 46 GB, enter `1.15`. Raw counts are stored untouched; the factor is only applied when displaying and checking alerts.

## License
MIT
