/**
 * Quarry 采集器 — 采集时给媒体 CDN 补 Referer（S8）
 *
 * 公众号视频（mpvideo.qpic.cn）等 CDN 有防盗链，后台下载素材时要带上平台首页作 Referer 才给。
 * 以前是 manifest 里一直开着的静态规则集，用户平时刷这些网站时，网页自己发的 CDN 请求也会被改写。
 *
 * 现在改成「会话规则 + 按需启用」：
 *   - 规则内容仍以 rules/media-referer.json 为准（五个 CDN、各自的 Referer）；
 *   - 加载时给每条规则补上 initiatorDomains = [扩展自己的 id] 和 tabIds = [TAB_ID_NONE]，
 *     只匹配 Quarry 后台（service worker）自己发出的请求，网页、标签页里的请求一律不碰；
 *   - 只在采集下载期间启用：acquire 计数从 0 变 1 时加上，release 回到 0 时撤掉；
 *   - service worker 启动时 clearMediaReferer() 清一次，防止上一个实例被回收时没来得及撤。
 * 所有增删排成一条队列串行执行，「撤」和「加」不会乱序。
 */

const RULES_PATH = "rules/media-referer.json";

let cachedRules = null;
let users = 0;
let queue = Promise.resolve();

function dnr() {
  return typeof chrome !== "undefined" &&
    chrome.declarativeNetRequest &&
    typeof chrome.declarativeNetRequest.updateSessionRules === "function"
    ? chrome.declarativeNetRequest
    : null;
}

async function loadRules() {
  if (cachedRules) return cachedRules;
  const res = await fetch(chrome.runtime.getURL(RULES_PATH));
  const list = await res.json();
  const noTab = chrome.tabs && typeof chrome.tabs.TAB_ID_NONE === "number" ? chrome.tabs.TAB_ID_NONE : -1;
  cachedRules = (Array.isArray(list) ? list : []).map((rule) => ({
    ...rule,
    condition: {
      ...(rule.condition || {}),
      initiatorDomains: [chrome.runtime.id],
      tabIds: [noTab]
    }
  }));
  return cachedRules;
}

function apply(on) {
  queue = queue
    .then(async () => {
      const api = dnr();
      if (!api) return;
      const rules = await loadRules();
      const ids = rules.map((r) => r.id);
      // 先删后加：同 id 的旧规则（上一个 SW 实例留下的）不会让 addRules 报重复
      await api.updateSessionRules(on ? { removeRuleIds: ids, addRules: rules } : { removeRuleIds: ids });
    })
    .catch(() => {
      /* 规则加不上只影响个别防盗链素材，下载照常尝试 */
    });
  return queue;
}

/** 开始下载素材前调用；与 releaseMediaReferer 成对使用 */
export async function acquireMediaReferer() {
  users += 1;
  if (users === 1) return apply(true);
  return queue;
}

/** 下载结束（成功、失败、取消都要调）后调用 */
export function releaseMediaReferer() {
  if (users <= 0) return queue;
  users -= 1;
  if (users === 0) return apply(false);
  return queue;
}

/** service worker 启动时调用：此时没有任何采集在跑，撤掉可能残留的会话规则 */
export function clearMediaReferer() {
  users = 0;
  return apply(false);
}
