/**
 * Quarry — link validation for direct ZIP downloads.
 */

import { extractUrl } from "../shared/platforms.js";
import { collectableInfo } from "../shared/collect-core.js";

export const SUPPORTED_SITES_TEXT =
  "Quarry 支持公众号、小红书、Instagram、X、Facebook、Pinterest、YouTube、TikTok、抖音、快手和 Bilibili 的单条帖子";

export const UNSUPPORTED_SITE_HINT = `${SUPPORTED_SITES_TEXT}；别的网站可以把链接粘到下面试试。`;

export const DOWNLOADING_LABEL = "下载中…";

export const STOPPED_TEXT = "这次先停了，需要的话再下载一次。";

/**
 * Why this input cannot be downloaded yet. Returns an empty string when ready.
 * @param {string} raw
 * @returns {string}
 */
export function pasteIssue(raw) {
  const text = String(raw || "").trim();
  if (!text) return "先把帖子的链接粘进来";
  const url = extractUrl(text);
  if (!url) return "没认出链接，粘贴完整的帖子地址试试";
  const found = collectableInfo(url);
  if (!found.platform) return "这个链接暂时下载不了";
  if (!found.collectable) return "先打开具体帖子，再复制那条链接";
  return "";
}

/**
 * @param {string} raw
 * @returns {{ raw: string, url: string, issue: string, ready: boolean }}
 */
export function checkPaste(raw) {
  const text = String(raw || "").trim();
  const issue = pasteIssue(text);
  return { raw: text, url: issue ? "" : extractUrl(text), issue, ready: !!text && !issue };
}

/**
 * Keep only the URL when a whole share message is pasted.
 * @param {HTMLInputElement} input
 * @param {(url: string) => void} [onChange]
 * @returns {() => void}
 */
export function keepUrlOnPaste(input, onChange) {
  if (!input) return () => {};
  const onPaste = (event) => {
    const text = event.clipboardData ? event.clipboardData.getData("text") : "";
    const url = extractUrl(text);
    if (!url) return;
    event.preventDefault();
    input.value = url;
    if (typeof onChange === "function") onChange(url);
  };
  input.addEventListener("paste", onPaste);
  return () => input.removeEventListener("paste", onPaste);
}

/**
 * Set a live-region message without making screen readers repeat unchanged text.
 * @param {HTMLElement} el
 * @param {string} text
 * @param {""|"ok"|"error"|"warn"} [kind]
 * @param {string} [base]
 */
export function setLiveNote(el, text, kind = "", base = "") {
  if (!el) return;
  const cls =
    base ||
    el.dataset.baseClass ||
    el.className.replace(/\s*\b(hidden|is-\w+)\b/g, "").trim();
  el.dataset.baseClass = cls;
  const signature = `${kind}\u0000${text || ""}`;
  if (el.dataset.liveSig === signature && el.isConnected) return;
  el.dataset.liveSig = signature;
  el.setAttribute("role", kind === "error" ? "alert" : "status");
  el.setAttribute("aria-live", kind === "error" ? "assertive" : "polite");
  el.textContent = text || "";
  el.className = cls + (text ? "" : " hidden") + (kind ? ` is-${kind}` : "");
}
