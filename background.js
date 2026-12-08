/**
 * Quarry — background service worker
 *
 * 读取帖子 → 下载原图 / 视频 → 打包 ZIP → 写入下载目录。
 * 扩展不保留副本，所有文件都直接落到 Downloads/Quarry/<平台>/<标题>.zip。
 */

import {
  collectUrl,
  collectableInfo,
  credentialModesFor,
  mediaCandidates,
  fetchBinary,
  MAX_IMAGES,
  MAX_VIDEO_BYTES
} from "./shared/collect-core.js";
import { acquireMediaReferer, releaseMediaReferer, clearMediaReferer } from "./shared/media-referer.js";
import { makeZip } from "./shared/zip.js";
import { isFromExtensionPage, isFromContentScript } from "./shared/msg-guard.js";

const DOWNLOAD_KEY = "quarry:download-job";
const DOWNLOAD_ALARM = "quarry-download";
const DOWNLOAD_STALE = 5 * 60 * 1000;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const VIDEO_DOWNLOAD_MAX_MS = 6 * 60 * 60 * 1000;
const VIDEO_DOWNLOAD_IDLE_MS = 5 * 60 * 1000;
// 大视频直接交给 Chrome 下载到磁盘，避免把几个 G 的 ArrayBuffer 塞进 service worker。
const VIDEO_REFERERS = {
  wechat: "https://mp.weixin.qq.com/",
  xhs: "https://www.xiaohongshu.com/",
  instagram: "https://www.instagram.com/",
  x: "https://x.com/",
  facebook: "https://www.facebook.com/",
  pinterest: "https://www.pinterest.com/",
  youtube: "https://www.youtube.com/",
  tiktok: "https://www.tiktok.com/",
  douyin: "https://www.douyin.com/",
  kuaishou: "https://www.kuaishou.com/",
  bilibili: "https://www.bilibili.com/"
};
const INLINE_SETTINGS_KEY = "quarry:inline-platforms";
const INLINE_PLATFORMS = new Set([
  "wechat",
  "instagram",
  "xhs",
  "x",
  "facebook",
  "pinterest",
  "youtube",
  "tiktok",
  "douyin",
  "kuaishou",
  "bilibili"
]);
const INLINE_KEEPALIVE_MS = 20000;
const OFFSCREEN_PATH = "app/offscreen.html";
const OFFSCREEN_CHANNEL = "quarry-offscreen-download";
const INLINE_TAB_MATCHES = {
  wechat: ["https://mp.weixin.qq.com/*"],
  instagram: ["https://www.instagram.com/*", "https://*.instagram.com/*"],
  xhs: ["https://www.xiaohongshu.com/*", "https://*.xiaohongshu.com/*"],
  x: ["https://x.com/*", "https://*.x.com/*", "https://twitter.com/*", "https://*.twitter.com/*"],
  facebook: [
    "https://www.facebook.com/*",
    "https://*.facebook.com/*",
    "https://m.facebook.com/*",
    "https://web.facebook.com/*"
  ],
  pinterest: ["https://www.pinterest.com/*", "https://*.pinterest.com/*"],
  youtube: [
    "https://www.youtube.com/*",
    "https://*.youtube.com/*",
    "https://youtu.be/*"
  ],
  tiktok: ["https://www.tiktok.com/*", "https://m.tiktok.com/*"],
  douyin: [
    "https://www.douyin.com/*",
    "https://m.douyin.com/*",
    "https://www.iesdouyin.com/*"
  ],
  kuaishou: [
    "https://www.kuaishou.com/*",
    "https://m.kuaishou.com/*",
    "https://www.chenzhongtech.com/*",
    "https://m.chenzhongtech.com/*",
    "https://www.gifshow.com/*",
    "https://m.gifshow.com/*"
  ],
  bilibili: ["https://www.bilibili.com/*", "https://m.bilibili.com/*"]
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------ */
/* 下载任务                                                            */
/* ------------------------------------------------------------------ */

let activeDownload = null;
let downloadQueue = [];
let latestJob = null;
let jobFlushTimer = null;
let keepAliveTimer = null;
let jobSeq = 0;

function abortError() {
  const error = new Error("已停止");
  error.aborted = true;
  return error;
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw abortError();
}

function emitJob(job) {
  if (!job) return;
  chrome.runtime.sendMessage({ type: "quarry:download-job", job }).catch(() => {});
}

function persistJob(job = latestJob) {
  if (!job) return;
  chrome.storage.local.set({ [DOWNLOAD_KEY]: job }).catch(() => {});
}

function flushJob() {
  if (jobFlushTimer) {
    clearTimeout(jobFlushTimer);
    jobFlushTimer = null;
  }
  persistJob();
  emitJob(latestJob);
}

function scheduleJobFlush() {
  if (jobFlushTimer) return;
  jobFlushTimer = setTimeout(() => {
    jobFlushTimer = null;
    persistJob();
    emitJob(latestJob);
  }, 250);
}

function updateJob(entry, patch) {
  if (activeDownload !== entry) return;
  Object.assign(entry.job, patch, { updatedAt: Date.now() });
  latestJob = entry.job;
  scheduleJobFlush();
  sendInlineProgress(entry);
}

function startTimers() {
  if (!keepAliveTimer) {
    keepAliveTimer = setInterval(() => {
      chrome.runtime.getPlatformInfo().catch(() => {});
    }, INLINE_KEEPALIVE_MS);
  }
  chrome.alarms.create(DOWNLOAD_ALARM, { periodInMinutes: 0.5 });
}

function stopTimers() {
  if (keepAliveTimer) clearInterval(keepAliveTimer);
  keepAliveTimer = null;
  chrome.alarms.clear(DOWNLOAD_ALARM);
}

function sendInlineResult(entry, result) {
  if (!entry || entry.inlineTabId == null) return;
  chrome.tabs
    .sendMessage(entry.inlineTabId, {
      type: "quarry:inline-result",
      id: entry.job.id,
      ...result
    })
    .catch(() => {});
}

/** 把进度回传给页面里的按钮；节流到 200ms，避免消息太密 */
function sendInlineProgress(entry, force = false) {
  if (!entry || entry.inlineTabId == null) return;
  const now = Date.now();
  if (!force && entry.progressSentAt && now - entry.progressSentAt < 200) return;
  entry.progressSentAt = now;
  chrome.tabs
    .sendMessage(entry.inlineTabId, {
      type: "quarry:inline-progress",
      id: entry.job.id,
      status: entry.job.status,
      ratio: Number(entry.job.ratio) || 0,
      label: entry.job.label || ""
    })
    .catch(() => {});
}

function finishEntry(entry, result) {
  if (activeDownload !== entry) return;
  const job = entry.job;
  const stopped = !!entry.controller.signal.aborted || !!(result && result.stopped);
  const ok = !!(result && result.ok);

  if (ok) {
    Object.assign(job, {
      status: "done",
      label: "已下载",
      ratio: 1,
      error: "",
      needLogin: false,
      finishedAt: Date.now(),
      updatedAt: Date.now()
    });
  } else {
    Object.assign(job, {
      status: stopped ? "stopped" : "error",
      label: result && result.needLogin ? "需要登录" : stopped ? "已停止" : "下载失败",
      ratio: 1,
      error: (result && result.error) || (stopped ? "已停止" : "没读到内容"),
      needLogin: !!(result && result.needLogin),
      finishedAt: Date.now(),
      updatedAt: Date.now()
    });
  }

  activeDownload = null;
  latestJob = job;
  flushJob();
  sendInlineResult(
    entry,
    ok
      ? {
          ok: true,
          zipName: result.zipName || job.fileName || "",
          count: result.count || 0,
          failed: result.failed || 0,
          folder: result.folder || job.folder || "",
          title: result.title || job.title || ""
        }
      : {
          ok: false,
          error: job.error,
          needLogin: job.needLogin,
          stopped
        }
  );

  if (!downloadQueue.length) stopTimers();
  setTimeout(beginNext, 80);
}

function beginEntry(entry) {
  const job = entry.job;
  job.status = "running";
  job.label = "打开页面…";
  job.ratio = 0.02;
  job.startedAt = Date.now();
  job.updatedAt = Date.now();
  activeDownload = entry;
  latestJob = job;
  flushJob();
  sendInlineProgress(entry, true);
  startTimers();

  runDownload(entry)
    .then((result) => finishEntry(entry, result))
    .catch((error) => {
      finishEntry(entry, {
        ok: false,
        error: String((error && error.message) || error),
        needLogin: !!(error && error.needLogin),
        stopped: entry.controller.signal.aborted
      });
    });
}

function beginNext() {
  if (activeDownload) return;
  const entry = downloadQueue.shift();
  if (!entry) {
    stopTimers();
    return;
  }
  beginEntry(entry);
}

function releaseEntry(entry, label, error) {
  if (!entry) return false;
  const isActive = activeDownload === entry;
  if (!isActive) {
    const index = downloadQueue.indexOf(entry);
    if (index < 0) return false;
    downloadQueue.splice(index, 1);
  }

  entry.controller.abort();
  if (entry.job.downloadId != null && chrome.downloads && chrome.downloads.cancel) {
    try {
      chrome.downloads.cancel(entry.job.downloadId, () => {
        void chrome.runtime.lastError;
      });
    } catch (e) {
      /* 下载可能已经结束 */
    }
  }
  Object.assign(entry.job, {
    status: "stopped",
    label,
    error,
    updatedAt: Date.now(),
    finishedAt: Date.now()
  });

  if (isActive) {
    activeDownload = null;
    latestJob = entry.job;
    flushJob();
    sendInlineResult(entry, { ok: false, error, stopped: true });
    if (!downloadQueue.length) stopTimers();
    setTimeout(beginNext, 80);
  } else {
    sendInlineResult(entry, { ok: false, error, stopped: true });
  }
  return true;
}

function cancelDownload(id) {
  let entry = null;
  if (id) {
    if (activeDownload && activeDownload.job.id === id) entry = activeDownload;
    else entry = downloadQueue.find((item) => item.job.id === id) || null;
  } else {
    entry = activeDownload;
  }
  if (!entry) return { ok: true, canceled: false };
  return { ok: true, canceled: releaseEntry(entry, "已停止", "已停止") };
}

async function checkDownloadStale() {
  await downloadRestore;
  if (!activeDownload) {
    if (!downloadQueue.length) stopTimers();
    return;
  }
  const since = activeDownload.job.updatedAt || activeDownload.job.startedAt || 0;
  if (Date.now() - since < DOWNLOAD_STALE) return;
  releaseEntry(
    activeDownload,
    "下载超时",
    "这次下载太久没有进展，先停下来了，再点一次"
  );
}

async function startDownloadRequest({ url, tabId = null, origin = "popup", inlineTabId = null }) {
  await downloadRestore;
  const raw = String(url || "").trim();
  if (!raw) return { ok: false, error: "没有拿到链接" };

  let parsed = null;
  try {
    parsed = new URL(raw);
  } catch (e) {
    return { ok: false, error: "链接格式不对" };
  }
  if (parsed.protocol !== "https:") return { ok: false, error: "只支持 https 链接" };

  const info = collectableInfo(raw);
  if (!info.collectable) return { ok: false, error: info.reason || "这里下载不了" };

  let useTabId = null;
  if (tabId != null) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab && tab.url && samePage(tab.url, raw)) useTabId = tab.id;
  }

  const job = {
    id: `d${Date.now().toString(36)}_${++jobSeq}`,
    url: raw,
    platform: info.platform ? info.platform.id : "",
    platformLabel: info.label || "",
    status: "running",
    label: "打开页面…",
    ratio: 0.02,
    error: "",
    needLogin: false,
    fileName: "",
    folder: "",
    title: "",
    count: 0,
    imageCount: 0,
    videoCount: 0,
    failed: 0,
    downloadId: null,
    origin,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    finishedAt: null
  };
  const entry = {
    job,
    controller: new AbortController(),
    inlineTabId,
    tabId: useTabId
  };
  const ahead = activeDownload ? 1 + downloadQueue.length : 0;
  if (activeDownload) {
    job.status = "queued";
    job.label = "排队中";
    downloadQueue.push(entry);
    startTimers();
  } else {
    beginEntry(entry);
  }
  return { ok: true, job: { ...job }, ahead };
}

