/**
 * Quarry — 页面采集引擎
 *
 * 跑在 service worker 里：打开 / 复用标签页，让页面里的采集器读出帖子内容，
 * 把标题、正文以及原图 / 视频地址交给后台打包下载。这里不保存任何素材。
 *
 * 素材尽量取「原图」：小红书去掉 `!xxx` 展示后缀并优先 ci.xiaohongshu.com，
 * Instagram / Facebook 去掉 stp 缩放参数，X 用 name=orig。
 */

import { platformOf, PLATFORMS } from "./platforms.js";
import { normalizeXhsTags } from "./text.js";
import {
  armMainWorld,
  probeMainWorld,
  COLLECTOR_ARM_EVENT,
  COLLECTOR_PROBE_EVENT
} from "./msg-guard.js";

export const MAX_IMAGES = 30;
// 超过这个大小的视频不再塞进 ZIP，后台改用 chrome.downloads 直接下载到磁盘
export const MAX_VIDEO_BYTES = 80 * 1024 * 1024;
const MAX_VIDEOS = 4;
const READ_TIMEOUT = 120000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------ */
/* 链接判断                                                            */
/* ------------------------------------------------------------------ */

const POST_PATTERNS = {
  wechat: [/\/s\/[\w-]+/, /\/s\?/, /\/mp\/appmsg\/show/],
  xhs: [/\/explore\/[0-9a-z]+/i, /\/discovery\/item\//i, /xhslink\.com\//i],
  instagram: [/\/(p|reel|tv)\/[A-Za-z0-9_-]+/],
  x: [/\/status\/\d+/],
  facebook: [
    /\/posts\//,
    /permalink\.php/,
    /story_fbid=/,
    /\/photo/,
    /\/videos\//,
    /\/reel\//,
    /\/watch\/?\?v=/
  ],
  pinterest: [/\/pin\/\d+/, /pin\.it\/[A-Za-z0-9]+/],
  youtube: [
    /\/watch\?(?:[^#]*&)?v=[A-Za-z0-9_-]{6,}/,
    /youtu\.be\/[A-Za-z0-9_-]{6,}/,
    /\/(?:shorts|live|embed)\/[A-Za-z0-9_-]{6,}/
  ],
  tiktok: [
    /\/@[^/]+\/(?:video|photo)\/\d+/,
    /\/v\/\d+\.html/,
    /\/\/(?:vt|vm|t)\.tiktok\.com\//,
    /\/t\/[A-Za-z0-9]+/
  ],
  douyin: [
    /\/(?:video|note|slides)\/\d{8,}/,
    /v\.douyin\.com\//,
    /iesdouyin\.com\/share\/(?:video|note|slides)\//
  ],
  kuaishou: [
    /\/short-video\/[A-Za-z0-9_-]+/,
    /\/photo\/[A-Za-z0-9_-]+/,
    /\/fw\/photo\/[A-Za-z0-9_-]+/,
    /\/\/(?:v|m)\.kuaishou\.com\//,
    /(?:chenzhongtech|gifshow)\.com\//
  ],
  bilibili: [
    /\/video\/(?:BV[A-Za-z0-9]+|av\d+)/i,
    /b23\.tv\/[A-Za-z0-9]+/
  ]
};

export function collectableInfo(url) {
  const platform = platformOf(url);
  if (!platform) {
    return { platform: null, label: "", collectable: false, reason: "这个页面还不在支持列表里" };
  }
  const patterns = POST_PATTERNS[platform.id] || [];
  const collectable = patterns.some((re) => re.test(String(url)));
  return {
    platform,
    label: platform.label,
    collectable,
    reason: collectable ? "" : "当前页面看起来不是一条帖子，先打开具体的那一条"
  };
}

/* ------------------------------------------------------------------ */
/* 标签页                                                              */
/* ------------------------------------------------------------------ */

function samePage(a, b) {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    if (ua.protocol !== ub.protocol || ua.hostname !== ub.hostname) return false;
    const path = (value) => value.replace(/\/+$/, "") || "/";
    if (path(ua.pathname) !== path(ub.pathname)) return false;
    if (/(^|\.)youtube\.com$|^youtu\.be$/i.test(ua.hostname)) {
      return (ua.searchParams.get("v") || "") === (ub.searchParams.get("v") || "");
    }
    if (/(^|\.)bilibili\.com$/i.test(ua.hostname) && /\/video\//i.test(ua.pathname)) {
      return (ua.searchParams.get("p") || "1") === (ub.searchParams.get("p") || "1");
    }
    return true;
  } catch (e) {
    return false;
  }
}

async function waitTabComplete(tabId, timeout = 45000) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab && tab.status === "complete") return tab;
  return new Promise((resolve) => {
    let done = false;
    const finish = async () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      resolve(await chrome.tabs.get(tabId).catch(() => null));
    };
    const listener = (id, info) => {
      if (id === tabId && info.status === "complete") setTimeout(finish, 350);
    };
    chrome.tabs.onUpdated.addListener(listener);
    const timer = setTimeout(finish, timeout);
  });
}

