/**
 * Quarry toolbar popup.
 *
 * 只负责一件事：粘贴链接，立刻读取并打包下载。
 * 下载在 background service worker 里继续，关掉弹窗不会中断。
 */

import { extractUrl } from "../shared/platforms.js";
import {
  pasteIssue,
  keepUrlOnPaste,
  setLiveNote,
  DOWNLOADING_LABEL,
  STOPPED_TEXT
} from "./paste-check.js";

const els = {};
const RESTORE_WINDOW = 10 * 60 * 1000;
let urlJob = null;
let urlView = "idle";
let urlJobId = "";
let pendingStart = false;

document.addEventListener("DOMContentLoaded", () => {
  init().catch((error) => {
    const note = document.getElementById("paste-note");
    if (note) {
      note.textContent = String((error && error.message) || error);
      note.classList.remove("hidden");
    }
  });
});

async function init() {
  [
    "btn-settings",
    "url-input",
    "btn-clear-url",
    "btn-download-url",
    "paste-progress",
    "paste-bar",
    "paste-fill",
    "paste-label",
    "btn-paste-cancel",
    "paste-note",
    "paste-done",
    "paste-done-text",
    "btn-paste-folder"
  ].forEach((id) => {
    els[camel(id)] = document.getElementById(id);
  });

  els.btnSettings.addEventListener("click", openSettings);
  els.btnClearUrl.addEventListener("click", clearUrl);
  els.btnDownloadUrl.addEventListener("click", onDownload);
  els.btnPasteCancel.addEventListener("click", onCancel);
  els.btnPasteFolder.addEventListener("click", openDownloadFolder);

  els.urlInput.addEventListener("input", () => {
    if (urlView === "done" || urlView === "error") {
      urlView = "idle";
      urlJob = null;
      urlJobId = "";
    }
    render();
  });
  els.urlInput.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    onDownload();
  });
  keepUrlOnPaste(els.urlInput, () => {
    urlView = "idle";
    urlJob = null;
    urlJobId = "";
    render();
  });

  render();
  els.urlInput.focus();

  const status = await send({ type: "quarry:download-status" });
  if (status && status.ok && status.job) restoreJob(status.job);

  chrome.runtime.onMessage.addListener((message) => {
    if (!message || message.type !== "quarry:download-job" || !message.job) return;
    onJob(message.job);
  });
}

function camel(id) {
  return id.replace(/-(\w)/g, (_, char) => char.toUpperCase());
}

function send(message) {
  return chrome.runtime.sendMessage(message).catch(() => null);
}

function sameUrl(a, b) {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    const path = (value) => value.replace(/\/+$/, "") || "/";
    return ua.hostname === ub.hostname && path(ua.pathname) === path(ub.pathname);
  } catch (error) {
    return a === b;
  }
}

async function openSettings() {
  try {
    await chrome.tabs.create({ url: chrome.runtime.getURL("app/options.html") });
  } catch (error) {
    chrome.runtime.openOptionsPage().catch(() => {});
  }
  window.close();
}

/* ------------------------------------------------------------------ */
/* Link download                                                       */
/* ------------------------------------------------------------------ */

function setNote(text, kind = "") {
  setLiveNote(els.pasteNote, text, kind, "paste-note");
}

function clearUrl() {
  if (urlView === "running") return;
  els.urlInput.value = "";
  urlView = "idle";
  urlJob = null;
  urlJobId = "";
  setNote("");
  render();
  els.urlInput.focus();
}

function setProgress(ratio, label) {
  const box = els.pasteProgress;
  if (!box) return;
  box.classList.remove("hidden");
  const pct = Math.round(Math.max(0, Math.min(1, ratio || 0)) * 100);
  els.pasteFill.style.width = `${pct}%`;
  els.pasteFill.classList.toggle("is-live", pct < 100);
  els.pasteBar.setAttribute("aria-valuenow", String(pct));
  els.pasteLabel.textContent = label || "";
}

function hideProgress() {
  els.pasteProgress.classList.add("hidden");
}

function showDone(current) {
  els.pasteDoneText.textContent = summaryOf(current);
  const title = doneTitle(current);
  els.pasteDone.title = title;
  els.btnPasteFolder.title = title || "打开下载文件夹";
  els.pasteDone.classList.remove("hidden");
}

function hideDone() {
  els.pasteDone.classList.add("hidden");
}

function render() {
  hideDone();
  els.btnClearUrl.classList.toggle("hidden", !els.urlInput.value || urlView === "running");

  if (urlView === "running") {
    els.btnDownloadUrl.textContent =
      urlJob && urlJob.status === "queued" ? "排队中…" : DOWNLOADING_LABEL;
    els.btnDownloadUrl.disabled = true;
    setProgress(urlJob && urlJob.ratio, (urlJob && urlJob.label) || "处理中");
    setNote("弹窗可以关，下载会继续在后台跑。");
    return;
  }

  hideProgress();
  const raw = els.urlInput.value.trim();
  const issue = raw ? pasteIssue(raw) : "";

  if (urlView === "done") {
    els.btnDownloadUrl.textContent = "再次下载";
    els.btnDownloadUrl.disabled = !raw || !!issue;
    if (urlJob) showDone(urlJob);
    return;
  }

  if (urlView === "error") {
    els.btnDownloadUrl.textContent = "重试";
    els.btnDownloadUrl.disabled = !raw || !!issue;
    return;
  }

  els.btnDownloadUrl.textContent = "下载";
  els.btnDownloadUrl.disabled = !raw || !!issue;
  setNote(issue && raw ? issue : "");
}

