/**
 * Quarry offscreen download helper.
 *
 * MV3 service workers cannot create object URLs. The background sends a zip
 * Blob here over BroadcastChannel; this page returns a temporary blob URL.
 */

const CHANNEL = "quarry-offscreen-download";
const KEEP_MS = 10 * 60 * 1000;

const channel = new BroadcastChannel(CHANNEL);
const urls = new Map();

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message && message.type === "quarry:offscreen-ping") {
    sendResponse({ ok: true });
  }
  return false;
});

channel.addEventListener("message", (event) => {
  const message = event.data;
  if (!message || !message.id) return;

  if (message.type === "revoke") {
    const url = urls.get(message.id);
    if (!url) return;
    try {
      URL.revokeObjectURL(url);
    } catch (error) {
      /* the browser may already have released it */
    }
    urls.delete(message.id);
    return;
  }

  if (message.type !== "zip") return;

  let url = "";
  try {
    url = URL.createObjectURL(message.blob);
  } catch (error) {
    channel.postMessage({
      type: "zip-error",
      id: message.id,
      error: String((error && error.message) || error) || "生成下载地址失败"
    });
    return;
  }

  urls.set(message.id, url);
  channel.postMessage({ type: "zip-ready", id: message.id, url });

  setTimeout(() => {
    const old = urls.get(message.id);
    if (!old) return;
    try {
      URL.revokeObjectURL(old);
    } catch (error) {
      /* the browser may already have released it */
    }
    urls.delete(message.id);
  }, KEEP_MS);
});
