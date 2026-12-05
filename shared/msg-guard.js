/**
 * Quarry 采集器 — 消息鉴权与主世界一次性密钥
 *
 * service worker 只接受扩展页面发来的特权消息；页面按钮等内容脚本只能发采集相关请求。
 * 主世界采集器和隔离世界中继之间的请求 / 回包各带一段一次性密钥，避免网页伪造结果。
 */

/** 扩展自己的页面（设置、工具栏弹窗、offscreen） */
export function isFromExtensionPage(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  const base = chrome.runtime.getURL("");
  const url = typeof sender.url === "string" ? sender.url : "";
  if (!url.startsWith(base)) return false;
  if (
    typeof sender.origin === "string" &&
    sender.origin &&
    sender.origin !== "null" &&
    !base.startsWith(sender.origin)
  ) {
    return false;
  }
  return true;
}

/** Quarry 自己的内容脚本：标签页顶层框架、网页地址 */
export function isFromContentScript(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  if (!sender.tab || typeof sender.tab.id !== "number" || sender.tab.id < 0) return false;
  if (sender.frameId != null && sender.frameId !== 0) return false;
  const url = typeof sender.url === "string" ? sender.url : "";
  return /^https?:\/\//i.test(url);
}

export const COLLECTOR_ARM_EVENT = "quarry:collector-arm";
export const COLLECTOR_PROBE_EVENT = "quarry:collector-probe";

export function randomKey() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// 下面两个函数会被 executeScript 序列化后注入页面主世界执行，必须自包含。
function dispatchArmInPage(eventName, req, reply) {
  const box = { req, reply, ok: false, version: 0 };
  try {
    window.dispatchEvent(new CustomEvent(eventName, { detail: box }));
  } catch (e) {
    /* ignore */
  }
  return { ok: box.ok === true, version: Number(box.version) || 0 };
}

function dispatchProbeInPage(eventName) {
  const box = {};
  try {
    window.dispatchEvent(new CustomEvent(eventName, { detail: box }));
  } catch (e) {
    /* ignore */
  }
  return Number(box.version) || 0;
}

/** 给标签页顶层框架里的主世界采集器上膛 */
export async function armMainWorld(tabId, eventName) {
  if (tabId == null) return null;
  const keys = { req: randomKey(), reply: randomKey() };
  try {
    const [hit] = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: dispatchArmInPage,
      args: [eventName, keys.req, keys.reply]
    });
    const r = hit && hit.result;
    return r && r.ok ? { req: keys.req, reply: keys.reply, version: r.version || 0 } : null;
  } catch (e) {
    return null;
  }
}

/** 问主世界采集器的版本号（不存在返回 0） */
export async function probeMainWorld(tabId, eventName) {
  if (tabId == null) return 0;
  try {
    const [hit] = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: dispatchProbeInPage,
      args: [eventName]
    });
    return Number(hit && hit.result) || 0;
  } catch (e) {
    return 0;
  }
}