async function restoreDownloads() {
  try {
    const stored = await chrome.storage.local.get(DOWNLOAD_KEY);
    const job = stored[DOWNLOAD_KEY];
    if (job && (job.status === "running" || job.status === "queued")) {
      Object.assign(job, {
        status: "error",
        label: "下载中断",
        ratio: 1,
        error: "后台被浏览器回收，这次没下完，再点一次",
        finishedAt: Date.now(),
        updatedAt: Date.now()
      });
      latestJob = job;
      persistJob(job);
    } else if (job) {
      latestJob = job;
    }
  } catch (e) {
    /* storage 不可用时照常工作 */
  }
}

/* ------------------------------------------------------------------ */
/* 下载工具                                                            */
/* ------------------------------------------------------------------ */

/**
 * 把标题变成可以安全落盘的文件名。
 * Chrome 的 downloads API 会拒绝控制字符、格式字符（零宽空格、ZWJ、双向控制等）
 * 以及被截断的代理项（emoji 被 slice 切开时产生），这些都会报 “Invalid filename”。
 */
function filenameText(text, maxLength) {
  let clean = String(text || "")
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]+/gu, "")
    .replace(/[\\/:*?"<>|]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "");
  // 按码点截断，避免把 emoji 的代理对切成孤立代理
  clean = [...clean].slice(0, maxLength).join("");
  return clean.replace(/[. ]+$/g, "").trim();
}

function safeSegment(text, fallback = "网页") {
  let clean = filenameText(text, 40);
  if (!clean) clean = fallback;
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(clean)) clean = `_${clean}`;
  return clean;
}

