/**
 * Quarry options: choose which sites expose inline download buttons.
 */

import { platformIcon } from "../shared/brand-icons.js";

const INLINE_KEY = "quarry:inline-platforms";

const PLATFORMS = [
  {
    id: "wechat",
    name: "微信公众号",
    desc: "文章页显示快捷下载按钮。"
  },
  {
    id: "instagram",
    name: "Instagram",
    desc: "首页、探索、帖子与 Reel 的右上角显示「下载」。"
  },
  {
    id: "xhs",
    name: "小红书",
    desc: "首页、搜索与笔记详情里的卡片显示快捷下载按钮。"
  },
  {
    id: "x",
    name: "X（Twitter）",
    desc: "时间线与单条帖子显示快捷下载按钮。"
  },
  {
    id: "facebook",
    name: "Facebook",
    desc: "动态流、照片与单条帖子显示快捷下载按钮。"
  },
  {
    id: "pinterest",
    name: "Pinterest",
    desc: "Pin 详情页显示快捷下载按钮，支持图片与视频 Pin。"
  },
  {
    id: "youtube",
    name: "YouTube",
    desc: "普通视频与 Shorts 详情页显示快捷下载按钮。"
  },
  {
    id: "tiktok",
    name: "TikTok",
    desc: "视频与图集详情页显示快捷下载按钮。"
  },
  {
    id: "douyin",
    name: "抖音",
    desc: "视频、图文与分享页显示快捷下载按钮。"
  },
  {
    id: "kuaishou",
    name: "快手",
    desc: "短视频详情页显示快捷下载按钮。"
  },
  {
    id: "bilibili",
    name: "Bilibili",
    desc: "视频详情页显示快捷下载按钮。"
  }
];

const list = document.getElementById("inline-platform-list");
const summary = document.getElementById("inline-summary");
const toastEl = document.getElementById("toast");
const rows = new Map();
let stored = {};
let toastTimer = null;

document.getElementById("btn-folder").addEventListener("click", openDownloadFolder);

init().catch((error) => {
  if (summary) summary.textContent = "读取失败";
  showToast(String((error && error.message) || error), "error");
});

async function init() {
  await loadSettings();
  buildRows();
  paint();
  if (PLATFORMS.some((platform) => stored[platform.id] === true)) {
    refreshInlineButtons();
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes[INLINE_KEY]) return;
    stored = sanitize(changes[INLINE_KEY].newValue);
    paint();
  });
}

async function loadSettings() {
  try {
    const got = await chrome.storage.local.get(INLINE_KEY);
    stored = sanitize(got && got[INLINE_KEY]);
  } catch (error) {
    stored = {};
    throw error;
  }
}

function sanitize(value) {
  const out = {};
  PLATFORMS.forEach((platform) => {
    out[platform.id] = !value || value[platform.id] !== false;
  });
  return out;
}

function buildRows() {
  list.innerHTML = "";
  PLATFORMS.forEach((definition) => {
    const li = document.createElement("li");
    li.className = "platform-row";

    const icon = document.createElement("span");
    icon.className = "platform-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.innerHTML = platformIcon(definition.id, 32);

    const main = document.createElement("div");
    main.className = "platform-main";

    const name = document.createElement("p");
    name.className = "platform-name";
    name.textContent = definition.name;

    const desc = document.createElement("p");
    desc.className = "platform-desc";
    desc.textContent = definition.desc;

    const switchWrap = document.createElement("div");
    switchWrap.className = "switch-wrap";

    const state = document.createElement("span");
    state.className = "switch-state";
    state.setAttribute("aria-hidden", "true");

    const label = document.createElement("label");
    label.className = "switch";

    const input = document.createElement("input");
    input.type = "checkbox";
    input.setAttribute("role", "switch");
    input.setAttribute("aria-label", `${definition.name} 页面内按钮`);

    const track = document.createElement("span");
    track.className = "switch-track";
    track.setAttribute("aria-hidden", "true");
    label.append(input, track);

    input.addEventListener("change", () => toggle(definition, input));

    switchWrap.append(state, label);
    main.append(name, desc);
    li.append(icon, main, switchWrap);
    list.appendChild(li);
    rows.set(definition.id, { input, state });
  });
  list.setAttribute("aria-busy", "false");
}

function paint() {
  let enabled = 0;
  PLATFORMS.forEach((platform) => {
    const row = rows.get(platform.id);
    if (!row) return;
    const on = stored[platform.id] === true;
    row.input.checked = on;
    row.input.setAttribute("aria-checked", on ? "true" : "false");
    row.state.textContent = on ? "已开启" : "关闭";
    if (on) enabled += 1;
  });
  summary.textContent = `${enabled} / ${PLATFORMS.length} 已开启`;
}

async function toggle(platform, input) {
  const on = input.checked;
  const previous = stored[platform.id] === true;
  stored = { ...stored, [platform.id]: on };
  input.disabled = true;
  paint();

  try {
    await chrome.storage.local.set({ [INLINE_KEY]: stored });
  } catch (error) {
    stored = { ...stored, [platform.id]: previous };
    paint();
    showToast("设置没存上，再试一次。", "error");
    return;
  } finally {
    input.disabled = false;
  }

  showToast(`${on ? "已打开" : "已关闭"} ${platform.name} 页面按钮`);
  refreshInlineButtons();
}

function refreshInlineButtons() {
  chrome.runtime.sendMessage({ type: "quarry:inline-refresh" }).catch(() => {});
}

function openDownloadFolder() {
  try {
    if (chrome.downloads && typeof chrome.downloads.showDefaultFolder === "function") {
      chrome.downloads.showDefaultFolder();
      return;
    }
    chrome.tabs.create({ url: "chrome://downloads/" });
  } catch (error) {
    showToast("没能打开下载文件夹，请从浏览器下载记录里查看。", "error");
  }
}

function showToast(text, kind = "") {
  if (!toastEl) return;
  if (toastTimer) clearTimeout(toastTimer);
  toastEl.textContent = text;
  toastEl.className = `toast${kind ? ` is-${kind}` : ""}`;
  toastEl.classList.remove("hidden");
  toastTimer = setTimeout(() => {
    toastTimer = null;
    toastEl.classList.add("hidden");
  }, 2200);
}