async function settleTab(tabId) {
  let tab = await waitTabComplete(tabId);
  for (let i = 0; i < 3; i += 1) {
    if (!tab) return null;
    const before = tab.url;
    await sleep(800);
    const now = await chrome.tabs.get(tabId).catch(() => null);
    if (!now) return null;
    if (now.status === "loading" || now.url !== before) {
      tab = await waitTabComplete(tabId, 30000);
      continue;
    }
    return now;
  }
  return tab;
}

async function resolveTab(url, tabId) {
  if (tabId) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab && tab.url && samePage(tab.url, url)) return { tab, owned: false };
  }
  const exact = String(url).split("#")[0];
  const hit = await chrome.tabs.query({ url: exact }).catch(() => []);
  if (hit && hit.length) return { tab: hit[0], owned: false };
  const tab = await chrome.tabs.create({ url, active: false });
  return { tab, owned: true };
}

/* ------------------------------------------------------------------ */
/* 页面脚本                                                            */
/* ------------------------------------------------------------------ */

const COLLECTOR_VERSION = 25;
const BRIDGE_PROTOCOL = 4;

async function pingBridge(tabId) {
  try {
    const res = await Promise.race([
      chrome.tabs.sendMessage(tabId, { type: "quarry:collect-ping" }),
      sleep(2500).then(() => null)
    ]);
    return res && res.ok && (res.bridge || 0) >= BRIDGE_PROTOCOL ? res : null;
  } catch (e) {
    return null;
  }
}

function collectorVersion(tabId) {
  return probeMainWorld(tabId, COLLECTOR_PROBE_EVENT);
}

async function ensureBridge(tabId) {
  const [pong, version] = await Promise.all([pingBridge(tabId), collectorVersion(tabId)]);
  if (pong && version >= COLLECTOR_VERSION) return true;
  if (version < COLLECTOR_VERSION) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ["content/collector.js"],
        world: "MAIN"
      });
    } catch (e) {
      /* 受限页面注入不了，下面再探测一次 */
    }
  }
  if (!pong) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ["content/collect-bridge.js"]
      });
    } catch (e) {
      /* ignore */
    }
  }
  for (let i = 0; i < 10; i += 1) {
    await sleep(250);
    const [p, v] = await Promise.all([pingBridge(tabId), collectorVersion(tabId)]);
    if (p && v >= COLLECTOR_VERSION) return true;
  }
  return false;
}

function sendTab(tabId, message, timeout) {
  return Promise.race([
    chrome.tabs.sendMessage(tabId, message),
    sleep(timeout).then(() => {
      throw new Error("页面读得太久，先停在这里");
    })
  ]);
}

async function readPage(tabId, requestedUrl) {
  if (!(await ensureBridge(tabId))) {
    const error = new Error("这个页面读不了，可能不是普通网页，或者需要先登录");
    error.needLogin = true;
    throw error;
  }
  let lastError = null;
  for (let i = 0; i < 3; i += 1) {
    try {
      const keys = await armMainWorld(tabId, COLLECTOR_ARM_EVENT);
      if (!keys) throw new Error("页面里的采集脚本没有响应");
      const res = await sendTab(
        tabId,
        { type: "quarry:collect", keys: { req: keys.req, reply: keys.reply }, url: requestedUrl },
        READ_TIMEOUT
      );
      if (res && res.unarmed) {
        lastError = new Error("页面里的采集脚本没有对上密钥，再试一次");
        await sleep(500);
        continue;
      }
      if (res) return res;
      lastError = new Error("页面没有返回内容");
    } catch (e) {
      lastError = e;
      await sleep(1000);
      await ensureBridge(tabId);
    }
  }
  throw lastError || new Error("没读到内容");
}