function shortcodeOf(url) {
  const match = String(url || "").match(/\/(?:p|reel|tv)\/([A-Za-z0-9_-]+)/);
  return match ? match[1] : "";
}

function pad2(number) {
  return String(number).padStart(2, "0");
}

function extForBlob(blob, url, fallback = "jpg") {
  const type = String((blob && blob.type) || "").toLowerCase();
  if (/png/.test(type)) return "png";
  if (/gif/.test(type)) return "gif";
  if (/webp/.test(type)) return "webp";
  if (/heic/.test(type)) return "heic";
  if (/mp4/.test(type)) return "mp4";
  if (/quicktime/.test(type)) return "mov";
  if (/webm/.test(type)) return "webm";
  if (/jpe?g/.test(type)) return "jpg";
  try {
    const ext = (new URL(url).pathname.match(/\.([a-z0-9]{2,5})$/i) || [])[1];
    if (ext && !/^\d+$/.test(ext)) return ext.toLowerCase();
  } catch (e) {
    /* ignore */
  }
  return fallback;
}

function downloadFolderFor(label) {
  return `Quarry/${safeSegment(label || "网页", "网页")}`;
}

function zipBaseName(record) {
  let base = filenameText(record.title, 60);
  if (!base) base = filenameText(record.author, 60);
  if (!base) base = filenameText(shortcodeOf(record.url || record.canonicalUrl), 60);
  if (!base) base = "Quarry 帖子";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(base)) base = `_${base}`;
  return base;
}

/** chrome.downloads 可能给重名文件加 (1)，以实际落盘路径为准 */
function relativeDownloadPath(filename, folder) {
  const normalized = String(filename || "").replace(/\\/g, "/");
  const cleanFolder = String(folder || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!normalized || !cleanFolder) return "";
  const marker = `/${cleanFolder}/`;
  const index = normalized.lastIndexOf(marker);
  return index >= 0 ? normalized.slice(index + marker.length) : "";
}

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

