/**
 * Quarry — 采集中继（隔离世界）
 *
 * 和 content/bridge.js 一样只做转发：扩展的消息 → 页面主世界的采集器 → 结果带回去。
 * 单独一份，免得采集和推送两条链路互相牵制。
 */
(() => {
  // 标记是个「还连着扩展吗」的函数：插件重载后留下的孤儿实例不再挡住新实例（隔离世界的全局页面看不到）
  const prevBridge = window.__quarryCollectBridge;
  if (typeof prevBridge === "function" && prevBridge()) return;
  window.__quarryCollectBridge = () => {
    try {
      return !!(chrome.runtime && chrome.runtime.id);
    } catch (e) {
      return false;
    }
  };

  // S5：协议 4。来源字符串换了新名字（旧版采集器收不到、它换掉的 postMessage 包装也拦不到）；
  // 请求带后台给的一次性 req 密钥，回包必须带同一轮的 reply 密钥才算数，页面伪造的采集结果一律丢掉
  const SRC_IN = "quarry-collect-result"; // 采集器发回来的
  const SRC_OUT = "quarry-collect-req"; // 发给采集器的
  const BRIDGE_PROTOCOL = 4;

  // id -> { done, reply }
  const pending = new Map();
  let seq = 0;

  function randomId() {
    try {
      const a = new Uint32Array(2);
      crypto.getRandomValues(a);
      return a[0].toString(36) + a[1].toString(36);
    } catch (e) {
      return Math.random().toString(36).slice(2);
    }
  }

  window.addEventListener("message", (ev) => {
    if (ev.source !== window || ev.origin !== location.origin) return;
    const data = ev.data;
    if (!data || data.source !== SRC_IN || typeof data.id !== "string") return;
    const entry = pending.get(data.id);
    if (!entry) return;
    if (typeof data.key === "string" && data.key === entry.reply) {
      pending.delete(data.id);
      const result = data.result && typeof data.result === "object" ? data.result : null;
      entry.done(result || { ok: false, error: "采集器没有返回结果" });
      return;
    }
    // 采集器说「还没上膛」：不带密钥，只能让后台重新上膛再发
    if (data.unarmed === true && !data.key) {
      pending.delete(data.id);
      entry.done({ ok: false, unarmed: true, error: "采集脚本没有对上本轮密钥" });
    }
    // 其余（没带密钥、密钥不对）一律当作伪造的回包丢掉
  });

  function ask(type, payload, timeout, keys) {
    const id = "c" + ++seq + "_" + randomId();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve(null);
      }, timeout);
      pending.set(id, {
        reply: keys.reply,
        done: (result) => {
          clearTimeout(timer);
          resolve(result);
        }
      });
      window.postMessage({ ...payload, source: SRC_OUT, id, type, key: keys.req }, "*");
    });
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg !== "object") return;

    // 只回答「中继在不在」。采集器（主世界）的版本由后台直接用 executeScript 探测，不再经过页面消息
    if (msg.type === "quarry:collect-ping") {
      sendResponse({ ok: true, bridge: BRIDGE_PROTOCOL, href: location.href });
      return false;
    }

    if (msg.type === "quarry:collect") {
      const keys = msg.keys && typeof msg.keys === "object" ? msg.keys : null;
      if (!keys || typeof keys.req !== "string" || typeof keys.reply !== "string" || !keys.req || !keys.reply) {
        sendResponse({ ok: false, error: "缺少本轮通道密钥：扩展和页面脚本版本不一致，刷新页面后再采" });
        return false;
      }
      ask("collect", { url: msg.url }, 120000, keys).then((res) => {
        sendResponse(res || { ok: false, error: "页面读取超时，可能是页面结构变了" });
      });
      return true;
    }
  });
})();
