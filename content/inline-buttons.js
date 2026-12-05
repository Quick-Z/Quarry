/**
 * Quarry — 页面内下载按钮
 *
 * 设置页「页面按钮」打开对应平台后，刷信息流时鼠标移到帖子上，右上角才会出现
 * 「下载」，移开自动收起。点击后后台读取原图 / 原视频，打成一个用帖子标题命名的
 * zip 直接下载到本地。
 *
 * 跑在隔离世界，只发消息给后台，不在页面里做任何写操作。DOM 用 Shadow DOM 隔离，
 * 免得平台自己的样式把按钮挤变形。
 */
(() => {
  // 插件重载 / 补注入时别装两套；旧实例还连着扩展就只让它重读一次设置
  const prev = window.__quarryInlineButtons;
  if (prev && typeof prev.alive === "function" && prev.alive()) {
    try {
      prev.refresh();
    } catch (e) {
      /* ignore */
    }
    return;
  }

  const SETTINGS_KEY = "quarry:inline-platforms";
  const HOST_ATTR = "data-quarry-inline";

  function hostPlatform() {
    const host = location.hostname.toLowerCase();
    if (host === "mp.weixin.qq.com") return "wechat";
    if (host.endsWith("instagram.com")) return "instagram";
    if (host.endsWith("xiaohongshu.com")) return "xhs";
    if (host === "x.com" || host.endsWith(".x.com") || host.endsWith("twitter.com")) return "x";
    if (host.endsWith("facebook.com")) return "facebook";
    if (host === "pinterest.com" || host.endsWith(".pinterest.com") || host === "pin.it" || host === "www.pin.it") return "pinterest";
    if (host === "youtube.com" || host.endsWith(".youtube.com") || host === "youtu.be" || host.endsWith("youtube-nocookie.com")) return "youtube";
    if (host === "tiktok.com" || host.endsWith(".tiktok.com")) return "tiktok";
    if (host === "douyin.com" || host.endsWith(".douyin.com") || host.endsWith("iesdouyin.com")) return "douyin";
    if (
      host === "kuaishou.com" ||
      host.endsWith(".kuaishou.com") ||
      host.endsWith("chenzhongtech.com") ||
      host.endsWith("gifshow.com")
    ) return "kuaishou";
    if (host === "bilibili.com" || host.endsWith(".bilibili.com") || host === "b23.tv") return "bilibili";
    return "";
  }

  const PLATFORM = hostPlatform();
  if (!PLATFORM) return;

  let enabled = false;
  let started = false;
  let scanTimer = null;
  let sweepTimer = null;
  const tasks = new Map(); // 后台任务 id -> { panel, timer }
  let toastTimer = null;
  let toastHost = null;

  function alive() {
    try {
      return !!(chrome.runtime && chrome.runtime.id);
    } catch (e) {
      return false;
    }
  }

  window.__quarryInlineButtons = { alive, refresh: loadSetting };

  /* ------------------------------------------------------------------ */
  /* 样式                                                                */
  /* ------------------------------------------------------------------ */

  const PANEL_CSS = `
    :host {
      all: initial;
    }
    .wrap {
      position: relative;
      display: inline-flex;
      align-items: stretch;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      border: 1px solid rgba(255, 255, 255, 0.22);
      border-radius: 999px;
      background: rgba(18, 18, 18, 0.78);
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.24);
      backdrop-filter: blur(14px) saturate(1.5);
      -webkit-backdrop-filter: blur(14px) saturate(1.5);
      overflow: hidden;
      opacity: 0;
      transform: translateY(-4px) scale(0.98);
      pointer-events: none;
      transition: opacity 0.16s ease, transform 0.16s ease;
    }
    :host(.is-visible) .wrap {
      opacity: 1;
      transform: translateY(0) scale(1);
      pointer-events: auto;
    }
    .btn {
      appearance: none;
      -webkit-appearance: none;
      border: 0;
      background: transparent;
      color: #fff;
      border-radius: 0;
      height: 28px;
      padding: 0 11px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 4px;
      font-size: 12px;
      font-weight: 600;
      line-height: 1;
      letter-spacing: 0.01em;
      cursor: pointer;
      white-space: nowrap;
      transition: background 0.14s ease, opacity 0.14s ease;
    }
    .btn:hover { background: rgba(255, 255, 255, 0.14); }
    .btn:active { background: rgba(255, 255, 255, 0.2); }
    .btn:focus-visible { outline: 2px solid #4f9cf9; outline-offset: -2px; }
    .btn[disabled] { cursor: progress; opacity: 0.6; }
    .btn[data-state="done"] { background: rgba(15, 123, 108, 0.92); opacity: 1; }
    .btn[data-state="error"] { background: rgba(176, 59, 59, 0.94); opacity: 1; }
    .btn[data-state="running"] { background: rgba(35, 131, 226, 0.9); opacity: 1; }
    .bar {
      position: absolute;
      left: 0;
      right: 0;
      bottom: 0;
      height: 2px;
      overflow: hidden;
      pointer-events: none;
      opacity: 0;
      transition: opacity 0.18s ease;
    }
    .wrap[data-running="true"] .bar { opacity: 1; }
    .bar i {
      display: block;
      width: 0%;
      height: 100%;
      border-radius: 2px;
      background: linear-gradient(90deg, rgba(255, 255, 255, 0.72), #fff, rgba(255, 255, 255, 0.72));
      background-size: 200% 100%;
      box-shadow: 0 0 6px rgba(255, 255, 255, 0.5);
      transition: width 0.3s ease;
      animation: quarry-bar-shimmer 1.6s linear infinite;
    }
    @keyframes quarry-bar-shimmer {
      from { background-position: 200% 0; }
      to { background-position: -200% 0; }
    }
    .ico { width: 12px; height: 12px; display: block; flex: 0 0 auto; }
    .stack {
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 6px;
      pointer-events: none;
    }
    .notice {
      display: flex;
      align-items: center;
      gap: 4px;
      max-width: 280px;
      padding: 5px 9px;
      border-radius: 999px;
      background: rgba(15, 123, 108, 0.92);
      box-shadow: 0 3px 12px rgba(0, 0, 0, 0.2);
      color: #fff;
      font-size: 11.5px;
      font-weight: 600;
      line-height: 1.15;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      opacity: 0;
      transform: translateY(-3px);
      pointer-events: none;
      transition: opacity 0.2s ease, transform 0.2s ease;
    }
    .notice.show { opacity: 1; transform: translateY(0); }
    .notice[data-tone="warn"] { background: rgba(138, 93, 15, 0.94); }
    .notice .ico { width: 11px; height: 11px; }
  `;

  const TOAST_CSS = `
    :host { all: initial; }
    .toast {
      position: fixed;
      left: 50%;
      bottom: 34px;
      transform: translate(-50%, 10px);
      opacity: 0;
      pointer-events: none;
      max-width: min(420px, calc(100vw - 48px));
      padding: 9px 14px;
      border-radius: 10px;
      background: rgba(24, 24, 24, 0.94);
      color: #fff;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      font-size: 12.5px;
      line-height: 1.55;
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.32);
      transition: opacity 0.2s ease, transform 0.2s ease;
      z-index: 2147483001;
    }
    .toast.show { opacity: 1; transform: translate(-50%, 0); }
    .toast[data-tone="error"] { background: rgba(176, 59, 59, 0.96); }
    .toast[data-tone="success"] { background: rgba(15, 123, 108, 0.96); }
  `;

  /** 用 constructable stylesheet，绕开页面 CSP 对 <style> 的限制；老浏览器退回 <style> */
  function applyShadowStyles(shadow, css) {
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      shadow.adoptedStyleSheets = [sheet];
      return;
    } catch (e) {
      /* 退回下面的 style 标签 */
    }
    const style = document.createElement("style");
    style.textContent = css;
    shadow.appendChild(style);
  }

  /* ------------------------------------------------------------------ */
  /* 帖子定位                                                            */
  /* ------------------------------------------------------------------ */

  function absoluteAnchor(a, node, hostRe, pathRe) {
    if (!a || !node.contains(a)) return null;
    let u = null;
    try {
      u = new URL(a.getAttribute("href"), location.origin);
    } catch (e) {
      return null;
    }
    if (u.protocol !== "https:") return null;
    if (!hostRe.test(u.hostname.toLowerCase())) return null;
    if (!pathRe.test(u.pathname)) return null;
    return u;
  }

  const IG_POST_PATH = /^\/(?:[A-Za-z0-9._]+\/)?(?:p|reel|tv)\/[A-Za-z0-9_-]+/;

  function instagramCanonical(pathname) {
    const hit = String(pathname || "").match(/^\/(?:[A-Za-z0-9._]+\/)?(p|reel|tv)\/([A-Za-z0-9_-]+)/);
    return hit ? `https://www.instagram.com/${hit[1]}/${hit[2]}/` : "";
  }

  function instagramPostUrl(node) {
    if (node.__quarryDetailPost) return location.href.split("#")[0];
    const time = node.querySelector("time");
    const fromTime = time && absoluteAnchor(time.closest("a[href]"), node, /(^|\.)instagram\.com$/, IG_POST_PATH);
    if (fromTime) {
      const canonical = instagramCanonical(fromTime.pathname);
      if (canonical) return canonical;
    }
    const links = [...node.querySelectorAll('a[href*="/p/"], a[href*="/reel/"], a[href*="/tv/"]')];
    if (node.matches('a[href*="/p/"], a[href*="/reel/"], a[href*="/tv/"]')) links.unshift(node);
    for (const a of links) {
      const u = absoluteAnchor(a, node, /(^|\.)instagram\.com$/, IG_POST_PATH);
      if (u) {
        const canonical = instagramCanonical(u.pathname);
        if (canonical) return canonical;
      }
    }
    return "";
  }

  function xhsPostUrl(node) {
    const hits = [];
    for (const a of node.querySelectorAll("a[href]")) {
      const u = absoluteAnchor(a, node, /(^|\.)xiaohongshu\.com$/, /^\/(?:explore|discovery\/item)\/[0-9a-z]+/i);
      if (u) hits.push(u);
    }
    // 首页里的笔记链接带 xsec_token，丢了可能会打不开；优先带 token 的那条
    const withToken = hits.find((u) => /[?&]xsec_token=/.test(u.search));
    const hit = withToken || hits[0];
    if (hit) return hit.href.split("#")[0];
    // 笔记详情页里没有指向自己的链接，直接用地址栏
    if (node.__quarryXhsDetail) return location.href.split("#")[0];
    return "";
  }

  function xPostUrl(node) {
    const time = node.querySelector("time");
    const fromTime = time && absoluteAnchor(time.closest("a[href]"), node, /(^|\.)(x\.com|twitter\.com)$/, /^\/[^/]+\/status\/\d+/);
    if (fromTime) return `https://x.com${fromTime.pathname}`;
    for (const a of node.querySelectorAll('a[href*="/status/"]')) {
      const u = absoluteAnchor(a, node, /(^|\.)(x\.com|twitter\.com)$/, /^\/[^/]+\/status\/\d+/);
      if (u) return `https://x.com${u.pathname}`;
    }
    return "";
  }

  function facebookCanonical(raw) {
    let u = null;
    try {
      u = new URL(raw, location.origin);
    } catch (e) {
      return "";
    }
    if (u.protocol !== "https:" || !/(^|\.)facebook\.com$/i.test(u.hostname)) return "";
    const reel = u.pathname.match(/^\/reel\/(\d+)/i);
    if (reel) return `https://www.facebook.com/reel/${reel[1]}`;
    if (/^\/watch\/?$/i.test(u.pathname)) {
      const v = u.searchParams.get("v") || "";
      return v ? `https://www.facebook.com/watch/?v=${encodeURIComponent(v)}` : "";
    }
    // 帖子 / 视频 / 图片详情页的查询参数里可能带着访问上下文，原样保留最稳妥
    if (
      /^\/permalink\.php$/i.test(u.pathname) ||
      /^\/photo/i.test(u.pathname) ||
      /\/videos\/\d+/i.test(u.pathname) ||
      /\/(?:posts|permalink)\//i.test(u.pathname)
    ) {
      return u.href.split("#")[0];
    }
    return "";
  }

  function facebookPostUrl(node) {
    const selectors = [
      'a[href*="/posts/"]',
      'a[href*="permalink.php"]',
      'a[href*="story_fbid="]',
      'a[href*="/videos/"]',
      'a[href*="/reel/"]',
      'a[href*="/watch"]',
      'a[href*="/photo"]'
    ];
    for (const sel of selectors) {
      for (const a of node.querySelectorAll(sel)) {
        if (!node.contains(a)) continue;
        const url = facebookCanonical(a.getAttribute("href"));
        if (url) return url;
      }
      if (node.matches(sel)) {
        const url = facebookCanonical(node.getAttribute("href"));
        if (url) return url;
      }
    }
    if (node.__quarryDetailPost) return facebookCanonical(location.href);
    return "";
  }

  function pinterestPostUrl(node) {
    if (node.__quarryDetailPost) return location.href.split("#")[0];
    for (const a of node.querySelectorAll('a[href*="/pin/"]')) {
      const u = absoluteAnchor(a, node, /(^|\.)pinterest\.com$/, /^\/pin\/\d+/i);
      if (u) return `https://www.pinterest.com${u.pathname.match(/^\/pin\/\d+/i)[0]}/`;
    }
    return "";
  }

  function youtubePostUrl(node) {
    if (node.__quarryDetailPost) return location.href.split("#")[0];
    for (const a of node.querySelectorAll('a[href*="/watch"], a[href^="/shorts/"], a[href^="/live/"]')) {
      let u = null;
      try {
        u = new URL(a.getAttribute("href"), location.origin);
      } catch (e) {
        continue;
      }
      if (!/(^|\.)youtube\.com$|^youtu\.be$/i.test(u.hostname) || u.protocol !== "https:") continue;
      const id =
        u.searchParams.get("v") ||
        (u.pathname.match(/^\/(?:shorts|live)\/([A-Za-z0-9_-]{6,})/) || [])[1] ||
        (u.hostname === "youtu.be" ? u.pathname.split("/").filter(Boolean)[0] : "");
      if (id) return `https://www.youtube.com/watch?v=${id}`;
    }
    return "";
  }

  function tiktokPostUrl(node) {
    if (node.__quarryDetailPost) return location.href.split("?")[0].split("#")[0];
    for (const a of node.querySelectorAll('a[href*="/video/"], a[href*="/photo/"]')) {
      const u = absoluteAnchor(a, node, /(^|\.)tiktok\.com$/, /^\/@[^/]+\/(?:video|photo)\/\d+/);
      if (u) return `https://www.tiktok.com${u.pathname}/`;
    }
    return "";
  }

  function douyinPostUrl(node) {
    if (node.__quarryDetailPost) {
      const modalId = new URLSearchParams(location.search).get("modal_id") || "";
      const pathId = (location.pathname.match(/\/(?:video|note|slides)\/(\d{8,})/) || [])[1] || "";
      const id = pathId || modalId;
      return id ? `https://www.douyin.com/video/${id}` : location.href.split("?")[0].split("#")[0];
    }
    const links = [...node.querySelectorAll('[href*="/video/"], [href*="/note/"], [href*="/slides/"]')];
    if (node.matches('[href*="/video/"], [href*="/note/"], [href*="/slides/"]')) links.unshift(node);
    for (const a of links) {
      const u = absoluteAnchor(a, node, /(^|\.)douyin\.com$/, /^\/(?:video|note|slides)\/\d{8,}/);
      if (u) {
        const kind = u.pathname.split("/")[1];
        const id = u.pathname.match(/^\/(?:video|note|slides)\/(\d{8,})/)[1];
        return `https://www.douyin.com/${kind}/${id}`;
      }
    }
    return "";
  }

  function kuaishouPostUrl(node) {
    if (node.__quarryDetailPost) return location.href.split("?")[0].split("#")[0];
    for (const a of node.querySelectorAll('a[href*="/short-video/"], a[href*="/photo/"]')) {
      const u = absoluteAnchor(
        a,
        node,
        /(^|\.)(kuaishou\.com|chenzhongtech\.com|gifshow\.com)$/,
        /^\/(?:short-video|photo)\/[A-Za-z0-9_-]+/
      );
      if (u) {
        const id = u.pathname.match(/\/(?:short-video|photo)\/([A-Za-z0-9_-]+)/);
        if (id) return `https://www.kuaishou.com/short-video/${id[1]}`;
      }
    }
    return "";
  }

  function bilibiliPostUrl(node) {
    if (node.__quarryDetailPost) {
      const id = (location.pathname.match(/\/video\/((?:BV[A-Za-z0-9]+|av\d+))/i) || [])[1] || "";
      if (id) {
        const p = new URLSearchParams(location.search).get("p");
        return `https://www.bilibili.com/video/${id}${p ? `?p=${encodeURIComponent(p)}` : ""}`;
      }
      return location.href.split("#")[0];
    }
    for (const a of node.querySelectorAll('a[href*="/video/"]')) {
      const u = absoluteAnchor(
        a,
        node,
        /(^|\.)(bilibili\.com|b23\.tv)$/,
        /\/(?:video\/(?:BV[A-Za-z0-9]+|av\d+)|[A-Za-z0-9]+)/i
      );
      if (u) {
        const id = (u.pathname.match(/\/video\/((?:BV[A-Za-z0-9]+|av\d+))/i) || [])[1] || "";
        if (id) return `https://www.bilibili.com/video/${id}`;
        if (u.hostname === "b23.tv") return u.href.split("#")[0];
      }
    }
    return "";
  }

  /** 同一个容器可能有嵌套（例如 FB 的评论也在 role=article 里），只给最外层加按钮 */
  function outermost(nodes) {
    const list = [...nodes];
    const set = new Set(list);
    return list.filter((node) => {
      let p = node.parentElement;
      while (p) {
        if (set.has(p)) return false;
        p = p.parentElement;
      }
      return true;
    });
  }

  function isDetailNode(node) {
    return !!(node && (node.__quarryDetailPost || node.__quarryXhsDetail));
  }

  function detailMediaAnchor(root) {
    if (!root || typeof root.querySelectorAll !== "function") return null;
    const rootRect = root.getBoundingClientRect();
    if (!rootRect.width || !rootRect.height) return null;

    const media = [...root.querySelectorAll("video, img")]
      .map((node) => {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        if (rect.width < 160 || rect.height < 160) return null;
        if (rect.left < rootRect.left - 2 || rect.right > rootRect.right + 2) return null;
        if (rect.top < rootRect.top - 2 || rect.bottom > rootRect.bottom + 2) return null;
        if (rect.bottom <= 0 || rect.top >= innerHeight || rect.right <= 0 || rect.left >= innerWidth) return null;
        if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return null;
        return { node, rect, area: rect.width * rect.height };
      })
      .filter(Boolean)
      .sort((a, b) => b.area - a.area)[0];

    if (!media) return null;
    const mediaRect = media.rect;
    let best = null;
    let parent = media.node.parentElement;
    while (parent && parent !== root) {
      const rect = parent.getBoundingClientRect();
      if (parent.tagName !== "A" && parent.tagName !== "BUTTON" && rect.width > 0 && rect.height > 0) {
        const widthOk = Math.abs(rect.width - mediaRect.width) <= Math.max(8, mediaRect.width * 0.08);
        const heightOk = Math.abs(rect.height - mediaRect.height) <= Math.max(8, mediaRect.height * 0.08);
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height / 2;
        const centerInside =
          centerX >= rootRect.left - 8 &&
          centerX <= rootRect.right + 8 &&
          centerY >= rootRect.top - 8 &&
          centerY <= rootRect.bottom + 8;
        if (widthOk && heightOk && centerInside) best = parent;
      }
      parent = parent.parentElement;
    }
    if (best) return best;

    const rootWidthOk = Math.abs(rootRect.width - mediaRect.width) <= Math.max(8, mediaRect.width * 0.08);
    const rootHeightOk = Math.abs(rootRect.height - mediaRect.height) <= Math.max(8, mediaRect.height * 0.08);
    return rootWidthOk && rootHeightOk ? root : null;
  }

  function xhsContainers() {
    let nodes = [...document.querySelectorAll("section.note-item, div.note-item")];
    if (/^\/(?:explore|discovery\/item)\//i.test(location.pathname)) {
      const detail = document.querySelector("#noteContainer, .note-container");
      if (detail) {
        detail.__quarryXhsDetail = true;
        detail.__quarryDetailPost = true;
        nodes.push(detail);
      }
    }
    if (!nodes.length) {
      const set = new Set();
      document.querySelectorAll('a[href*="/explore/"], a[href*="/discovery/item/"]').forEach((a) => {
        const box = a.closest("section, li, article") || a.parentElement;
        if (box) set.add(box);
      });
      nodes = [...set];
    }
    return outermost(nodes);
  }

  function markDetail(nodes, node) {
    if (!node) return;
    node.__quarryDetailPost = true;
    nodes.push(node);
  }

  function pinterestContainers() {
    const nodes = [];
    if (/\/pin\/\d+/i.test(location.pathname)) {
      const detail = document.querySelector(
        '[data-test-id="closeup"], [data-test-id="pin-closeup"], [data-test-id="closeup-container"], main [data-test-id="pin"]'
      );
      markDetail(nodes, detail?.closest('[data-test-id="pin"], article') || detail);
    }
    document
      .querySelectorAll('[data-test-id="pin"], [data-grid-item], div[data-test-id="pinWrapper"]')
      .forEach((node) => nodes.push(node));
    if (!nodes.length) {
      document.querySelectorAll('a[href*="/pin/"]').forEach((a) => {
        const box = a.closest("article, li, [data-test-id]") || a.parentElement;
        if (box) nodes.push(box);
      });
    }
    return outermost(nodes);
  }

  function youtubeContainers() {
    const nodes = [];
    if (location.pathname === "/watch") {
      markDetail(
        nodes,
        document.querySelector("#player-container-inner, #player-container, #movie_player, ytd-player")
      );
    } else if (/^\/shorts\//.test(location.pathname)) {
      markDetail(
        nodes,
        document.querySelector('ytd-reel-video-renderer[is-active], #shorts-player, ytd-shorts')
      );
    }
    document
      .querySelectorAll('a#thumbnail[href*="/watch"], a[href^="/shorts/"], a[href^="/live/"]')
      .forEach((a) => {
        const box = a.closest(
          "ytd-rich-item-renderer, ytd-video-renderer, ytd-grid-video-renderer, ytd-compact-video-renderer, ytd-reel-item-renderer"
        );
        if (box) nodes.push(box);
      });
    return outermost(nodes);
  }

  function tiktokContainers() {
    const nodes = [];
    if (/\/(?:video|photo)\/\d+/.test(location.pathname)) {
      const player = document.querySelector(
        '[data-e2e="browse-video-player"], [data-e2e="video-player"], div[class*="DivVideoPlayer"], [data-e2e="browse-video"]'
      );
      markDetail(
        nodes,
        document.querySelector("article#one-column-item-0, [data-e2e='video-detail']") ||
          player?.closest("article") ||
          player
      );
    }
    document
      .querySelectorAll(
        '[data-e2e="recommend-list-item-container"], [data-e2e="search-card-container"], [data-e2e="user-post-item"]'
      )
      .forEach((node) => nodes.push(node));
    return outermost(nodes);
  }

  function douyinContainers() {
    const nodes = [];
    const modalId = new URLSearchParams(location.search).get("modal_id") || "";
    if (/\/(?:video|note|slides)\/\d{8,}/.test(location.pathname) || /^\d{8,}$/.test(modalId)) {
      const active =
        document.querySelector('[data-e2e="feed-active-video"], #sliderVideo') ||
        document.querySelector('[data-e2e="modal-video-container"]');
      const video = document.querySelector("video");
      const detail =
        active ||
        document.querySelector(
          '[data-e2e="video-detail"], [data-e2e="detail-video"], [data-e2e="video-player"], .xg-video-container'
        ) ||
        video?.parentElement;
      markDetail(nodes, detail?.closest("article") || detail);
    }
    document
      .querySelectorAll('[href*="/video/"], [href*="/note/"], [href*="/slides/"]')
      .forEach((a) => {
        const box =
          a.closest(
            'li, article, [data-e2e="feed-item"], [data-e2e*="item"], div[class*="videoCard"], div[class*="video-card"], div[class*="feed-item"]'
          ) || a;
        if (box) nodes.push(box);
      });
    return outermost(nodes);
  }

  function kuaishouContainers() {
    const nodes = [];
    if (/\/(?:short-video|photo)\//.test(location.pathname)) {
      const video = document.querySelector("video");
      const detail =
        document.querySelector(
          "#video-player, .video-player, .player-container, .video-container, .video-info, .short-video-detail"
        ) || video?.parentElement;
      markDetail(nodes, detail?.closest(".short-video-detail, article") || detail);
    }
    document.querySelectorAll('a[href*="/short-video/"], a[href*="/photo/"]').forEach((a) => {
      const box = a.closest("li, article, div[class*='video-card'], div[class*='feed-item']") || a.parentElement;
      if (box) nodes.push(box);
    });
    return outermost(nodes);
  }

  function bilibiliContainers() {
    const nodes = [];
    if (/\/video\/(?:BV[A-Za-z0-9]+|av\d+)/i.test(location.pathname)) {
      markDetail(
        nodes,
        document.querySelector("#bilibili-player, .bpx-player-container, #playerWrap, #movie_player")
      );
    }
    document.querySelectorAll('a[href*="/video/"]').forEach((a) => {
      const box = a.closest(
        ".bili-video-card, .video-card, .bili-video-card__wrap, li, article"
      );
      if (box) nodes.push(box);
    });
    return outermost(nodes);
  }

  const IG_RESERVED = new Set([
    "explore",
    "reels",
    "stories",
    "accounts",
    "direct",
    "about",
    "legal",
    "developer",
    "p",
    "reel",
    "tv",
    "s",
    "emails",
    "session",
    "challenge",
    "privacy",
    "terms",
    "help",
    "api",
    "oauth",
    "ads",
    "business",
    "creators",
    "directory",
    "topics",
    "locations",
    "invites",
    "download",
    "press",
    "jobs",
    "security",
    "music",
    "ar",
    "graphql",
    "ajax",
    "web"
  ]);

  function instagramProfilePath() {
    const hit = location.pathname.match(/^\/([A-Za-z0-9._]+)\/?(?:reels\/?)?$/);
    return !!hit && !IG_RESERVED.has(hit[1].toLowerCase());
  }

  function instagramContainers() {
    const nodes = [];
    if (IG_POST_PATH.test(location.pathname)) {
      const detail =
        document.querySelector("article") ||
        document.querySelector('div[role="dialog"]') ||
        document.querySelector("main");
      markDetail(nodes, detail);
      return outermost(nodes);
    }
    document.querySelectorAll("article").forEach((node) => nodes.push(node));
    if (!nodes.length || instagramProfilePath()) {
      document
        .querySelectorAll('main a[href*="/p/"], main a[href*="/reel/"], main a[href*="/tv/"]')
        .forEach((a) => {
          let u = null;
          try {
            u = new URL(a.getAttribute("href"), location.origin);
          } catch (e) {
            return;
          }
          if (IG_POST_PATH.test(u.pathname)) {
            a.__quarryGridPost = true;
            nodes.push(a);
          }
        });
    }
    return outermost(nodes);
  }

  function wechatContainers() {
    const nodes = [];
    if (/^\/s(?:\/|$)/.test(location.pathname)) {
      markDetail(nodes, document.querySelector("#js_content, .rich_media_content, #js_article"));
    }
    return outermost(nodes);
  }

  const CONFIG = {
    wechat: { top: 10, containers: wechatContainers, postUrlOf: () => location.href.split("#")[0] },
    instagram: { top: 64, detailTop: 12, gridTop: 8, containers: instagramContainers, postUrlOf: instagramPostUrl },
    xhs: { top: 8, detailOffset: 54, containers: xhsContainers, postUrlOf: xhsPostUrl },
    x: {
      top: 54,
      mediaTop: 10,
      mediaAnchor: true,
      containers: () => {
        let nodes = [...document.querySelectorAll('article[data-testid="tweet"]')];
        if (!nodes.length) nodes = [...document.querySelectorAll("article")];
        return outermost(nodes);
      },
      postUrlOf: xPostUrl
    },
    facebook: {
      top: 58,
      mediaBox: true,
      containers: () => outermost(document.querySelectorAll('div[role="article"]')),
      postUrlOf: facebookPostUrl
    },
    pinterest: {
      top: 64,
      detailTop: 10,
      containers: pinterestContainers,
      postUrlOf: pinterestPostUrl
    },
    youtube: {
      top: 10,
      containers: youtubeContainers,
      postUrlOf: youtubePostUrl
    },
    tiktok: {
      top: 10,
      fixed: true,
      containers: tiktokContainers,
      postUrlOf: tiktokPostUrl
    },
    douyin: {
      top: 10,
      detailTop: 60,
      fixed: true,
      containers: douyinContainers,
      postUrlOf: douyinPostUrl
    },
    kuaishou: {
      top: 10,
      containers: kuaishouContainers,
      postUrlOf: kuaishouPostUrl
    },
    bilibili: {
      top: 10,
      detailOffset: 54,
      containers: bilibiliContainers,
      postUrlOf: bilibiliPostUrl
    }
  }[PLATFORM];

  function ensurePositioned(node) {
    try {
      if (getComputedStyle(node).position === "static") {
        node.style.setProperty("position", "relative", "important");
      }
    } catch (e) {
      node.style.setProperty("position", "relative", "important");
    }
  }

  /* ------------------------------------------------------------------ */
  /* 按钮                                                                */
  /* ------------------------------------------------------------------ */

  const DOWN_ICON =
    '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.5v11"/><path d="m7.5 10.5 4.5 4.5 4.5-4.5"/><path d="M4.5 20h15"/></svg>';
  const CHECK_ICON =
    '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';

  function makeButton(label, icon) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn";
    btn.dataset.label = label;
    btn.setAttribute("aria-label", "下载这条帖子的图片和视频");
    btn.title = "打包成 zip 下载到本地";
    btn.innerHTML = `${icon}<span>${label}</span>`;
    return btn;
  }

  /** 鼠标进入帖子才显示按钮组，移开就收起来；键盘把焦点移进来时也显示 */
  function bindHover(host, article) {
    let hideTimer = null;
    const show = () => host.classList.add("is-visible");
    const hide = () => {
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => {
        if (!host.matches(":focus-within") && !host.matches(":hover") && !article.matches(":hover")) {
          host.classList.remove("is-visible");
        }
      }, 120);
    };
    const onFocusIn = () => host.classList.add("is-visible");
    const onFocusOut = () => {
      if (!article.matches(":hover")) hide();
    };
    article.addEventListener("pointerenter", show);
    article.addEventListener("pointerleave", hide);
    host.addEventListener("pointerenter", show);
    host.addEventListener("pointerleave", hide);
    host.addEventListener("focusin", onFocusIn);
    host.addEventListener("focusout", onFocusOut);
    host.__quarryHoverCleanup = () => {
      clearTimeout(hideTimer);
      article.removeEventListener("pointerenter", show);
      article.removeEventListener("pointerleave", hide);
      host.removeEventListener("pointerenter", show);
      host.removeEventListener("pointerleave", hide);
      host.removeEventListener("focusin", onFocusIn);
      host.removeEventListener("focusout", onFocusOut);
    };
    if (article.matches(":hover")) show();
  }

  function disposeHost(host) {
    if (!host) return;
    const target = host.__quarryTarget;
    if (target && target.__quarryHost === host) {
      try {
        target.__quarryHost = null;
      } catch (e) {
        /* ignore */
      }
    }
    try {
      if (typeof host.__quarryHoverCleanup === "function") host.__quarryHoverCleanup();
      if (typeof host.__quarryTrackCleanup === "function") host.__quarryTrackCleanup();
    } catch (e) {
      /* ignore */
    }
    if (host.__noticeTimer) clearTimeout(host.__noticeTimer);
    host.remove();
  }

  /** 帖子旁边的小提示：只在按钮下方停 2 秒多，不用整屏 toast 抢视线 */
  function showNotice(host, text, tone = "success") {
    const box = host.shadowRoot && host.shadowRoot.querySelector(".notice");
    if (!box) return;
    const label = box.querySelector("span");
    if (label) label.textContent = text;
    box.title = text;
    box.dataset.tone = tone;
    box.classList.remove("show");
    void box.offsetWidth;
    box.classList.add("show");
    if (host.__noticeTimer) clearTimeout(host.__noticeTimer);
    host.__noticeTimer = setTimeout(() => {
      host.__noticeTimer = null;
      box.classList.remove("show");
    }, 2600);
  }

  function hideNotice(host) {
    if (!host) return;
    if (host.__noticeTimer) {
      clearTimeout(host.__noticeTimer);
      host.__noticeTimer = null;
    }
    const box = host.shadowRoot && host.shadowRoot.querySelector(".notice");
    if (box) box.classList.remove("show");
  }

  function mediaBoxTop(article) {
    const rootRect = article.getBoundingClientRect();
    if (!rootRect.width || !rootRect.height) return null;
    let bestTop = null;
    for (const node of article.querySelectorAll("video, img")) {
      const rect = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      if (rect.width < 160 || rect.height < 160) continue;
      if (rect.top < rootRect.top - 2 || rect.bottom > rootRect.bottom + 2) continue;
      if (rect.bottom <= 0 || rect.top >= innerHeight || rect.right <= 0 || rect.left >= innerWidth) continue;
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) continue;
      if (bestTop == null || rect.top < bestTop) bestTop = rect.top;
    }
    if (bestTop == null) return null;
    return Math.max(CONFIG.top, Math.round(bestTop - rootRect.top + 10));
  }

  function hostPlacement(article, detail, anchor, boxTop) {
    let top = CONFIG.top;
    if (boxTop != null) top = boxTop;
    else if (detail && CONFIG.detailTop != null) top = CONFIG.detailTop;
    else if (article.__quarryGridPost && CONFIG.gridTop != null) top = CONFIG.gridTop;
    else if (anchor && anchor !== article && CONFIG.mediaTop != null) top = CONFIG.mediaTop;

    let side = CONFIG.side || "right";
    let offset = CONFIG.offset != null ? CONFIG.offset : 10;
    if (detail) {
      if (CONFIG.detailSide) side = CONFIG.detailSide;
      if (CONFIG.detailOffset != null) offset = CONFIG.detailOffset;
    } else if (article.__quarryGridPost) {
      if (CONFIG.gridSide) side = CONFIG.gridSide;
      if (CONFIG.gridOffset != null) offset = CONFIG.gridOffset;
    } else if (anchor && anchor !== article) {
      if (CONFIG.mediaSide) side = CONFIG.mediaSide;
      if (CONFIG.mediaOffset != null) offset = CONFIG.mediaOffset;
    }
    return { top, side, offset };
  }

  function applyPlacement(host, place) {
    host.style.setProperty("top", `${place.top}px`);
    if (place.side === "left") {
      host.style.setProperty("left", `${place.offset}px`);
      host.style.setProperty("right", "auto");
    } else {
      host.style.setProperty("right", `${place.offset}px`);
      host.style.setProperty("left", "auto");
    }
  }

  function decorate(article) {
    if (!enabled || !article) return;
    const url = CONFIG.postUrlOf(article);
    const detail = isDetailNode(article);
    const boxTop = CONFIG.mediaBox ? mediaBoxTop(article) : null;
    let existing = article.__quarryHost;
    if (!existing || !existing.isConnected) {
      article.__quarryHost = null;
      existing = article.querySelector(`[${HOST_ATTR}]`);
    }
    if (existing) {
      // 信息流复用了同一个容器、换成了另一条帖子：把按钮指向新的帖子
      if (!url) {
        if (!panelBusy(existing)) disposeHost(existing);
      } else if (existing.dataset.url !== url && !panelBusy(existing)) {
        existing.dataset.url = url;
        hideNotice(existing);
        resetButtons(existing);
      }
      if (url && (detail || (CONFIG.mediaAnchor && existing.__quarryAnchor === article))) {
        // 详情页首屏常常先挂出外层容器、后挂图片/播放器；媒体出现后把按钮补挪进去
        const nextAnchor = detailMediaAnchor(article) || article;
        if (existing.__quarryAnchor !== nextAnchor) {
          existing.__quarryAnchor = nextAnchor;
          if (!CONFIG.fixed) {
            ensurePositioned(nextAnchor);
            if (existing.parentElement !== nextAnchor) nextAnchor.appendChild(existing);
          }
        }
      }
      if (!CONFIG.fixed) applyPlacement(existing, hostPlacement(article, detail, existing.__quarryAnchor || article, boxTop));
      return;
    }
    if (!url) return;
    if (!detail) {
      const duplicate = [...document.querySelectorAll(`[${HOST_ATTR}]`)].find(
        (node) => node.isConnected && node.dataset.url === url
      );
      if (duplicate) return;
    }

    const mediaAnchor = detail || CONFIG.mediaAnchor ? detailMediaAnchor(article) : null;
    const anchor = mediaAnchor || article;
    if (!CONFIG.fixed) ensurePositioned(anchor);

    const place = hostPlacement(article, detail, anchor, boxTop);
    const host = document.createElement("div");
    host.setAttribute(HOST_ATTR, "");
    host.dataset.url = url;
    host.style.setProperty("position", CONFIG.fixed ? "fixed" : "absolute");
    applyPlacement(host, place);
    host.style.setProperty("z-index", "2147483000");
    host.style.setProperty("pointer-events", "none");
    host.__quarryTarget = article;
    host.__quarryAnchor = anchor;

    const shadow = host.attachShadow({ mode: "open" });
    applyShadowStyles(shadow, PANEL_CSS);

    const wrap = document.createElement("div");
    wrap.className = "wrap";
    wrap.setAttribute("role", "group");
    wrap.setAttribute("aria-label", "帖子下载");

    const downBtn = makeButton("下载", DOWN_ICON);
    downBtn.addEventListener("click", (ev) => onTaskClick(ev, host));
    wrap.append(downBtn);

    const bar = document.createElement("div");
    bar.className = "bar";
    bar.innerHTML = "<i></i>";
    wrap.append(bar);

    const notice = document.createElement("div");
    notice.className = "notice";
    notice.setAttribute("role", "status");
    notice.setAttribute("aria-live", "polite");
    notice.innerHTML = `${CHECK_ICON}<span></span>`;

    const stack = document.createElement("div");
    stack.className = "stack";
    stack.append(wrap, notice);
    shadow.append(stack);

    // 别让点击冒泡到平台自己的帖子链接 / 手势层（用冒泡阶段，别拦掉按钮自己的点击）
    ["pointerdown", "mousedown", "touchstart", "click"].forEach((type) => {
      host.addEventListener(type, (ev) => ev.stopPropagation());
    });

    article.__quarryHost = host;
    if (CONFIG.fixed) {
      const track = () => {
        const current = host.__quarryAnchor && host.__quarryAnchor.isConnected ? host.__quarryAnchor : article;
        if (!host.isConnected || !current.isConnected) return;
        const rect = current.getBoundingClientRect();
        if (!rect.width || !rect.height) {
          host.style.setProperty("visibility", "hidden");
          return;
        }
        const visible = rect.bottom > 0 && rect.top < window.innerHeight;
        host.style.setProperty("visibility", visible ? "visible" : "hidden");
        host.style.setProperty("top", `${Math.max(6, rect.top + place.top)}px`);
        if (place.side === "left") {
          host.style.setProperty("left", `${Math.max(8, rect.left + place.offset)}px`);
          host.style.setProperty("right", "auto");
        } else {
          host.style.setProperty("right", `${Math.max(8, window.innerWidth - rect.right + place.offset)}px`);
          host.style.setProperty("left", "auto");
        }
      };
      const observer = typeof ResizeObserver === "function" ? new ResizeObserver(track) : null;
      if (observer) observer.observe(article);
      window.addEventListener("scroll", track, true);
      window.addEventListener("resize", track);
      const timer = setInterval(track, 1000);
      host.__quarryTrackCleanup = () => {
        if (observer) observer.disconnect();
        window.removeEventListener("scroll", track, true);
        window.removeEventListener("resize", track);
        clearInterval(timer);
      };
      document.body.appendChild(host);
      track();
    } else {
      anchor.appendChild(host);
    }
    bindHover(host, article);
  }

  function buttonOf(host) {
    return host.shadowRoot ? host.shadowRoot.querySelector(".btn") : null;
  }

  function setLabel(btn, text, state) {
    if (!btn) return;
    const label = btn.querySelector("span");
    if (label) label.textContent = text;
    if (state) btn.dataset.state = state;
    else delete btn.dataset.state;
  }

  function setProgress(host, ratio, active) {
    if (!host || !host.shadowRoot) return;
    const wrap = host.shadowRoot.querySelector(".wrap");
    const fill = host.shadowRoot.querySelector(".bar > i");
    if (!wrap || !fill) return;
    const value = Math.max(0, Math.min(1, Number(ratio) || 0));
    if (active) {
      wrap.dataset.running = "true";
      fill.style.width = `${Math.round(value * 100)}%`;
    } else {
      delete wrap.dataset.running;
      fill.style.width = "0%";
    }
  }

  function resetButtons(host) {
    const btn = buttonOf(host);
    if (!btn) return;
    btn.disabled = false;
    delete btn.dataset.state;
    btn.title = "打包成 zip 下载到本地";
    setLabel(btn, btn.dataset.label || "下载");
    setProgress(host, 0, false);
  }

  function panelBusy(host) {
    for (const row of tasks.values()) {
      if (row.panel === host) return true;
    }
    return false;
  }

  function setBusy(host, text) {
    const btn = buttonOf(host);
    if (!btn) return;
    btn.disabled = true;
    delete btn.dataset.state;
    setLabel(btn, text, "running");
  }

  async function onTaskClick(ev, host) {
    ev.preventDefault();
    ev.stopPropagation();
    if (!enabled || panelBusy(host)) return;
    if (!alive()) {
      showToast("Quarry 刚更新过，刷新一下这个页面再试", "error");
      return;
    }

    const url = host.dataset.url || "";
    if (!url) {
      showToast("没找到这条帖子的链接", "error");
      return;
    }

    setBusy(host, "下载中…");
    setProgress(host, 0.03, true);

    let res = null;
    try {
      res = await chrome.runtime.sendMessage({ type: "quarry:inline-download", url });
    } catch (e) {
      resetButtons(host);
      showToast("扩展连接断开了，刷新页面再试", "error");
      return;
    }

    if (!res || !res.ok) {
      resetButtons(host);
      showToast((res && res.error) || "没有开始，再试一次", "error");
      return;
    }

    if (res.ahead > 0) {
      setLabel(buttonOf(host), "排队中…", "running");
      setProgress(host, 0, false);
    }

    const timer = setTimeout(() => {
      const row = tasks.get(res.id);
      if (!row) return;
      tasks.delete(res.id);
      resetButtons(row.panel);
      showToast("这次等太久了，先停在这里；需要的话再点一次", "error");
    }, 5 * 60 * 1000);

    tasks.set(res.id, { panel: host, timer });
  }

  function updateTaskProgress(id, msg) {
    const row = tasks.get(id);
    if (!row) return;
    const btn = buttonOf(row.panel);
    if (!btn) return;
    if (msg.status === "queued") {
      setLabel(btn, "排队中…", "running");
      setProgress(row.panel, 0, false);
      return;
    }
    const ratio = Math.max(0, Math.min(1, Number(msg.ratio) || 0));
    setLabel(btn, "下载中…", "running");
    setProgress(row.panel, ratio, true);
    btn.title = `${msg.label || "下载中"} · ${Math.round(ratio * 100)}%`;
  }

  function finishTask(id, msg) {
    const row = tasks.get(id);
    if (!row) return;
    tasks.delete(id);
    clearTimeout(row.timer);
    const btn = buttonOf(row.panel);

    if (msg.ok) {
      setProgress(row.panel, 1, true);
      setLabel(btn, "已下载", "done");
      if (btn) btn.title = "已下载";
      const name = String(msg.zipName || "").trim() || "帖子.zip";
      const failed = Number(msg.failed) || 0;
      showNotice(
        row.panel,
        failed ? `已下载 zip，有 ${failed} 个没拿到` : `已下载「${name}」`,
        failed ? "warn" : "success"
      );
      setTimeout(() => {
        if (panelBusy(row.panel)) return;
        resetButtons(row.panel);
      }, 4200);
      return;
    }

    setProgress(row.panel, 0, false);
    setLabel(btn, "下载失败", "error");
    if (btn) btn.title = msg.error || "下载失败";
    showToast(msg.needLogin ? "还没登录，先在这个浏览器里登录再试下载" : msg.error || "这次没有下载成功", "error");
    setTimeout(() => {
      if (panelBusy(row.panel)) return;
      resetButtons(row.panel);
    }, 3600);
  }

  /* ------------------------------------------------------------------ */
  /* 提示                                                                */
  /* ------------------------------------------------------------------ */

  function ensureToast() {
    if (toastHost && toastHost.isConnected) return toastHost;
    toastHost = document.createElement("div");
    toastHost.style.setProperty("position", "fixed");
    toastHost.style.setProperty("inset", "0");
    toastHost.style.setProperty("z-index", "2147483001");
    toastHost.style.setProperty("pointer-events", "none");
    const shadow = toastHost.attachShadow({ mode: "open" });
    applyShadowStyles(shadow, TOAST_CSS);
    const box = document.createElement("div");
    box.className = "toast";
    shadow.append(box);
    document.body.appendChild(toastHost);
    return toastHost;
  }

  function showToast(text, tone = "") {
    try {
      const host = ensureToast();
      const box = host.shadowRoot.querySelector(".toast");
      box.textContent = text;
      box.dataset.tone = tone;
      // 先摘掉 show 再打开，连续点两次也能重新播放动画
      box.classList.remove("show");
      void box.offsetWidth;
      box.classList.add("show");
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => box.classList.remove("show"), 3400);
    } catch (e) {
      /* 页面关闭时忽略 */
    }
  }

  /* ------------------------------------------------------------------ */
  /* 扫描与开关                                                          */
  /* ------------------------------------------------------------------ */

  function scan() {
    if (!enabled) return;
    document.querySelectorAll(`[${HOST_ATTR}]`).forEach((host) => {
      if (host.__quarryTarget && !host.__quarryTarget.isConnected) disposeHost(host);
    });
    let nodes = [];
    try {
      nodes = CONFIG.containers();
    } catch (e) {
      return;
    }
    nodes.forEach(decorate);
  }

  function scheduleScan() {
    if (!enabled || scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scan();
    }, 220);
  }

  function start() {
    if (started) return;
    started = true;
    const mo = new MutationObserver(scheduleScan);
    mo.observe(document.documentElement, { childList: true, subtree: true });
    sweepTimer = setInterval(scan, 4000);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") scan();
    });
    scan();
  }

  function cleanup() {
    document.querySelectorAll(`[${HOST_ATTR}]`).forEach(disposeHost);
    tasks.forEach((row) => clearTimeout(row.timer));
    tasks.clear();
  }

  function apply() {
    if (enabled) start();
    else cleanup();
  }

  async function loadSetting() {
    let on = true;
    try {
      const stored = await chrome.storage.local.get(SETTINGS_KEY);
      const map = stored[SETTINGS_KEY];
      on = !(map && map[PLATFORM] === false);
    } catch (e) {
      on = true;
    }
    const changed = on !== enabled;
    enabled = on;
    apply();
    if (changed) scheduleScan();
  }

  /* ------------------------------------------------------------------ */
  /* 消息                                                                */
  /* ------------------------------------------------------------------ */

  try {
    chrome.runtime.onMessage.addListener((msg) => {
      if (!msg || !msg.id) return;
      if (msg.type === "quarry:inline-result") finishTask(msg.id, msg);
      else if (msg.type === "quarry:inline-progress") updateTaskProgress(msg.id, msg);
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !changes[SETTINGS_KEY]) return;
      const next = changes[SETTINGS_KEY].newValue;
      enabled = !(next && next[PLATFORM] === false);
      apply();
      scheduleScan();
    });
  } catch (e) {
    /* 扩展上下文失效时忽略 */
  }

  loadSetting();
})();