function safeInlineUrl(raw) {
  let url = null;
  try {
    url = new URL(String(raw || ""));
  } catch (e) {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  const info = collectableInfo(url.href);
  if (!info.platform || !INLINE_PLATFORMS.has(info.platform.id) || !info.collectable) return null;
  return {
    url: url.href.split("#")[0],
    platform: info.platform.id,
    label: info.label || info.platform.label || "网页"
  };
}

function startDownload(url, filename, headers = []) {
  return new Promise((resolve, reject) => {
    try {
      const options = { url, filename, conflictAction: "uniquify", saveAs: false };
      if (headers.length) options.headers = headers;
      chrome.downloads.download(options, (id) => {
        const error = chrome.runtime.lastError;
        if (error) reject(new Error(error.message || String(error)));
        else if (id == null) reject(new Error("下载没有启动"));
        else resolve(id);
      });
    } catch (e) {
      reject(e);
    }
  });
}

function searchDownload(id) {
  return new Promise((resolve) => {
    try {
      chrome.downloads.search({ id }, (items) => {
        void chrome.runtime.lastError;
        resolve(Array.isArray(items) ? items : []);
      });
    } catch (e) {
      resolve([]);
    }
  });
}

function cancelBrowserDownload(id) {
  try {
    chrome.downloads.cancel(id, () => {
      void chrome.runtime.lastError;
    });
  } catch (e) {
    /* ignore */
  }
}

function downloadFailure(item) {
  const code = item && item.error ? String(item.error) : "";
  const messages = {
    USER_CANCELED: "下载被取消了",
    FILE_NO_SPACE: "磁盘空间不足，没能写入文件",
    FILE_ACCESS_DENIED: "没有写入下载目录的权限",
    FILE_NAME_TOO_LONG: "文件名太长，浏览器没能写入",
    FILE_TOO_LARGE: "文件太大，浏览器没能写入"
  };
  return messages[code] || `浏览器没能写入文件${code ? `（${code}）` : ""}`;
}

function waitForDownload(id, signal, options = {}) {
  const { onProgress = null, maxMs = 10 * 60 * 1000, idleMs = 0 } = options;
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    let done = false;
    let poll = null;
    let lastBytes = -1;
    let lastProgressAt = startedAt;

    const cleanup = () => {
      chrome.downloads.onChanged.removeListener(onChanged);
      if (signal) signal.removeEventListener("abort", onAbort);
      if (poll) clearInterval(poll);
    };
    const finish = (error, item) => {
      if (done) return;
      done = true;
      cleanup();
      if (error) {
        cancelBrowserDownload(id);
        reject(error);
      } else {
        resolve(item);
      }
    };
    const inspect = async () => {
      if (done) return;
      const [item] = await searchDownload(id);
      if (!item) {
        finish(new Error("浏览器没有找到这次下载"));
        return;
      }
      const bytes = Number(item.bytesReceived) || 0;
      if (bytes !== lastBytes) {
        lastBytes = bytes;
        lastProgressAt = Date.now();
      }
      if (onProgress) {
        try {
          onProgress(item);
        } catch (e) {
          /* ignore progress callback errors */
        }
      }
      if (item.state === "complete") {
        finish(null, item);
        return;
      }
      if (item.state === "interrupted") {
        const error = new Error(downloadFailure(item));
        error.downloadCode = String(item.error || "");
        finish(error);
        return;
      }
      if (maxMs && Date.now() - startedAt > maxMs) {
        finish(new Error("下载时间过长，先停下来了"));
        return;
      }
      if (idleMs && Date.now() - lastProgressAt > idleMs) {
        finish(new Error("下载长时间没有进展，先停下来了"));
      }
    };
    const onChanged = (delta) => {
      if (delta.id !== id) return;
      if (delta.state || delta.error || delta.bytesReceived) inspect();
    };
    const onAbort = () => finish(abortError());

    chrome.downloads.onChanged.addListener(onChanged);
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    poll = setInterval(inspect, 2000);
    inspect();
  });
}

async function headSize(url, credentials, signal) {
  if (signal && signal.aborted) return 0;
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  if (signal) signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(url, {
      method: "HEAD",
      credentials,
      cache: "no-store",
      signal: ctrl.signal
    });
    if (!res.ok) return 0;
    return Number(res.headers.get("content-length")) || 0;
  } catch (e) {
    return 0;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

async function probeVideoSize(candidates, signal) {
  for (const url of candidates.slice(0, 2)) {
    for (const credentials of credentialModesFor(url)) {
      const size = await headSize(url, credentials, signal);
      if (size) return size;
    }
  }
  return 0;
}

function videoExtension(video) {
  const mime = String((video && video.mime) || "").toLowerCase();
  if (mime.includes("webm")) return "webm";
  if (mime.includes("quicktime")) return "mov";
  if (mime.includes("matroska")) return "mkv";
  if (mime.includes("mp4")) return "mp4";
  return extForBlob(null, (video && video.url) || "", "mp4");
}

/* ------------------------------------------------------------------ */
/* offscreen：把 ZIP Blob 变成下载地址                                  */
/* ------------------------------------------------------------------ */

let offscreenReady = false;
let offscreenCreating = null;
let zipUrlSeq = 0;

async function hasOffscreenDocument() {
  try {
    if (!chrome.runtime.getContexts) return false;
    const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
    return (contexts || []).some((context) => context.documentUrl === chrome.runtime.getURL(OFFSCREEN_PATH));
  } catch (e) {
    return false;
  }
}

async function pingOffscreen() {
  try {
    const pong = await chrome.runtime.sendMessage({ type: "quarry:offscreen-ping" });
    return !!(pong && pong.ok);
  } catch (e) {
    return false;
  }
}

async function ensureOffscreen() {
  if (offscreenReady) return true;
  if (!chrome.offscreen) return false;

  if (!(await hasOffscreenDocument()) && !offscreenCreating) {
    offscreenCreating = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_PATH,
        reasons: ["BLOBS"],
        justification: "把下载的内容打包成 zip，并生成临时下载地址"
      })
      .catch(() => {
        /* 已经存在时创建会报错，下面继续 ping */
      });
  }
  if (offscreenCreating) {
    await offscreenCreating;
    offscreenCreating = null;
  }

  for (let i = 0; i < 20; i += 1) {
    if (await pingOffscreen()) {
      offscreenReady = true;
      return true;
    }
    await sleep(150);
  }
  return false;
}