/* ------------------------------------------------------------------ */
/* 无水印素材地址                                                      */
/* ------------------------------------------------------------------ */

function xhsImageToken(url) {
  try {
    const parts = new URL(url).pathname.split("/").filter(Boolean);
    const spectrum = parts.indexOf("spectrum");
    let raw = "";
    if (spectrum >= 0) raw = parts[spectrum + 1] || "";
    else if (parts.length >= 3) raw = parts.slice(2).join("/");
    else if (parts.length === 2) raw = parts[1];
    const token = raw.split("!")[0].replace(/^\/+/, "");
    return token && !token.includes(".") ? token : "";
  } catch (e) {
    return "";
  }
}

function xhsCandidates(url) {
  const out = [];
  let clean = url;
  try {
    const u = new URL(url);
    u.pathname = u.pathname.split("!")[0];
    for (const key of [...u.searchParams.keys()]) {
      if (/^(wm|watermark|crd_wm)$/i.test(key)) u.searchParams.delete(key);
    }
    clean = u.href;
  } catch (e) {
    /* keep url */
  }
  const token = xhsImageToken(clean);
  if (token) out.push(`https://ci.xiaohongshu.com/${token}?imageView2/format/jpg`);
  out.push(clean);
  if (url && url !== clean) out.push(url);
  return [...new Set(out.filter(Boolean))];
}

function noStp(url) {
  try {
    const u = new URL(url);
    if (!u.searchParams.has("stp")) return "";
    u.searchParams.delete("stp");
    return u.href;
  } catch (e) {
    return "";
  }
}

function twimgOrig(url) {
  try {
    const u = new URL(url);
    if (!/twimg\.com$/i.test(u.hostname)) return "";
    u.searchParams.set("name", "orig");
    return u.href;
  } catch (e) {
    return "";
  }
}

function pinterestOrig(url) {
  try {
    const u = new URL(url);
    if (!/(^|\.)pinimg\.com$/i.test(u.hostname)) return "";
    const parts = u.pathname.split("/").filter(Boolean);
    let tail = [];
    if (/^control\d*$/i.test(parts[0]) && /^\d+x$/i.test(parts[1] || "")) tail = parts.slice(2);
    else if (/^(?:originals|\d+x)$/i.test(parts[0] || "")) tail = parts.slice(1);
    if (tail.length < 2) return "";
    return `${u.protocol}//${u.host}/originals/${tail.join("/")}${u.search}`;
  } catch (e) {
    return "";
  }
}