async function onDownload() {
  if (urlView === "running") return;

  const raw = els.urlInput.value.trim();
  const issue = pasteIssue(raw);
  if (issue) {
    setNote(issue, "error");
    els.urlInput.focus();
    return;
  }

  const url = extractUrl(raw);
  els.urlInput.value = url;
  urlView = "running";
  urlJob = { status: "running", url, ratio: 0.02, label: "打开页面…" };
  urlJobId = "";
  pendingStart = true;
  render();

  const result = await send({ type: "quarry:download-start", url });
  if (!result || !result.ok) {
    pendingStart = false;
    urlView = "error";
    urlJob = {
      ...(urlJob || {}),
      status: "error",
      error: (result && result.error) || "没启动起来，再试一次。"
    };
    setNote(urlJob.error, "error");
    render();
    return;
  }

  pendingStart = false;
  applyJob(result.job || { status: "running", url });
}

async function onCancel() {
  if (urlView !== "running") return;
  await send({ type: "quarry:download-cancel", id: urlJobId || undefined });
  urlView = "error";
  if (urlJob) {
    urlJob.status = "stopped";
    urlJob.label = "已停止";
  }
  setNote(STOPPED_TEXT);
  render();
}

function errorText(current) {
  if (!current) return "";
  if (current.needLogin) return "需要先登录，点开原帖登录后再下载一次。";
  return String(current.error || current.label || "");
}

function applyJob(next) {
  if (!next) return;
  urlJob = next;
  urlJobId = next.id || urlJobId;

  if (next.status === "running" || next.status === "queued") {
    urlView = "running";
  } else if (next.status === "done") {
    urlView = "done";
    if (!els.urlInput.value.trim() && next.url) els.urlInput.value = next.url;
    setNote("");
  } else if (next.status === "stopped") {
    urlView = "error";
    setNote(STOPPED_TEXT);
  } else {
    urlView = "error";
    setNote(errorText(next) || "没读到内容，再试一次。", "error");
  }
  render();
}

function restoreJob(stored) {
  if (!stored || stored.origin !== "popup") return;
  const at = stored.updatedAt || stored.finishedAt || stored.startedAt || 0;
  if (Date.now() - at > RESTORE_WINDOW) return;
  urlJob = stored;
  urlJobId = stored.id || "";
  if (!els.urlInput.value.trim() && stored.url) els.urlInput.value = stored.url;
  applyJob(stored);
}

function onJob(next) {
  if (!isJobMine(next)) return;
  applyJob(next);
}

function isJobMine(next) {
  if (!next || next.origin !== "popup") return false;
  if (next.id && next.id === urlJobId) return true;
  if (pendingStart) return true;
  const typed = extractUrl(els.urlInput ? els.urlInput.value : "");
  return !!(typed && next.url && sameUrl(next.url, typed));
}

/* ------------------------------------------------------------------ */
/* Result helpers                                                      */
/* ------------------------------------------------------------------ */

function positive(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function summaryOf(current) {
  const bits = [];
  const images = positive(current && current.imageCount);
  const videos = positive(current && current.videoCount);
  const externalVideos = positive(current && current.externalVideoCount);
  if (images) bits.push(`${images} 张图`);
  if (videos) {
    bits.push(`${videos} 个视频${externalVideos ? `（${externalVideos} 个在 ZIP 外）` : ""}`);
  }
  if (!images && !videos) {
    const count = positive(current && current.count);
    if (count) bits.push(`${count} 个文件`);
  }
  const failed = positive(current && current.failed);
  if (failed) bits.push(`${failed} 个失败`);
  return `已下载${bits.length ? ` · ${bits.join(" · ")}` : ""}`;
}

function doneTitle(current) {
  const file = String((current && current.fileName) || "").trim();
  const folder = String((current && current.folder) || "").trim();
  return [file, folder ? `保存到 ${folder}` : ""].filter(Boolean).join(" · ");
}

function openDownloadFolder() {
  try {
    if (chrome.downloads && typeof chrome.downloads.showDefaultFolder === "function") {
      chrome.downloads.showDefaultFolder();
      return;
    }
    if (chrome.downloads && urlJob && urlJob.downloadId != null) {
      chrome.downloads.show(urlJob.downloadId);
      return;
    }
    chrome.tabs.create({ url: "chrome://downloads/" });
  } catch (error) {
    setNote("没能打开下载文件夹，请从浏览器下载记录里查看。", "error");
  }
}