function publishZipBlob(blob) {
  return new Promise((resolve, reject) => {
    if (typeof BroadcastChannel !== "function") {
      reject(new Error("当前浏览器不支持打包下载"));
      return;
    }
    const id = `z${++zipUrlSeq}_${Date.now().toString(36)}`;
    let channel = null;
    let timer = null;
    const finish = (error, url) => {
      if (timer) clearTimeout(timer);
      try {
        if (channel) channel.close();
      } catch (e) {
        /* ignore */
      }
      if (error) reject(error);
      else resolve({ id, url });
    };

    try {
      channel = new BroadcastChannel(OFFSCREEN_CHANNEL);
      channel.addEventListener("message", (event) => {
        const message = event.data;
        if (!message || message.id !== id) return;
        if (message.type === "zip-ready" && message.url) finish(null, message.url);
        else if (message.type === "zip-error") finish(new Error(message.error || "生成下载地址失败"));
      });
      timer = setTimeout(() => finish(new Error("打包下载等待超时")), 60000);
      channel.postMessage({ type: "zip", id, blob });
    } catch (e) {
      finish(e);
    }
  });
}

function revokeZipBlob(id) {
  if (!id || typeof BroadcastChannel !== "function") return;
  let channel = null;
  try {
    channel = new BroadcastChannel(OFFSCREEN_CHANNEL);
    channel.postMessage({ type: "revoke", id });
    setTimeout(() => channel.close(), 100);
  } catch (e) {
    try {
      if (channel) channel.close();
    } catch (err) {
      /* ignore */
    }
  }
}

/* ------------------------------------------------------------------ */
/* ZIP 内容                                                            */
/* ------------------------------------------------------------------ */

function metadataLines(record) {
  const lines = [];
  if (record.platformLabel) lines.push(`平台：${record.platformLabel}`);
  if (record.author) lines.push(`作者：${record.author}`);
  if (record.url) lines.push(`原帖：${record.url}`);
  if (record.publishedAt) lines.push(`发布时间：${record.publishedAt}`);
  lines.push(`下载时间：${new Date().toLocaleString("zh-CN")}`);
  return lines;
}

function postMarkdown(record, imageFiles, videoFiles, externalVideos, failed, failedMedia) {
  let body = String(record.markdown || "").trim() || String(record.text || "").trim();
  const replacements = [...imageFiles].sort((a, b) => b.source.length - a.source.length);
  for (const item of replacements) {
    if (item.source && item.name) body = body.split(item.source).join(item.name);
  }

  const title = String(record.title || "").trim();
  const sections = [];
  if (title && !body.startsWith(`# ${title}`)) sections.push(`# ${title}`);
  if (body) sections.push(body);
  if (imageFiles.length) {
    sections.push(["## 图片", ...imageFiles.map((item) => `- ${item.name}`)].join("\n"));
  }
  if (videoFiles.length) {
    sections.push(["## 视频", ...videoFiles.map((item) => `- ${item.name}`)].join("\n"));
  }
  if (externalVideos.length) {
    sections.push(
      [
        "## 视频（ZIP 外单独保存）",
        ...externalVideos.map((item) => `- ${item.path}`),
        "这些视频太大，没有打进 ZIP，已经和 ZIP 保存在同一个下载目录下（上面的路径相对于 ZIP 所在目录）。"
      ].join("\n")
    );
  }
  if (failed > 0) sections.push(`> ${failed} 个媒体文件没有下载成功。`);
  if (failedMedia.length) {
    sections.push(
      [
        "## 未下载的媒体",
        ...failedMedia.map(
          (item) =>
            `- ${item.kind === "video" ? "视频" : "图片"}：${item.url}${
              item.error ? `（${item.error}）` : ""
            }`
        )
      ].join("\n")
    );
  }
  if (record.notes && record.notes.length) {
    sections.push(record.notes.map((note) => `> ${note}`).join("\n>\n"));
  }
  sections.push(["---", ...metadataLines(record)].join("\n\n"));
  return `${sections.filter(Boolean).join("\n\n")}\n`;
}

function metaJson(record, imageFiles, videoFiles, externalVideos, failed, failedMedia) {
  return {
    title: record.title || "",
    author: record.author || "",
    authorUrl: record.authorUrl || "",
    platform: record.platform || "",
    platformLabel: record.platformLabel || "",
    url: record.url || "",
    canonicalUrl: record.canonicalUrl || "",
    publishedAt: record.publishedAt || "",
    downloadedAt: new Date().toISOString(),
    images: imageFiles.map((item) => item.name),
    videos: videoFiles.map((item) => item.name),
    externalVideos: externalVideos.map((item) => ({
      name: item.name,
      path: item.path,
      url: item.source
    })),
    failed,
    failedMedia,
    notes: Array.isArray(record.notes) ? record.notes : []
  };
}

/* ------------------------------------------------------------------ */
/* 主下载流程                                                          */
/* ------------------------------------------------------------------ */