function decodeMediaUrl(url) {
  return String(url || "")
    .replace(/\\u0026/gi, "&")
    .replace(/&amp;/gi, "&")
    .replace(/\\\//g, "/");
}

export function mediaCandidates(url, platform, fallbacks = []) {
  const raw = String(url || "");
  const extra = Array.isArray(fallbacks) ? fallbacks : [];
  if (!raw && !extra.length) return [];
  const out = [];
  const push = (u) => {
    const clean = decodeMediaUrl(u);
    if (clean && !out.includes(clean)) out.push(clean);
  };
  if (platform === "xhs") xhsCandidates(raw).forEach(push);
  else if (platform === "instagram") {
    // scontent 的参数是签名绑死的，动 stp 一律 403，采集器给什么就用什么
    push(raw);
  } else if (platform === "facebook") {
    push(noStp(raw));
    push(raw);
    extra.forEach(push);
  } else if (platform === "x") {
    push(twimgOrig(raw));
    push(raw);
  } else if (platform === "pinterest") {
    push(pinterestOrig(raw));
    push(raw);
  } else if (platform === "bilibili" || platform === "youtube" || platform === "tiktok" || platform === "douyin" || platform === "kuaishou") {
    push(raw);
    extra.forEach(push);
  } else {
    push(raw);
    extra.forEach(push);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 下载                                                                */
/* ------------------------------------------------------------------ */

const FETCH_IDLE_MS = 60000;

function abortedError() {
  const e = new Error("已停止");
  e.aborted = true;
  return e;
}

function tooLargeError(bytes, maxBytes) {
  const e = new Error(`文件超过 ${Math.round(maxBytes / 1048576)}MB`);
  e.tooLarge = true;
  e.bytes = bytes || 0;
  return e;
}

async function fetchOnce(
  url,
  credentials,
  { signal = null, maxBytes = 0, cache = "force-cache", onBytes = null } = {}
) {
  if (signal && signal.aborted) throw abortedError();
  const ctrl = new AbortController();
  const onOuterAbort = () => ctrl.abort();
  if (signal) signal.addEventListener("abort", onOuterAbort, { once: true });
  let idleTimer = null;
  let stalled = false;
  const kick = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      stalled = true;
      ctrl.abort();
    }, FETCH_IDLE_MS);
  };
  try {
    kick();
    const res = await fetch(url, {
      credentials,
      referrerPolicy: "no-referrer",
      cache,
      signal: ctrl.signal
    });
    if (!res.ok) return { res, blob: null };
    const declared = Number(res.headers.get("content-length")) || 0;
    if (maxBytes && declared > maxBytes) {
      ctrl.abort();
      throw tooLargeError(declared, maxBytes);
    }
    const type = String(res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!res.body || typeof res.body.getReader !== "function") {
      const blob = await res.blob();
      if (maxBytes && blob.size > maxBytes) throw tooLargeError(blob.size, maxBytes);
      return { res, blob };
    }
    const reader = res.body.getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
      kick();
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      size += value.byteLength;
      if (maxBytes && size > maxBytes) {
        ctrl.abort();
        throw tooLargeError(declared, maxBytes);
      }
      chunks.push(value);
      if (onBytes) {
        try {
          onBytes(size, declared);
        } catch (e) {
          /* 进度回调出错不影响下载 */
        }
      }
    }
    return { res, blob: new Blob(chunks, { type }) };
  } catch (e) {
    if (e && e.tooLarge) throw e;
    if (signal && signal.aborted) throw abortedError();
    if (stalled) {
      const err = new Error(`下载超过 ${FETCH_IDLE_MS / 1000} 秒没有进展，已中止`);
      err.stalled = true;
      throw err;
    }
    throw e;
  } finally {
    clearTimeout(idleTimer);
    if (signal) signal.removeEventListener("abort", onOuterAbort);
  }
}

/* 素材地址来自页面，后台不能带着 Cookie 去拉任意地址。只有 https 且命中
 * 各平台媒体 CDN 白名单的地址，才在无凭据失败后带凭据重试一次。 */
const MEDIA_CRED_HOSTS = [
  "qpic.cn",
  "xhscdn.com",
  "ci.xiaohongshu.com",
  "cdninstagram.com",
  "fbcdn.net",
  "twimg.com",
  "pinimg.com",
  "googlevideo.com",
  "ytimg.com",
  "tiktokcdn.com",
  "tiktokcdn-us.com",
  "tiktokv.com",
  "ibytedtos.com",
  "douyinvod.com",
  "aweme.snssdk.com",
  "douyinpic.com",
  "douyinstatic.com",
  "byteimg.com",
  "kwaicdn.com",
  "ksyun.com",
  "bilivideo.com",
  "bilivideo.cn",
  "hdslb.com",
  "biliimg.com"
];

export function credentialModesFor(url) {
  let u = null;
  try {
    u = new URL(String(url || ""));
  } catch (e) {
    return [];
  }
  if (u.username || u.password) return [];
  if (u.protocol === "http:") return ["omit"];
  if (u.protocol !== "https:") return [];
  const host = u.hostname.toLowerCase();
  const trusted = MEDIA_CRED_HOSTS.some((d) => host === d || host.endsWith("." + d));
  return trusted ? ["omit", "include"] : ["omit"];
}

export async function fetchBinary(candidates, opts = {}) {
  let lastError = null;
  for (const url of candidates) {
    const modes = credentialModesFor(url);
    if (!modes.length) {
      lastError = new Error("图片或视频地址不是 http(s)，没有下载");
      continue;
    }
    for (const credentials of modes) {
      try {
        const { res, blob } = await fetchOnce(url, credentials, opts);
        if (!res.ok || !blob) {
          lastError = new Error(`HTTP ${res.status}`);
          continue;
        }
        if (!blob.size) {
          lastError = new Error("空文件");
          continue;
        }
        if (/^(text\/|application\/(json|xml))/i.test(blob.type || "")) {
          lastError = new Error("返回的不是图片或视频");
          continue;
        }
        return { blob, url };
      } catch (e) {
        if (e && e.aborted) throw e;
        lastError = e;
        // 最高清晰度超过大小上限时换下一档，别整条视频直接判失败
        if (e && e.tooLarge) break;
        if (e && e.stalled) break;
      }
    }
  }
  throw lastError || new Error("下载失败");
}

/* ------------------------------------------------------------------ */
/* 记录                                                                */
/* ------------------------------------------------------------------ */

function httpOnly(url) {
  try {
    const raw = String(url || "").trim();
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:" ? raw : "";
  } catch (e) {
    return "";
  }
}

function uniqueMedia(list, max) {
  const seen = new Set();
  const out = [];
  for (const item of list || []) {
    const url = String((item && item.url) || "");
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push(item);
    if (out.length >= max) break;
  }
  return out;
}

function buildRecord(res, platform, href, images, videos) {
  let markdown = String(res.markdown || "");
  let text = String(res.text || "");
  if (platform === "xhs") {
    markdown = normalizeXhsTags(markdown);
    text = normalizeXhsTags(text);
  }

  const notes = [];
  if (Array.isArray(res.notes)) {
    res.notes.map(String).filter(Boolean).forEach((note) => notes.push(note));
  }
  if (res.loggedOut) {
    notes.push("没检测到这个平台的登录，读到的是公开摘要；登录后重新下载可以拿到完整内容");
  }
  if ((res.images || []).length > images.length) {
    notes.push(`图片超过 ${MAX_IMAGES} 张，只下载前 ${MAX_IMAGES} 张`);
  }
  if ((res.videos || []).length > videos.length) {
    notes.push(`视频超过 ${MAX_VIDEOS} 个，只下载前 ${MAX_VIDEOS} 个`);
  }

  return {
    platform,
    platformLabel: PLATFORMS[platform] ? PLATFORMS[platform].label : "网页",
    kind: res.kind || "article",
    url: httpOnly(res.url) || httpOnly(href),
    canonicalUrl: httpOnly(res.canonicalUrl) || httpOnly(res.url) || httpOnly(href),
    title: String(res.title || "").trim() || "未命名帖子",
    author: res.author || "",
    authorUrl: httpOnly(res.authorUrl),
    publishedAt: res.publishedAt || "",
    collectedAt: Date.now(),
    text,
    markdown,
    imageCount: images.length,
    videoCount: videos.length,
    extras: res.extras || {},
    notes: [...new Set(notes)]
  };
}

/* ------------------------------------------------------------------ */
/* X 补全                                                              */
/* ------------------------------------------------------------------ */