async function runDownload(entry) {
  const job = entry.job;
  const signal = entry.controller.signal;

  const collected = await collectUrl(job.url, {
    tabId: entry.tabId,
    signal,
    shouldStop: () => signal.aborted,
    onProgress: (progress) => {
      const ratio = Math.max(0, Math.min(1, Number(progress.ratio) || 0));
      updateJob(entry, {
        step: progress.step || "read",
        label: progress.label || job.label,
        ratio: 0.02 + ratio * 0.4
      });
    }
  });

  throwIfAborted(signal);
  if (!collected || !collected.ok) {
    return {
      ok: false,
      error: (collected && collected.error) || "没读到内容",
      needLogin: !!(collected && collected.needLogin)
    };
  }

  const record = collected.record || {};
  const media = collected.media || {};
  const platform = collected.platform || job.platform;
  const images = Array.isArray(media.images) ? media.images.slice(0, MAX_IMAGES) : [];
  const videos = Array.isArray(media.videos) ? media.videos.slice(0, 4) : [];
  const folder = downloadFolderFor(job.platformLabel || record.platformLabel);
  const baseName = zipBaseName(record);
  const zipName = `${baseName}.zip`;
  // 单独视频放在后缀目录，避免用户把 ZIP 解压到同名目录时和 ZIP 内的 videos/ 撞名
  const externalFolder = `${baseName} (大视频)`;
  const entries = [];
  const imageFiles = [];
  const videoFiles = [];
  const externalVideos = [];
  const failedMedia = [];
  let failed = 0;

  // 大视频不再塞进 service worker 内存，直接让 Chrome 下载到 ZIP 同级的文件夹。
  const saveVideoDirect = async (video, sources, index) => {
    throwIfAborted(signal);
    let lastError = null;
    for (const source of sources) {
      if (!source) continue;
      const name = `videos/${pad2(externalVideos.length + 1)}.${videoExtension(video)}`;
      const path = `${externalFolder}/${name}`;
      const referer = VIDEO_REFERERS[platform];
      const headers = referer ? [{ name: "Referer", value: referer }] : [];
      let id = null;
      try {
        throwIfAborted(signal);
        try {
          id = await startDownload(source, `${folder}/${path}`, headers);
        } catch (e) {
          if (!headers.length) throw e;
          // Chrome 把 Referer 当作 unsafe header 拒绝；去掉后重试。
          // 少数严格防盗链的 CDN 因此仍可能拒绝大视频直连。
          id = await startDownload(source, `${folder}/${path}`);
        }
        let lastTick = 0;
        const item = await waitForDownload(id, signal, {
          maxMs: VIDEO_DOWNLOAD_MAX_MS,
          idleMs: VIDEO_DOWNLOAD_IDLE_MS,
          onProgress: (item) => {
            const now = Date.now();
            if (now - lastTick < 500) return;
            lastTick = now;
            const got = Number(item.bytesReceived) || 0;
            const total = Number(item.totalBytes) || 0;
            const mb = (value) => (value / 1048576).toFixed(1) + "MB";
            const amount = total > 0 ? `${mb(got)} / ${mb(total)}` : mb(got);
            const fraction = total > 0 ? Math.max(0, Math.min(1, got / total)) : 0.5;
            updateJob(entry, {
              label: `下载视频 ${index + 1} / ${videos.length} · ${amount}`,
              ratio: 0.66 + 0.22 * ((index + fraction) / Math.max(1, videos.length))
            });
          }
        });
        const actualPath =
          relativeDownloadPath(item && item.filename, folder) ||
          String((item && item.filename) || "").replace(/\\/g, "/") ||
          path;
        if (/^(text\/|application\/(json|xml))/i.test(String((item && item.mime) || ""))) {
          try {
            chrome.downloads.removeFile(id, () => {
              void chrome.runtime.lastError;
            });
          } catch (e) {
            /* ignore */
          }
          throw new Error("返回的不是视频");
        }
        const fileSize = Number(item && item.fileSize);
        if (Number.isFinite(fileSize) && fileSize <= 0) {
          try {
            chrome.downloads.removeFile(id, () => {
              void chrome.runtime.lastError;
            });
          } catch (e) {
            /* ignore */
          }
          throw new Error("空文件");
        }
        const actualName = actualPath.split("/").pop() || name;
        externalVideos.push({
          source,
          name: actualName,
          path: actualPath,
          downloadId: id
        });
        return;
      } catch (e) {
        if (signal.aborted) throw abortError();
        if (e && e.aborted) throw e;
        // 用户取消、磁盘满、文件名/大小被浏览器拒绝时，换下一个地址也没用；
        // 只有网络/HTTP/内容问题才继续试 fallback。
        if (
          /^(USER_CANCELED|USER_SHUTDOWN|FILE_NO_SPACE|FILE_ACCESS_DENIED|FILE_NAME_TOO_LONG|FILE_TOO_LARGE)$/.test(
            String((e && e.downloadCode) || "")
          )
        ) {
          throw e;
        }
        lastError = e;
      }
    }
    throw lastError || new Error("下载失败");
  };

  Object.assign(job, {
    title: record.title || "",
    platform: record.platform || platform || job.platform,
    platformLabel: record.platformLabel || job.platformLabel,
    imageCount: images.length,
    videoCount: videos.length,
    count: 0,
    failed: 0,
    folder,
    fileName: zipName
  });
  updateJob(entry, {
    label: images.length ? `下载图片 1 / ${images.length}` : "读取原视频",
    ratio: 0.42
  });

  await acquireMediaReferer();
  try {
    for (let i = 0; i < images.length; i += 1) {
      throwIfAborted(signal);
      const raw = String((images[i] && images[i].url) || "");
      updateJob(entry, {
        label: `下载图片 ${i + 1} / ${images.length}`,
        ratio: 0.42 + 0.24 * (i / Math.max(1, images.length))
      });
      if (!raw) {
        failed += 1;
        continue;
      }
      try {
        const hit = await fetchBinary(mediaCandidates(raw, platform), {
          signal,
          maxBytes: MAX_IMAGE_BYTES
        });
        const type = String(hit.blob.type || "");
        if (type && !/^image\//i.test(type) && !/^application\/octet-stream/i.test(type)) {
          throw new Error("返回的不是图片");
        }
        const name = `images/${pad2(imageFiles.length + 1)}.${extForBlob(hit.blob, raw, "jpg")}`;
        entries.push({ name, blob: hit.blob });
        imageFiles.push({ source: raw, name });
      } catch (e) {
        if (signal.aborted) throw abortError();
        if (e && e.aborted) throw e;
        failed += 1;
        failedMedia.push({ kind: "image", url: raw, error: String((e && e.message) || e) });
      }
      updateJob(entry, {
        imageCount: imageFiles.length,
        failed,
        ratio: 0.42 + 0.24 * ((i + 1) / Math.max(1, images.length))
      });
    }

    for (let i = 0; i < videos.length; i += 1) {
      throwIfAborted(signal);
      const video = videos[i] || {};
      const raw = String(video.url || "");
      updateJob(entry, {
        label: videos.length ? `下载视频 ${i + 1} / ${videos.length}` : "整理文件",
        ratio: 0.66 + 0.22 * (i / Math.max(1, videos.length))
      });
      if (!raw) {
        failed += 1;
        continue;
      }
      const candidates = mediaCandidates(raw, platform, video.fallbacks);
      let direct = Number(video.size) > MAX_VIDEO_BYTES;
      // YouTube 的 muxed 格式常常不报 contentLength，先 HEAD 一次；
      // 其他平台 HEAD 可能被防盗链拒绝，直接走 fetch，超限后再转直连。
      if (!direct && !Number(video.size) && platform === "youtube") {
        const probed = await probeVideoSize(candidates, signal);
        direct = probed > MAX_VIDEO_BYTES;
      }
      let videoError = null;
      if (direct) {
        try {
          await saveVideoDirect(video, candidates, i);
        } catch (e) {
          videoError = e;
        }
      } else {
        try {
          let lastTick = 0;
          const hit = await fetchBinary(candidates, {
            signal,
            maxBytes: MAX_VIDEO_BYTES,
            cache: "no-store",
            onBytes: (bytes, total) => {
              const now = Date.now();
              if (now - lastTick < 500) return;
              lastTick = now;
              const mb = (value) => (value / 1048576).toFixed(1) + "MB";
              const amount = total ? `${mb(bytes)} / ${mb(total)}` : mb(bytes);
              // 按已下载字节推进进度条；不知道总大小时停在半程
              const fraction = total ? Math.max(0, Math.min(1, bytes / total)) : 0.5;
              updateJob(entry, {
                label: `下载视频 ${i + 1} / ${videos.length} · ${amount}`,
                ratio: 0.66 + 0.22 * ((i + fraction) / Math.max(1, videos.length))
              });
            }
          });
          const name = `videos/${pad2(videoFiles.length + 1)}.${extForBlob(hit.blob, raw, "mp4")}`;
          entries.push({ name, blob: hit.blob });
          videoFiles.push({ source: raw, name });
        } catch (e) {
          // 最高清晰度超过 80MB 时，改用 Chrome 直接下载到磁盘
          if (e && e.tooLarge) {
            try {
              await saveVideoDirect(video, candidates, i);
            } catch (directError) {
              videoError = directError;
            }
          } else {
            videoError = e;
          }
        }
      }
      if (videoError) {
        if (signal.aborted) throw abortError();
        if (videoError && videoError.aborted) throw videoError;
        failed += 1;
        failedMedia.push({
          kind: "video",
          url: raw,
          error: String((videoError && videoError.message) || videoError)
        });
      }
      updateJob(entry, {
        videoCount: videoFiles.length + externalVideos.length,
        failed,
        ratio: 0.66 + 0.22 * ((i + 1) / Math.max(1, videos.length))
      });
    }
  } finally {
    releaseMediaReferer();
  }

  throwIfAborted(signal);
  entries.push({
    name: "post.md",
    data: `\ufeff${postMarkdown(record, imageFiles, videoFiles, externalVideos, failed, failedMedia)}`
  });
  entries.push({
    name: "meta.json",
    data: JSON.stringify(metaJson(record, imageFiles, videoFiles, externalVideos, failed, failedMedia), null, 2)
  });

  const count = imageFiles.length + videoFiles.length + externalVideos.length;
  Object.assign(job, {
    imageCount: imageFiles.length,
    videoCount: videoFiles.length + externalVideos.length,
    externalVideoCount: externalVideos.length,
    count,
    failed,
    folder,
    fileName: zipName
  });
  updateJob(entry, { label: "打包 ZIP", ratio: 0.9 });

  let zipBlob = null;
  try {
    zipBlob = await makeZip(entries, {
      onProgress: (done, total) => {
        updateJob(entry, {
          label: `打包 ZIP ${done} / ${total}`,
          ratio: 0.9 + 0.06 * (done / Math.max(1, total))
        });
      }
    });
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) || "打包失败了，可能内容太大" };
  }

  throwIfAborted(signal);
  if (!(await ensureOffscreen())) {
    return { ok: false, error: "下载组件没有启动，刷新扩展后再试" };
  }

  updateJob(entry, { label: "准备下载", ratio: 0.97 });
  let published = null;
  try {
    published = await publishZipBlob(zipBlob);
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }

  throwIfAborted(signal);
  updateJob(entry, { label: "保存到下载文件夹", ratio: 0.99 });
  let downloadId = null;
  try {
    downloadId = await startDownload(published.url, `${folder}/${zipName}`);
  } catch (e) {
    revokeZipBlob(published.id);
    return { ok: false, error: String((e && e.message) || e) };
  }

  job.downloadId = downloadId;
  const heartbeat = setInterval(() => {
    updateJob(entry, { label: "保存到下载文件夹", ratio: 0.99 });
  }, 30000);
  try {
    await waitForDownload(downloadId, signal);
  } catch (e) {
    if (signal.aborted) return { ok: false, error: "已停止", stopped: true };
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    clearInterval(heartbeat);
    revokeZipBlob(published.id);
  }

  return {
    ok: true,
    zipName,
    count,
    imageCount: imageFiles.length,
    videoCount: videoFiles.length + externalVideos.length,
    externalVideoCount: externalVideos.length,
    externalVideos: externalVideos.map((item) => ({ name: item.name, path: item.path })),
    failed,
    title: record.title || "",
    folder,
    fileName: zipName,
    downloadId
  };
}