function escapeLeadingHash(text) {
  return String(text || "").replace(/^(\s*)#/gm, "$1\\#");
}

async function enrichX(res) {
  const m = String(res.url || "").match(/\/status\/(\d+)/);
  if (!m) return null;
  try {
    const r = await fetch(
      `https://cdn.syndication.twimg.com/tweet-result?id=${m[1]}&lang=en&token=0`,
      {
        credentials: "omit",
        signal:
          typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(20000) : undefined
      }
    );
    if (!r.ok) return null;
    const j = await r.json();
    if (!j || !j.text) return null;

    const images = [];
    const videos = [];
    (j.mediaDetails || []).forEach((item) => {
      const base = item.media_url_https || "";
      if (item.type === "photo" && base) {
        images.push({ url: twimgOrig(base) || base, alt: "" });
      }
      if (item.type === "video" && item.video_info) {
        const mp4 = (item.video_info.variants || [])
          .filter((v) => /video\/mp4/i.test(v.content_type || ""))
          .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
        videos.push({
          url: mp4 ? mp4.url : "",
          kind: "video",
          poster: base,
          note: mp4 ? "" : "只拿到封面地址"
        });
      }
    });

    const text = String(j.text || "").replace(/\s*https:\/\/t\.co\/\w+\s*$/, "").trim();
    if (!text) return null;

    return {
      ...res,
      kind: videos.length ? "video" : images.length > 1 ? "gallery" : "post",
      title: text.split("\n")[0].slice(0, 120),
      author: (j.user && j.user.name) || res.author,
      authorUrl:
        j.user && j.user.screen_name ? `https://x.com/${j.user.screen_name}` : res.authorUrl,
      publishedAt: j.created_at || res.publishedAt,
      text,
      markdown: [
        escapeLeadingHash(text),
        images.map((img) => `![](${img.url})`).join("\n\n")
      ]
        .filter(Boolean)
        .join("\n\n"),
      images: images.map((img, i) => ({ ...img, order: i })),
      videos,
      loggedOut: false,
      full: true
    };
  } catch (e) {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* 主流程                                                              */
/* ------------------------------------------------------------------ */

export async function collectUrl(url, options = {}) {
  const {
    tabId = null,
    onProgress = () => {},
    shouldStop = () => false,
    signal = null
  } = options;
  const info = collectableInfo(url);
  let tab = null;
  let owned = false;
  let keepTab = false;

  try {
    onProgress({ step: "open", label: "打开页面", ratio: 0.04 });
    const resolved = await resolveTab(url, tabId);
    tab = resolved.tab;
    owned = resolved.owned;

    const ready = await settleTab(tab.id);
    if (!ready) throw new Error("页面一直没加载完，可能网络太慢或者链接打不开");
    if (shouldStop() || (signal && signal.aborted)) throw new Error("已停止");

    const requestedPin = (String(url).match(/\/pin\/(\d{5,32})/i) || [])[1] || "";
    if (requestedPin && info.platform && info.platform.id === "pinterest") {
      const readyPin = (String(ready.url || "").match(/\/pin\/(\d{5,32})/i) || [])[1] || "";
      let readyPath = "";
      try {
        readyPath = new URL(ready.url).pathname;
      } catch (e) {
        readyPath = "";
      }
      if (!readyPin && (readyPath === "/" || /[?&]show_error=true(?:&|$)/i.test(ready.url))) {
        throw new Error("这个 Pinterest Pin 不存在、已删除或当前账号不可见");
      }
    }

    onProgress({ step: "read", label: "读取页面内容", ratio: 0.2 });
    let res = await readPage(tab.id, url);
    if (!res || !res.ok) {
      const error = new Error((res && res.error) || "没读到内容");
      error.needLogin = !!(res && res.needLogin);
      throw error;
    }

    if (res.platform === "x") {
      const full = await enrichX(res);
      if (full) res = full;
    }

    const platform =
      res.platform && PLATFORMS[res.platform]
        ? res.platform
        : info.platform
          ? info.platform.id
          : "generic";
    if (shouldStop() || (signal && signal.aborted)) throw new Error("已停止");

    const images = uniqueMedia(res.images, MAX_IMAGES).map((img) => ({
      url: String(img.url || ""),
      alt: String(img.alt || "")
    }));
    const videos = uniqueMedia(res.videos, MAX_VIDEOS).map((video) => ({
      url: String(video.url || ""),
      kind: video.kind || "video",
      poster: video.poster || "",
      note: video.note || "",
      size: Number(video.size) || 0,
      mime: String(video.mime || ""),
      fallbacks: Array.isArray(video.fallbacks)
        ? video.fallbacks.map(httpOnly).filter(Boolean).slice(0, 8)
        : []
    }));
    const record = buildRecord(res, platform, ready.url || url, images, videos);

    onProgress({ step: "read", label: "整理帖子信息", ratio: 0.98 });
    return {
      ok: true,
      record,
      media: { images, videos },
      platform,
      tabId: tab.id
    };
  } catch (e) {
    keepTab = !!(e && e.needLogin);
    return {
      ok: false,
      error: String((e && e.message) || e),
      needLogin: !!(e && e.needLogin),
      tabId: tab ? tab.id : null
    };
  } finally {
    if (tab && owned) {
      if (keepTab) {
        chrome.tabs.update(tab.id, { active: true }).catch(() => {});
        chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      } else {
        chrome.tabs.remove(tab.id).catch(() => {});
      }
    }
  }
}