/* ------------------------------------------------------------------ */
/* 页面内按钮                                                          */
/* ------------------------------------------------------------------ */

async function inlineEnabled(platform) {
  try {
    const stored = await chrome.storage.local.get(INLINE_SETTINGS_KEY);
    const map = stored[INLINE_SETTINGS_KEY];
    return !(map && map[platform] === false);
  } catch (e) {
    return true;
  }
}

async function startInlineDownload(msg, sender) {
  const hit = safeInlineUrl(msg.url);
  if (!hit) return { ok: false, error: "不是可以下载的平台帖子" };
  if (!(await inlineEnabled(hit.platform))) {
    return { ok: false, error: `${hit.label} 页面按钮没有打开，先去设置页打开` };
  }
  const started = await startDownloadRequest({
    url: hit.url,
    tabId: sender.tab ? sender.tab.id : null,
    origin: "inline",
    inlineTabId: sender.tab ? sender.tab.id : null
  });
  if (!started.ok) return started;
  return { ok: true, id: started.job.id, ahead: started.ahead };
}

async function refreshInlineContentScripts() {
  let map = {};
  try {
    const stored = await chrome.storage.local.get(INLINE_SETTINGS_KEY);
    map = stored[INLINE_SETTINGS_KEY] || {};
  } catch (e) {
    map = {};
  }

  const patterns = [];
  for (const id of INLINE_PLATFORMS) {
    if (map[id] !== false && INLINE_TAB_MATCHES[id]) patterns.push(...INLINE_TAB_MATCHES[id]);
  }
  if (!patterns.length) return { ok: true, tabs: 0 };

  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: [...new Set(patterns)] });
  } catch (e) {
    return { ok: true, tabs: 0 };
  }
  let done = 0;
  for (const tab of tabs) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["content/inline-buttons.js"]
      });
      done += 1;
    } catch (e) {
      /* 受限标签页跳过 */
    }
  }
  return { ok: true, tabs: done };
}

/* ------------------------------------------------------------------ */
/* 消息                                                                */
/* ------------------------------------------------------------------ */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return false;

  if (msg.type === "quarry:inline-download") {
    if (!isFromContentScript(sender)) return false;
  } else if (!isFromExtensionPage(sender)) {
    return false;
  }

  if (msg.type === "quarry:download-start") {
    startDownloadRequest({ url: msg.url, tabId: msg.tabId, origin: "popup" })
      .then((result) => sendResponse(result))
      .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }

  if (msg.type === "quarry:download-status") {
    downloadRestore
      .then(() => sendResponse({ ok: true, job: latestJob }))
      .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }

  if (msg.type === "quarry:download-cancel") {
    downloadRestore
      .then(() => sendResponse(cancelDownload(msg.id)))
      .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }

  if (msg.type === "quarry:inline-download") {
    startInlineDownload(msg, sender)
      .then((result) => sendResponse(result))
      .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }

  if (msg.type === "quarry:inline-refresh") {
    refreshInlineContentScripts()
      .then((result) => sendResponse(result))
      .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }

  return false;
});

/* ------------------------------------------------------------------ */
/* 启动与定时检查                                                      */
/* ------------------------------------------------------------------ */

chrome.runtime.onInstalled.addListener(async () => {
  try {
    const stored = await chrome.storage.local.get(INLINE_SETTINGS_KEY);
    if (!stored[INLINE_SETTINGS_KEY]) {
      await chrome.storage.local.set({
        [INLINE_SETTINGS_KEY]: {
          wechat: true,
          instagram: true,
          xhs: true,
          x: true,
          facebook: true,
          pinterest: true,
          youtube: true,
          tiktok: true,
          douyin: true,
          kuaishou: true,
          bilibili: true
        }
      });
    }
  } catch (e) {
    /* ignore */
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === DOWNLOAD_ALARM) checkDownloadStale();
});

const downloadRestore = restoreDownloads();
clearMediaReferer();
