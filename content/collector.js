/**
 * Quarry — 采集器（页面主世界）
 *
 * 只有一件事：把当前页面读成一份「标题 + 正文 + 图片 + 视频」的结构化数据。
 * 跑在 MAIN world，所以能读到小红书 / 公众号页面自己的全局数据；
 * 结果通过 window.postMessage 交给隔离世界的 collect-bridge.js，再由它送回扩展。
 *
 * 不写任何东西回页面，不点关注、不点赞；多图/视频优先从页面内嵌 JSON
 * 或平台接口一次拿全，只有 JSON 读不到时才在 DOM 兜底里从头到尾翻一遍轮播。
 */
(() => {
  const VERSION = 25;
  // S5 / S6：版本号和 teardown 不再挂在 window 上（页面可写、可零成本识别），也不再替换全局 postMessage。
  // 改成私有探测事件：已有实例在捕获阶段回 { version, teardown } 并拦下事件。
  // 版本一样或更新就跳过；旧的先摘掉监听再装新的，老标签页不用刷新也能用上新采集器（后台按版本号补注入）。
  const PROBE_EVENT = "quarry:collector-probe";
  const ARM_EVENT = "quarry:collector-arm";
  {
    const probe = {};
    try {
      window.dispatchEvent(new CustomEvent(PROBE_EVENT, { detail: probe }));
    } catch (e) {
      /* ignore */
    }
    if ((Number(probe.version) || 0) >= VERSION) return;
    if (typeof probe.teardown === "function") {
      try {
        probe.teardown();
      } catch (e) {
        /* ignore */
      }
    }
  }
  // ≤6 的旧实例把版本号和 teardown 挂在 window 上：摘掉它的监听，顺手把全局标记清掉。
  // 它们换掉的 window.postMessage 包装没法还原（原生函数没留下），所以本版的来源字符串都换了新名字，
  // 包装只拦旧名字，拦不到新消息；旧实例也收不到新请求。页面刷新后包装自然消失。
  if (typeof window.__quarryCollectorTeardown === "function") {
    try {
      window.__quarryCollectorTeardown();
    } catch (e) {
      /* ignore */
    }
  }
  try {
    delete window.__quarryCollectorTeardown;
    delete window.__quarryCollectorVersion;
  } catch (e) {
    /* ignore */
  }

  // S5：和 collect-bridge.js 的 BRIDGE_PROTOCOL 4 配套。请求带后台「上膛」时给的一次性 req 密钥，
  // 回包带 reply 密钥（见 shared/msg-guard.js）
  const SRC_IN = "quarry-collect-req";
  const SRC_OUT = "quarry-collect-result";

  /* ------------------------------------------------------------------ */
  /* 消息                                                                */
  /* ------------------------------------------------------------------ */

  let inFlight = null;
  // 后台最近一次上膛给的密钥；req 用一次就作废
  let armed = null;
  // 先拿住当前的 postMessage：之后页面再改写它也截不到回包
  const postToWindow = window.postMessage.bind(window);

  function onProbe(ev) {
    ev.stopImmediatePropagation();
    const d = ev.detail;
    if (d && typeof d === "object") {
      d.version = VERSION;
      d.teardown = teardown;
    }
  }

  function onArm(ev) {
    ev.stopImmediatePropagation();
    const d = ev.detail;
    if (!d || typeof d !== "object") return;
    const req = typeof d.req === "string" ? d.req : "";
    const replyKey = typeof d.reply === "string" ? d.reply : "";
    d.req = "";
    d.reply = "";
    d.version = VERSION;
    if (req.length < 16 || replyKey.length < 16) return;
    armed = { req, reply: replyKey };
    d.ok = true;
  }

  function onPageMessage(ev) {
    if (ev.source !== window || ev.origin !== location.origin) return;
    const data = ev.data;
    if (!data || data.source !== SRC_IN || !data.id) return;
    // 密钥对不上（还没上膛 / 页面伪造）：回一个不带密钥的 unarmed，bridge 让后台重新上膛再发
    if (!armed || typeof data.key !== "string" || data.key !== armed.req) {
      postToWindow({ source: SRC_OUT, id: data.id, unarmed: true }, "*");
      return;
    }
    const replyKey = armed.reply;
    armed = null;

    if (data.type === "collect") {
      // 扩展那边可能因为页面跳转重发同一条请求，这里只跑一次；每条请求用自己的密钥回
      if (!inFlight) {
        inFlight = collectSafely(data.url).finally(() => {
          inFlight = null;
        });
      }
      inFlight.then((result) => reply(data.id, replyKey, result));
    }
  }

  function teardown() {
    window.removeEventListener("message", onPageMessage);
    window.removeEventListener(PROBE_EVENT, onProbe, true);
    window.removeEventListener(ARM_EVENT, onArm, true);
  }

  window.addEventListener(PROBE_EVENT, onProbe, true);
  window.addEventListener(ARM_EVENT, onArm, true);
  window.addEventListener("message", onPageMessage);

  function reply(id, key, result) {
    try {
      postToWindow({ source: SRC_OUT, id, key, result, version: VERSION }, "*");
    } catch (e) {
      /* ignore */
    }
  }

  let requestedUrl = "";

  /** 后台请求的那条帖子地址；页面被重定向/复用成别的页面时，用它来核对 id */
  function sourceUrl() {
    return requestedUrl || location.href;
  }

  async function collectSafely(url) {
    requestedUrl = String(url || location.href);
    try {
      const platform = detectPlatform(requestedUrl);
      // Instagram 的 DOM 兜底要逐张翻轮播，后台标签页的定时器会被钳到约 1 秒，留足时间
      const timeout = platform === "instagram" ? 75000 : 60000;
      const data = await withTimeout(runCollector(platform, requestedUrl), timeout);
      return normalize(data, platform, requestedUrl);
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e), platform: detectPlatform(location.href) };
    }
  }

  /* ------------------------------------------------------------------ */
  /* 工具                                                                */
  /* ------------------------------------------------------------------ */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function withTimeout(promise, ms) {
    return Promise.race([
      promise,
      sleep(ms).then(() => {
        throw new Error("页面读取超时");
      })
    ]);
  }

  async function waitFor(fn, timeout = 10000, step = 250) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      try {
        const hit = fn();
        if (hit) return hit;
      } catch (e) {
        /* ignore */
      }
      await sleep(step);
    }
    return null;
  }

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  function textOf(sel, root = document) {
    const el = typeof sel === "string" ? $(sel, root) : sel;
    return el ? String(el.innerText || el.textContent || "").replace(/\u00a0/g, " ").trim() : "";
  }

  function meta(prop) {
    const el =
      document.querySelector(`meta[property="${prop}"]`) ||
      document.querySelector(`meta[name="${prop}"]`) ||
      document.querySelector(`meta[itemprop="${prop}"]`);
    return el ? String(el.getAttribute("content") || "").trim() : "";
  }

  function abs(url) {
    const raw = String(url || "").trim();
    if (!raw) return "";
    if (/^(data:|blob:|javascript:)/i.test(raw)) return "";
    try {
      const u = new URL(raw, location.href);
      // 老页面里常给 http 的图，扩展只申请了 https 权限，这里统一升级
      if (
        u.protocol === "http:" &&
        /(^|\.)(qpic\.cn|xhscdn\.com|twimg\.com|fbcdn\.net|cdninstagram\.com|pinimg\.com|ytimg\.com|tiktokcdn\.com|tiktokcdn-us\.com|tiktokv\.com|ibytedtos\.com|douyinvod\.com|douyinpic\.com|douyinstatic\.com|byteimg\.com|douyinvod\.com|kwaicdn\.com|ksyun\.com|bilivideo\.com|bilivideo\.cn|hdslb\.com|biliimg\.com)$/i.test(
          u.hostname
        )
      ) {
        u.protocol = "https:";
      }
      return u.href;
    } catch (e) {
      return "";
    }
  }

  function hostOf(url) {
    try {
      return new URL(url).hostname.toLowerCase();
    } catch (e) {
      return "";
    }
  }

  // t51.<数字>-19 是 Instagram 各版本的头像 CDN 路径（t51.2885-19、t51.82787-19、
  // t51.89012-19……），正文图片用的是 -15，不能只认某一个固定编号。
  const AVATAR_HINT =
    /avatar|head_img|profile|t39\.3042|t51\.\d+-19|_rs\/|aweme\/100x100|yt3\.|rsrc\.php|emotion|emoji|sticker|qrcode|qr_code|icon/i;

  function isJunkImage(url, width) {
    if (!url) return true;
    if (/^data:image\/(gif|svg)/i.test(url)) return true;
    if (/\.svg(\?|$)/i.test(url)) return true;
    if (AVATAR_HINT.test(url)) return true;
    if (width && width < 120) return true;
    return false;
  }

  function decodeText(value) {
    return String(value || "")
      .replace(/\\u0026/gi, "&")
      .replace(/\\\//g, "/")
      .replace(/&amp;/gi, "&")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">");
  }

  function parseJson(text) {
    try {
      const raw = String(text || "").trim();
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  function jsonFromScript(idOrMatcher) {
    const scripts = $$("script");
    const script =
      typeof idOrMatcher === "string"
        ? document.getElementById(idOrMatcher) ||
          scripts.find((node) => node.id === idOrMatcher)
        : scripts.find((node) => idOrMatcher.test(node.textContent || ""));
    if (!script) return null;
    const text = script.textContent || "";
    const decoded = script.id === "RENDER_DATA" ? (() => {
      try {
        return decodeURIComponent(text);
      } catch (e) {
        return text;
      }
    })() : text;
    return parseJson(decoded);
  }

  function jsonFromAssignment(name) {
    const direct = window[name];
    if (direct && typeof direct === "object") return direct;
    for (const script of $$("script")) {
      const text = script.textContent || "";
      const index = text.indexOf(name);
      if (index < 0) continue;
      const eq = text.indexOf("=", index + name.length);
      if (eq < 0) continue;
      let body = text.slice(eq + 1).trim();
      const end = body.search(/;\s*(?:\(function|<\/script>|$)/);
      if (end >= 0) body = body.slice(0, end);
      body = body.replace(/;\s*$/, "").trim();
      const data = parseJson(body);
      if (data) return data;
    }
    return null;
  }

  function deepFind(root, predicate, maxDepth = 18) {
    if (!root || typeof root !== "object") return null;
    const stack = [{ value: root, depth: 0 }];
    const seen = new WeakSet();
    let visited = 0;
    while (stack.length && visited < 50000) {
      const row = stack.pop();
      const value = row && row.value;
      const depth = row ? row.depth : 0;
      if (!value || typeof value !== "object" || seen.has(value) || depth > maxDepth) continue;
      seen.add(value);
      visited += 1;
      try {
        if (predicate(value)) return value;
      } catch (e) {
        /* ignore one malformed branch */
      }
      if (Array.isArray(value)) {
        for (let i = value.length - 1; i >= 0; i -= 1) {
          if (value[i] && typeof value[i] === "object") stack.push({ value: value[i], depth: depth + 1 });
        }
      } else {
        const keys = Object.keys(value);
        for (let i = keys.length - 1; i >= 0; i -= 1) {
          const child = value[keys[i]];
          if (child && typeof child === "object") stack.push({ value: child, depth: depth + 1 });
        }
      }
    }
    return null;
  }

  function collectUrls(value, accept, out = [], depth = 0, seen = new WeakSet()) {
    if (!value || depth > 12) return out;
    if (typeof value === "string") {
      const url = decodeText(value);
      if (/^https?:\/\//i.test(url) && accept(url) && !out.includes(url)) out.push(url);
      return out;
    }
    if (typeof value !== "object" || seen.has(value)) return out;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach((child) => collectUrls(child, accept, out, depth + 1, seen));
      return out;
    }
    Object.values(value).forEach((child) => collectUrls(child, accept, out, depth + 1, seen));
    return out;
  }

  function isoTime(value) {
    if (value == null || value === "") return "";
    if (typeof value === "number" || /^\d{10,13}$/.test(String(value))) {
      const number = Number(value);
      if (!Number.isFinite(number)) return "";
      const ms = String(Math.trunc(number)).length > 10 ? number : number * 1000;
      const date = new Date(ms);
      return Number.isNaN(date.getTime()) ? "" : date.toISOString();
    }
    const date = new Date(String(value));
    return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
  }

  function pickText(...values) {
    for (const value of values) {
      const text = String(value || "").trim();
      if (text) return text;
    }
    return "";
  }

  function dedupeUrls(values) {
    return [...new Set((values || []).map(decodeText).filter((url) => /^https?:\/\//i.test(url)))];
  }

  /* ------------------------------------------------------------------ */
  /* Markdown                                                            */
  /* ------------------------------------------------------------------ */

  const BLOCK = new Set([
    "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DIV", "DL", "DD", "DT", "FIELDSET",
    "FIGCAPTION", "FIGURE", "FOOTER", "FORM", "H1", "H2", "H3", "H4", "H5", "H6",
    "HEADER", "HR", "LI", "MAIN", "NAV", "OL", "P", "PRE", "SECTION", "TABLE", "UL"
  ]);

  function escapeMd(text) {
    return String(text || "")
      .replace(/\u200b/g, "")
      .replace(/\\/g, "\\\\")
      .replace(/([`*_[\]])/g, "\\$1");
  }

  function imageSrc(img) {
    const raw =
      img.getAttribute("data-src") ||
      img.getAttribute("data-original") ||
      img.getAttribute("data-lazy-src") ||
      img.getAttribute("data-actualsrc") ||
      img.currentSrc ||
      img.getAttribute("src") ||
      "";
    return abs(raw);
  }

  function inlineMd(node) {
    let out = "";
    node.childNodes.forEach((n) => {
      if (n.nodeType === 3) {
        out += escapeMd(String(n.nodeValue || "").replace(/\s+/g, " "));
        return;
      }
      if (n.nodeType !== 1) return;
      const tag = n.tagName;
      if (tag === "BR") {
        out += "  \n";
        return;
      }
      if (tag === "IMG") {
        const src = imageSrc(n);
        if (!src || isJunkImage(src, n.naturalWidth)) return;
        const alt = String(n.getAttribute("alt") || "").replace(/[\]\n]/g, " ").trim();
        out += `![${alt}](${src})`;
        return;
      }
      if (tag === "STRONG" || tag === "B") {
        const t = inlineMd(n).trim();
        if (t) out += `**${t}**`;
        return;
      }
      if (tag === "EM" || tag === "I") {
        const t = inlineMd(n).trim();
        if (t) out += `*${t}*`;
        return;
      }
      if (tag === "CODE") {
        out += "`" + String(n.textContent || "").replace(/`/g, "'") + "`";
        return;
      }
      if (tag === "A") {
        const href = abs(n.getAttribute("href"));
        const t = inlineMd(n).trim();
        if (!t) return;
        out += href && !href.startsWith(location.origin) ? `[${t}](${href})` : t;
        return;
      }
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "IFRAME" || tag === "SVG") return;
      if (BLOCK.has(tag)) {
        const inner = blockMd(n);
        if (inner) out += `\n\n${inner}\n\n`;
        return;
      }
      out += inlineMd(n);
    });
    return out;
  }

  function blockMd(el) {
    const tag = el.tagName;
    if (/^H[1-6]$/.test(tag)) {
      const t = inlineMd(el).trim();
      return t ? `${"#".repeat(Number(tag[1]))} ${t}` : "";
    }
    if (tag === "P") return inlineMd(el).trim();
    if (tag === "HR") return "---";
    if (tag === "PRE") {
      const code = String(el.textContent || "").replace(/\n+$/, "");
      return code ? "```\n" + code + "\n```" : "";
    }
    if (tag === "BLOCKQUOTE") {
      const inner = inlineMd(el).trim();
      return inner ? inner.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n") : "";
    }
    if (tag === "UL" || tag === "OL") {
      const items = [...el.children].filter((c) => c.tagName === "LI");
      return items
        .map((li, i) => {
          const bullet = tag === "OL" ? `${i + 1}. ` : "- ";
          const body = inlineMd(li)
            .trim()
            .replace(/\n{3,}/g, "\n\n");
          return bullet + body.replace(/\n/g, "\n  ");
        })
        .join("\n");
    }
    if (tag === "TABLE") {
      const rows = $$("tr", el).map((tr) =>
        $$("th,td", tr).map((cell) => inlineMd(cell).replace(/\n+/g, " ").trim())
      );
      if (!rows.length) return "";
      const width = Math.max(...rows.map((r) => r.length));
      const line = (cells) => `| ${cells.concat(Array(width - cells.length).fill("")).join(" | ")} |`;
      return [line(rows[0]), `| ${Array(width).fill("---").join(" | ")} |`, ...rows.slice(1).map(line)].join("\n");
    }
    return inlineMd(el).trim();
  }

  function cleanMarkdown(md) {
    return String(md || "")
      .replace(/\r\n/g, "\n")
      .replace(/\u00a0/g, " ")
      .replace(/[ \t]+$/gm, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function textFromMarkdown(md) {
    return String(md || "")
      .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/[#>*_`~\-]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function mdImages(md) {
    const out = [];
    const seen = new Set();
    const re = /!\[([^\]]*)\]\((https?:[^)\s]+)\)/g;
    let m;
    while ((m = re.exec(md))) {
      const url = m[2];
      if (!url || seen.has(url)) continue;
      seen.add(url);
      out.push({ url, alt: m[1] || "" });
    }
    return out;
  }

  function imagesToMarkdown(images) {
    return images.map((img) => `![](${img.url})`).join("\n\n");
  }

  /** 小红书 / X 的正文常以 #话题 开头，转 Markdown 时别让它变成标题 */
  function escapeLeadingHash(text) {
    return String(text || "").replace(/^(\s*)#/gm, "$1\\#");
  }

  /* ------------------------------------------------------------------ */
  /* 平台判断                                                            */
  /* ------------------------------------------------------------------ */

  function detectPlatform(url) {
    const host = hostOf(url || location.href);
    if (!host) return "generic";
    if (host === "mp.weixin.qq.com") return "wechat";
    if (host.endsWith("xiaohongshu.com") || host.endsWith("xhslink.com")) return "xhs";
    if (host.endsWith("instagram.com")) return "instagram";
    if (host === "x.com" || host.endsWith("twitter.com")) return "x";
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
    return "generic";
  }

  function runCollector(platform, url) {
    switch (platform) {
      case "wechat":
        return collectWechat();
      case "xhs":
        return collectXhs();
      case "instagram":
        return collectInstagram();
      case "x":
        return collectX();
      case "facebook":
        return collectFacebook(url);
      case "pinterest":
        return collectPinterest();
      case "youtube":
        return collectYoutube();
      case "tiktok":
        return collectTiktok();
      case "douyin":
        return collectDouyin();
      case "kuaishou":
        return collectKuaishou();
      case "bilibili":
        return collectBilibili();
      default:
        return collectGeneric();
    }
  }

  /* ------------------------------------------------------------------ */
  /* 公众号                                                              */
  /* ------------------------------------------------------------------ */

  async function collectWechat() {
    await waitFor(() => $("#js_content") || window.cgiDataNew || $("#activity-name"), 12000);

    const cgi = window.cgiDataNew || {};
    const content = $("#js_content");
    const gallery = !!(
      (content && content.querySelector(".image_content, #js_image_content")) ||
      document.body.classList.contains("page_share_img")
    );

    const title =
      textOf("#activity-name") ||
      textOf(".rich_media_title") ||
      textOf("#js_image_content .rich_media_title") ||
      cgi.title ||
      meta("og:title") ||
      document.title;

    const author = textOf("#js_name") || textOf(".profile_nickname") || cgi.nick_name || meta("author");
    const published = cgi.create_time || textOf("#publish_time") || "";
    const desc = String(cgi.desc || "").trim();

    let markdown = "";
    let images = [];

    if (gallery) {
      const pics = Array.isArray(cgi.picture_page_info_list) ? cgi.picture_page_info_list : [];
      images = pics
        .map((p) => ({ url: abs(p && p.cdn_url), w: p && p.width, h: p && p.height }))
        .filter((p) => p.url);
      if (!images.length && content) {
        images = $$("img", content)
          .map((img) => ({ url: imageSrc(img), w: img.naturalWidth }))
          .filter((p) => p.url && !isJunkImage(p.url, p.w));
      }
      // 图文可能同一张图既有原图又有水印图，按去掉参数后的路径去重
      const seen = new Set();
      images = images.filter((p) => {
        const key = p.url.split("?")[0];
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      const body = cleanMarkdown(desc || "");
      markdown = cleanMarkdown([body, imagesToMarkdown(images)].filter(Boolean).join("\n\n"));
    } else if (content) {
      markdown = cleanMarkdown(blockMd(content));
      if (!markdown) markdown = cleanMarkdown(inlineMd(content));
      if (!markdown) {
        images = $$("img", content)
          .map((img) => ({ url: imageSrc(img), w: img.naturalWidth }))
          .filter((p) => p.url && !isJunkImage(p.url, p.w));
        markdown = imagesToMarkdown(images);
      }
    }

    const videos = [];
    if (content) {
      $$("iframe", content).forEach((f) => {
        const src = abs(f.getAttribute("src") || f.getAttribute("data-src"));
        const mpvid = f.getAttribute("data-mpvid") || "";
        if (src && (/video|mpvideo/i.test(src) || /video_iframe/i.test(f.className))) {
          videos.push({ url: src, kind: "embed", id: mpvid, poster: "" });
        }
      });
      $$("video", content).forEach((v) => {
        const src = abs(v.currentSrc || v.getAttribute("src"));
        if (src) videos.push({ url: src, kind: "video", poster: abs(v.getAttribute("poster")) });
      });
    }

    return {
      kind: gallery ? "gallery" : "article",
      title,
      author,
      authorUrl: "",
      publishedAt: published,
      text: gallery ? desc || "" : textFromMarkdown(markdown),
      markdown,
      videos,
      extras: gallery ? { imageCount: images.length } : {}
    };
  }

  /* ------------------------------------------------------------------ */
  /* 小红书                                                              */
  /* ------------------------------------------------------------------ */

  function xhsNoteId() {
    for (const value of [sourceUrl(), location.href]) {
      try {
        const m = new URL(value).pathname.match(/\/(?:explore|discovery\/item)\/([0-9a-z]+)/i);
        if (m) return m[1];
      } catch (e) {
        /* try next */
      }
    }
    return "";
  }

  function xhsState() {
    const state = window.__INITIAL_STATE__;
    const note = state && state.note;
    const map = (note && note.noteDetailMap) || {};
    const id = xhsNoteId();
    if (!id) return null;
    const entry = map[id];
    if (!entry || !entry.note) return null;
    // 只认 URL 里这条笔记；currentNoteId 和“map 里的第一条”在 SPA 导航后可能是别的笔记
    if (entry.note.noteId && String(entry.note.noteId) !== id) return null;
    return entry.note;
  }

  function xhsVideoUrl(note) {
    const video = note && note.video;
    if (!video) return { url: "", poster: "" };
    const found = [];
    const walk = (node, depth) => {
      if (!node || depth > 6) return;
      if (Array.isArray(node)) {
        node.forEach((n) => walk(n, depth + 1));
        return;
      }
      if (typeof node !== "object") return;
      if (typeof node.masterUrl === "string" && /^https?:/.test(node.masterUrl)) {
        found.push({ url: node.masterUrl, w: node.width || 0, h: node.height || 0 });
      }
      Object.keys(node).forEach((k) => {
        if (k === "masterUrl") return;
        walk(node[k], depth + 1);
      });
    };
    walk(video.media || video, 0);
    found.sort((a, b) => (b.w || 0) - (a.w || 0));
    const best = found[0];
    const poster = abs(
      (video.image && (video.image.firstFrame || video.image.thumbnail)) ||
        (note.imageList && note.imageList[0] && note.imageList[0].urlDefault) ||
        ""
    );
    return { url: best ? best.url : "", poster };
  }

  async function collectXhs() {
    await waitFor(() => xhsState() || $("#detail-title") || $("#detail-desc"), 15000);

    const note = xhsState();
    if (note) {
      const images = (note.imageList || [])
        .map((img) => ({
          url: abs(img.urlDefault || img.urlPre || (img.infoList && img.infoList[0] && img.infoList[0].url) || ""),
          w: img.width,
          h: img.height
        }))
        .filter((img) => img.url);
      const body = String(note.desc || "").trim();
      const bodyMd = escapeLeadingHash(body);
      const title = String(note.title || "").trim();
      const video = xhsVideoUrl(note);
      const markdown = cleanMarkdown([bodyMd, imagesToMarkdown(images)].filter(Boolean).join("\n\n"));
      return {
        kind: note.type === "video" ? "video" : "gallery",
        title: title || body.slice(0, 40),
        author: (note.user && note.user.nickname) || "",
        authorUrl: note.user && note.user.userId ? `https://www.xiaohongshu.com/user/profile/${note.user.userId}` : "",
        publishedAt: note.time ? new Date(note.time).toISOString() : "",
        text: body,
        markdown,
        videos: video.url ? [{ url: video.url, kind: "video", poster: video.poster, title }] : [],
        extras: { ipLocation: note.ipLocation || "" }
      };
    }

    // 页面结构变了就退回 DOM；只在笔记详情容器里找，别扫到推荐卡片
    const title = textOf("#detail-title") || meta("og:title");
    const desc = textOf("#detail-desc") || meta("description");
    const root = $("#noteContainer, .note-container");
    const noteId = xhsNoteId();
    const images = (root ? $$(".swiper-slide img, .note-slider img, .media-container img", root) : [])
      .map((img) => ({ url: imageSrc(img), w: img.naturalWidth }))
      .filter((img) => {
        if (!img.url || !img.w || img.w < 200) return false;
        if (!/(^|\.)(xhscdn\.com|xiaohongshu\.com)$/i.test(hostOf(img.url))) return false;
        if (isJunkImage(img.url, img.w)) return false;
        const link = img.closest('a[href*="/explore/"], a[href*="/discovery/item/"]');
        if (link && noteId) {
          const linked = (String(link.getAttribute("href") || "").match(
            /\/(?:explore|discovery\/item)\/([0-9a-z]+)/i
          ) || [])[1] || "";
          if (linked && linked !== noteId) return false;
        }
        return true;
      });
    const markdown = cleanMarkdown([desc, imagesToMarkdown(images)].filter(Boolean).join("\n\n"));
    return {
      kind: $("video") ? "video" : "gallery",
      title,
      author: textOf(".author-wrapper .username") || textOf(".username"),
      authorUrl: "",
      publishedAt: textOf(".bottom-container .date"),
      text: desc,
      markdown,
      videos: []
    };
  }

  /* ------------------------------------------------------------------ */
  /* Instagram                                                           */
  /* ------------------------------------------------------------------ */

  function igBest(src) {
    const url = abs(src);
    if (!url) return "";
    // scontent 的参数是签名绑死的，改一个字节就 403，所以这里原样返回，
    // 真正的原图得从页面内嵌 JSON 里拿（见下面的 igPostJson）。
    return url;
  }

  /** 从候选里挑最好的：优先「没被裁过」的，再比面积 */
  function igCandidatesPick(cands) {
    let best = null;
    let bestScore = -1;
    for (const c of cands || []) {
      if (!c || !c.url) continue;
      // stp=c288.0.864.864a_dst-jpg_e35_s640x640_tt6 —— c…a 这一段是从原图上裁出来的方块
      const cropped = /stp=[^&]*[_-]c\d+\.\d+\.\d+\.\d+a/.test(c.url);
      const score = (cropped ? 0 : 1e12) + (c.width || 0) * (c.height || 0);
      if (score > bestScore) {
        bestScore = score;
        best = c;
      }
    }
    return best;
  }

  /**
   * Instagram 的图片直链在 DOM 里是「裁切 + 缩到 640」的版本，
   * 原图只在页面内嵌的 application/json 里（image_versions2.candidates）。
   * 按帖子 shortcode 定位到这一条，别捞到下面推荐流里的别的帖子。
   */
  function igPostCode() {
    for (const value of [sourceUrl(), location.href]) {
      try {
        const code = (new URL(value).pathname.match(/\/(?:p|reel|tv)\/([A-Za-z0-9_-]+)/) || [])[1] || "";
        if (code) return code;
      } catch (e) {
        /* try next */
      }
    }
    return "";
  }

  /** 从 __additionalDataLoaded('/p/.../', {...}) 这类脚本调用里抠出 JSON；同一个脚本里可能有多条 */
  function igJsonFromCalls(text, marker) {
    const out = [];
    let from = 0;
    while (from < text.length) {
      const index = text.indexOf(marker, from);
      if (index < 0) break;
      from = index + marker.length;
      const start = text.indexOf("{", from);
      if (start < 0) break;
      let depth = 0;
      let quote = "";
      let escape = false;
      let end = -1;
      for (let i = start; i < text.length; i += 1) {
        const ch = text[i];
        if (quote) {
          if (escape) escape = false;
          else if (ch === "\\") escape = true;
          else if (ch === quote) quote = "";
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          continue;
        }
        if (ch === "{") depth += 1;
        else if (ch === "}") {
          depth -= 1;
          if (depth === 0) {
            end = i;
            break;
          }
        }
      }
      if (end < 0) break;
      try {
        out.push(JSON.parse(text.slice(start, end + 1)));
      } catch (e) {
        /* 可能是函数定义或别的帖子的残缺 payload，继续找下一条 */
      }
      from = end + 1;
    }
    return out;
  }

  /**
   * Instagram 的完整资源在页面内嵌 JSON 或 __additionalData 里：
   * REST 形状用 image_versions2 / carousel_media / video_versions，
   * GraphQL 形状用 shortcode_media / edge_sidecar_to_children / display_resources。
   * 两种都按帖子 shortcode 取，不再依赖当前显示的是第几张。
   */
  // 3 秒等待期间会反复扫 script；按 DOM 节点缓存解析结果，避免每 250ms 重解析几 MB JSON
  const igScriptCache = new WeakMap();
  function igScriptJson(script) {
    const text = script.textContent || "";
    if (
      !/image_versions2|shortcode_media|edge_sidecar_to_children|xdt_api__v1__media__shortcode__web_info/.test(
        text
      )
    ) {
      return null;
    }
    const cached = igScriptCache.get(script);
    if (cached && cached.text === text) return cached;
    const entry = { text, parsed: parseJson(text), calls: [] };
    for (const marker of ["__additionalDataLoaded", "__additionalData"]) {
      entry.calls.push(...igJsonFromCalls(text, marker));
    }
    igScriptCache.set(script, entry);
    return entry;
  }

  function igJsonSources() {
    const sources = [];
    const add = (value) => {
      if (value && typeof value === "object") sources.push(value);
    };
    add(window.__additionalData);
    add(jsonFromAssignment("__additionalData"));
    add(window._sharedData);
    add(jsonFromAssignment("_sharedData"));
    add(window.__initialData);
    add(window.__INITIAL_STATE__);
    for (const script of $$("script")) {
      const entry = igScriptJson(script);
      if (!entry) continue;
      if (entry.parsed) sources.push(entry.parsed);
      for (const call of entry.calls) sources.push(call);
    }
    return sources;
  }

  function igShortcodeOf(node) {
    return String((node && (node.shortcode || node.code || node.shortCode)) || "");
  }

  function igIsMediaNode(node) {
    if (!node || typeof node !== "object" || Array.isArray(node)) return false;
    return Boolean(
      (node.image_versions2 && Array.isArray(node.image_versions2.candidates)) ||
        (Array.isArray(node.carousel_media) && node.carousel_media.length) ||
        (node.edge_sidecar_to_children && Array.isArray(node.edge_sidecar_to_children.edges)) ||
        (Array.isArray(node.display_resources) && (node.display_url || node.is_video)) ||
        node.display_url ||
        (Array.isArray(node.video_versions) && node.video_versions.length) ||
        node.video_url
    );
  }

  function igSlideStats(node) {
    const edges =
      node.edge_sidecar_to_children && Array.isArray(node.edge_sidecar_to_children.edges)
        ? node.edge_sidecar_to_children.edges
        : null;
    const carousel = Array.isArray(node.carousel_media) ? node.carousel_media : null;
    const expected = Number(node.carousel_media_count || node.media_count || 0) || 0;
    const actual = carousel
      ? carousel.length
      : edges
        ? edges.length
        : node.image_versions2 || node.display_url || node.video_versions || node.video_url
          ? 1
          : 0;
    const carouselShape =
      Number(node.media_type) === 8 ||
      carousel !== null ||
      node.edge_sidecar_to_children != null ||
      expected > 1;
    const complete = actual > 0 && (!carouselShape || actual >= Math.max(2, expected));
    return { actual, expected, carouselShape, complete };
  }

  function igFindMediaNode(code) {
    let best = null;
    let bestScore = -1;
    const seen = new WeakSet();
    let visited = 0;
    const consider = (node) => {
      if (!node || typeof node !== "object") return;
      const stats = igSlideStats(node);
      // 同一个 shortcode 可能同时出现在信息流首图、时间线计数节点和详情页完整节点里：
      // 先按「是不是轮播」再按「是否完整、slide 数」挑最全的一份，不能拿到第一个就用。
      const score =
        (stats.carouselShape ? 1e9 : 0) +
        (stats.complete ? 1e6 : 0) +
        stats.actual * 1000 +
        (stats.expected ? 1 : 0);
      if (score > bestScore) {
        best = node;
        bestScore = score;
      }
    };
    const visit = (node, depth) => {
      if (!node || typeof node !== "object" || depth > 80) return;
      if (seen.has(node)) return;
      seen.add(node);
      visited += 1;
      if (visited > 50000) return;
      try {
        if (Array.isArray(node)) {
          node.forEach((value) => visit(value, depth + 1));
          return;
        }
        if (igShortcodeOf(node) === code && igIsMediaNode(node)) {
          consider(node);
          return;
        }
        if (node.shortcode_media && igShortcodeOf(node.shortcode_media) === code) {
          consider(node.shortcode_media);
          return;
        }
        if (node.xdt_shortcode_media && igShortcodeOf(node.xdt_shortcode_media) === code) {
          consider(node.xdt_shortcode_media);
          return;
        }
        if (Array.isArray(node.items)) {
          const item = node.items.find((value) => igShortcodeOf(value) === code && igIsMediaNode(value));
          if (item) {
            consider(item);
            return;
          }
        }
        Object.keys(node).forEach((key) => visit(node[key], depth + 1));
      } catch (e) {
        /* 页面对象里的 getter 可能抛错，跳过这一支 */
      }
    };
    for (const source of igJsonSources()) {
      // 每个来源单独给 5 万个节点的预算：某个巨大的 app-state 全局对象
      // 不能把后面脚本里的完整 JSON 挤掉。
      visited = 0;
      visit(source, 0);
    }
    return best;
  }

  function igRestImage(node) {
    const pick = igCandidatesPick(node && node.image_versions2 && node.image_versions2.candidates);
    if (!pick || !pick.url) return null;
    return { url: abs(pick.url), width: Number(pick.width) || 0, height: Number(pick.height) || 0 };
  }

  function igGraphqlImage(node) {
    const resources = Array.isArray(node && node.display_resources) ? [...node.display_resources] : [];
    const widthOf = (value) => Number((value && (value.config_width ?? value.width)) || 0);
    const heightOf = (value) => Number((value && (value.config_height ?? value.height)) || 0);
    resources.sort(
      (a, b) => widthOf(b) * heightOf(b) - widthOf(a) * heightOf(a)
    );
    const best = resources[0];
    // display_url 通常就是最大尺寸；display_resources 只作为兜底
    const url = abs((node && node.display_url) || (best && best.src) || "");
    if (!url) return null;
    return { url, width: widthOf(best), height: heightOf(best) };
  }

  function igSlideMedia(node) {
    const images = [];
    const videos = [];
    let slides = [node];
    const edges = node.edge_sidecar_to_children && node.edge_sidecar_to_children.edges;
    if (Array.isArray(edges) && edges.length) {
      slides = edges.map((edge) => edge && edge.node).filter(Boolean);
    } else if (Array.isArray(node.carousel_media) && node.carousel_media.length) {
      slides = node.carousel_media;
    }

    for (const child of slides) {
      const image = igRestImage(child) || igGraphqlImage(child);
      const videoVersions = Array.isArray(child && child.video_versions)
        ? [...child.video_versions].filter((item) => item && item.url)
        : [];
      videoVersions.sort(
        (a, b) =>
          (Number(b.width) || 0) * (Number(b.height) || 0) -
          (Number(a.width) || 0) * (Number(a.height) || 0)
      );
      const videoUrl = abs((videoVersions[0] && videoVersions[0].url) || (child && child.video_url) || "");
      if (videoUrl) {
        videos.push({ url: videoUrl, kind: "video", poster: image ? image.url : "", note: "" });
      } else if (image) {
        images.push({ url: image.url, width: image.width, height: image.height, alt: "" });
      }
    }
    return { images, videos };
  }

  function igFromPostJson() {
    const code = igPostCode();
    if (!code) return null;
    const media = igFindMediaNode(code);
    if (!media) return null;

    // 帖子标称是多图、但 JSON 只给了一部分 slides 时，说明拿到的是残缺数据；
    // 宁可继续等完整 JSON / 走 DOM 兜底，也不要只下其中几张。
    const stats = igSlideStats(media);
    if (stats.carouselShape && !stats.complete) return null;
    if (stats.expected > 1 && stats.actual < stats.expected) return null;

    const { images: rawImages, videos } = igSlideMedia(media);
    const images = [];
    const seen = new Set();
    for (const image of rawImages) {
      const key = image.url.split("?")[0];
      if (!image.url || seen.has(key)) continue;
      seen.add(key);
      images.push({ url: image.url, alt: "" });
    }
    // 有的 slide 既没解析出图也没解析出视频，说明这份 JSON 不完整
    if (stats.carouselShape && images.length + videos.length < stats.actual) return null;

    const caption = String(
      (media.caption && media.caption.text) ||
        (media.edge_media_to_caption &&
          media.edge_media_to_caption.edges &&
          media.edge_media_to_caption.edges[0] &&
          media.edge_media_to_caption.edges[0].node &&
          media.edge_media_to_caption.edges[0].node.text) ||
        media.title ||
        ""
    ).trim();
    const user = (media.owner && media.owner.username) || (media.user && media.user.username) || "";
    const taken = Number(media.taken_at || media.taken_at_timestamp || 0);
    const takenAt = taken ? new Date(taken * 1000).toISOString() : "";
    const markdown = cleanMarkdown(
      [escapeLeadingHash(caption), imagesToMarkdown(images)].filter(Boolean).join("\n\n")
    );

    if (!images.length && !videos.length) return null;

    return {
      kind: videos.length ? "video" : images.length > 1 ? "gallery" : "post",
      title: caption ? caption.split("\n")[0].slice(0, 80) : user,
      author: user,
      authorUrl: user ? `https://www.instagram.com/${user}/` : "",
      publishedAt: takenAt,
      text: caption,
      markdown,
      videos,
      loggedOut: false
    };
  }

  function igFromMeta() {
    const ogTitle = meta("og:title");
    const desc = meta("description") || meta("og:description");
    const image = abs(meta("og:image"));
    let author = "";
    let title = "";
    const m = ogTitle.match(/^Instagram\s*(?:用户)?\s*([^:：]+?)\s*[:：]\s*["“]([\s\S]*?)["”]\s*$/);
    if (m) {
      author = m[1].trim();
      title = m[2].trim().split("\n")[0].slice(0, 80);
    } else {
      const m2 = ogTitle.match(/^(.*?)\s*[(@（]/);
      author = (m2 ? m2[1] : ogTitle).trim();
      title = author;
    }
    const text = desc.replace(/^.*?["“]/, "").replace(/["”].*$/, "").trim();
    const imageHost = hostOf(image);
    // 登录墙/SPA 残留的 og:image 可能是头像或 IG logo，不是这条帖子的媒体
    const usableImage =
      image && /(^|\.)(cdninstagram\.com|fbcdn\.net)$/i.test(imageHost) && !isJunkImage(image, 0)
        ? image
        : "";
    const markdown = cleanMarkdown([text, usableImage ? `![](${usableImage})` : ""].filter(Boolean).join("\n\n"));
    return {
      kind: "post",
      title,
      author,
      authorUrl: author ? `https://www.instagram.com/${author.replace(/^@/, "")}/` : "",
      publishedAt: textOf("time") ? $("time").getAttribute("datetime") || "" : "",
      text,
      markdown,
      videos: [],
      loggedOut: !$("article")
    };
  }

  async function collectInstagram() {
    await waitFor(() => $("article") || meta("og:title"), 12000);

    // 先读内嵌 JSON：DOM 里的 <img> 是 640×640 的方形裁切图，而且一次只有一张
    const usableJson = (data) =>
      !!data && (data.videos.length > 0 || /!\[[^\]]*\]\(https?:/.test(data.markdown));
    let fromJson = null;
    try {
      fromJson = igFromPostJson();
    } catch (e) {
      /* 页面 JSON 形状异常时直接走 DOM 兜底 */
    }
    if (!usableJson(fromJson)) {
      // 页面常常先挂出 article、后补内嵌 JSON；等一小会儿再决定要不要走 DOM 兜底，
      // 否则慢一点的机器会先扫到评论区头像（Windows 上偶尔能复现）。
      fromJson = await waitFor(() => {
        try {
          const next = igFromPostJson();
          return usableJson(next) ? next : null;
        } catch (e) {
          return null;
        }
      }, 3000, 250);
    }
    if (usableJson(fromJson)) return fromJson;

    const postCode = igPostCode();
    if (!postCode) throw new Error("没找到这条帖子的 shortcode，可能被重定向了");
    const currentPostCode = () => {
      try {
        return (new URL(location.href).pathname.match(/\/(?:p|reel|tv)\/([A-Za-z0-9_-]+)/) || [])[1] || "";
      } catch (e) {
        return "";
      }
    };
    const arts = $$("article");
    const articleCode = (article) =>
      $$('a[href*="/p/"], a[href*="/reel/"], a[href*="/tv/"]', article)
        .map((a) => (String(a.getAttribute("href") || "").match(/\/(?:p|reel|tv)\/([A-Za-z0-9_-]+)/) || [])[1] || "")
        .find(Boolean) || "";
    // SPA 弹层里同一个帖子可能在信息流卡片和弹窗里各有一份；优先弹窗/可见的那份
    const matching = arts.filter((a) => articleCode(a) === postCode);
    const article =
      matching.find((a) => a.closest('[role="dialog"]')) ||
      matching.find((a) => {
        const rect = a.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }) ||
      matching[matching.length - 1] ||
      (arts.length === 1 ? arts[0] : null);
    // 2026 的 Instagram 桌面帖子页没有 <article>，直接在 main 里用可横向滚动的轮播容器；
    // 只对 /p/ 帖子页生效，避免在 Reels/首页把别人的视频当成这条帖子。
    let root = article;
    if (!root && currentPostCode() === postCode && /\/p\//.test(location.pathname)) {
      const dialog = $$('[role="dialog"]').find((node) =>
        $$("img, video", node).some(
          (media) => Math.max(media.getBoundingClientRect().width || 0, media.naturalWidth || 0) >= 300
        )
      );
      root = dialog || $("main") || null;
    }
    if (!root) throw new Error("没找到这条帖子，可能页面还没加载好");
    const rootIsArticle = Boolean(article) && root === article;
    const IG_AVATAR_ALT =
      /(头像|頭像|profile picture|profile photo|photo de profil|foto de perfil|foto do perfil|profilbild|profilfoto|foto del profilo|profil fotoğrafı|プロフィール写真|프로필 사진|фото профиля|صورة الملف الشخصي)/i;
    const mediaHost = (url) => /(^|\.)(cdninstagram\.com|fbcdn\.net)$/i.test(hostOf(url));
    const sameRoot = () => {
      if (!document.contains(root)) return false;
      // 弹层/信息流里 article 可能没有指向自己帖子的链接，这时只靠当前 URL 核对
      if (rootIsArticle) {
        const code = articleCode(root);
        if (code && code !== postCode) return false;
      }
      const current = currentPostCode();
      return !current || current === postCode;
    };
    const images = [];
    const seen = new Set();
    const videos = [];
    const seenVideos = new Set();
    const notes = [];
    const grab = (scope = root) => {
      if (!sameRoot()) throw new Error("页面已经跳转，请重新采集");
      $$("img", scope).forEach((img) => {
        const alt = img.getAttribute("alt") || "";
        // currentSrc 在切 slide 的一瞬间可能还是上一张；src 也要一起看
        const urls = [...new Set(
          [img.currentSrc, img.getAttribute("src"), img.getAttribute("data-src")]
            .map((value) => igBest(value))
            .filter(Boolean)
        )];
        for (const url of urls) {
          if (url.startsWith("data:")) continue;
          if (!mediaHost(url) || isJunkImage(url, img.naturalWidth) || IG_AVATAR_ALT.test(alt)) continue;

          // 评论区/作者头像只有 32px，正文媒体在详情页至少几百 px；
          // 后台标签页里 rect 可能为 0，退回 naturalWidth。
          const rect = img.getBoundingClientRect();
          const shown = Math.max(rect.width || 0, rect.height || 0);
          const natural = Math.max(img.naturalWidth || 0, img.naturalHeight || 0);
          const size = shown || natural;
          if (size > 0 && size < 200) continue;

          // 推荐流里的图通常包在指向别的帖子的 /p/ 链接里，只收集当前帖子的图
          const link = img.closest('a[href*="/p/"], a[href*="/reel/"], a[href*="/tv/"]');
          if (link && postCode) {
            const linked = (String(link.getAttribute("href") || "").match(
              /\/(?:p|reel|tv)\/([A-Za-z0-9_-]+)/
            ) || [])[1] || "";
            if (linked && linked !== postCode) continue;
          }

          const key = url.split("?")[0];
          if (seen.has(key)) continue;
          seen.add(key);
          images.push({ url, w: img.naturalWidth, h: img.naturalHeight, alt });
        }
      });
      $$("video", scope).forEach((video) => {
        const url = abs(video.currentSrc || video.getAttribute("src"));
        const poster = abs(video.getAttribute("poster"));
        if (url && !mediaHost(url)) return;
        const key = url || poster;
        if (!key || seenVideos.has(key)) return;
        seenVideos.add(key);
        if (url) {
          videos.push({ url, kind: "video", poster });
        } else if (poster) {
          videos.push({ url: "", kind: "video", poster, note: "视频地址需要登录后重新采集" });
          const note = "轮播里有视频没能拿到直链";
          if (!notes.includes(note)) notes.push(note);
        }
      });
    };

    const NEXT_LABEL =
      /(\bnext\b|\bberikutnya\b|\bseterusnya\b|\bneste\b|\bnæste\b|下一|下张|다음|次へ|suivant|siguiente|seguinte|weiter|volgende|sonraki|avanti|далее|далі|nästa|seuraava|próximo|következő|następn|nasledn|следующ|التالي|بعدی|ถัดไป|tiếp|अगला|επόμεν|הבא|următor|další|அடுத்து|తదుపరి|susunod|পরবর্তী)/i;
    const PREV_LABEL =
      /(\bprev(?:ious)?\b|\bback\b|\bsebelumnya\b|\bforrige\b|\bedellinen\b|上一|前一张|上一步|이전|前へ|précédent|anterior|zurück|vorige|önceki|indietro|назад|föregående|voltar|előző|poprzedni|prejšnj|предыдущ|السابق|قبلی|ก่อนหน้า|trước|पिछला|προηγούμεν|הקודם|předchozí|முந்தைய|మునుపటి|nakaraan|পূর্ববর্তী)/i;
    const labelOf = (node) =>
      String(node.getAttribute("aria-label") || node.getAttribute("title") || "")
        .replace(/[‎‏‪-‮]/g, "")
        .trim();
    const carouselButton = (direction) => {
      const re = direction === "prev" ? PREV_LABEL : NEXT_LABEL;
      const candidates = [];
      $$('button, [role="button"], [aria-label]', root).forEach((node) => {
        const label = labelOf(node);
        if (!label || !re.test(label)) return;
        if (
          node.disabled ||
          node.getAttribute("aria-disabled") === "true" ||
          node.closest('[aria-disabled="true"]')
        ) {
          return;
        }
        const rect = node.getBoundingClientRect();
        candidates.push({ node, visible: rect.width > 0 && rect.height > 0 });
      });
      return (candidates.find((item) => item.visible) || candidates[0] || {}).node || null;
    };

    // 整个 DOM 兜底最多 50 秒；外层 Instagram 超时 75 秒，避免超时后还在后台继续点轮播
    const deadline = Date.now() + 50000;
    const pause = async (ms = 450) => {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error("读取轮播超时，刷新页面再试");
      await sleep(Math.min(ms, left));
    };

    // 新版桌面帖子页没有上一张/下一张按钮，轮播是一个横向滚动的容器。
    // 只从「正文第一张大图」向上找滚动容器，避免把下方推荐流的横向列表当成轮播。
    const largeMedia = () =>
      $$("img, video", root).filter((node) => {
        const link = node.closest('a[href*="/p/"], a[href*="/reel/"], a[href*="/tv/"]');
        if (link) {
          const linked = (String(link.getAttribute("href") || "").match(
            /\/(?:p|reel|tv)\/([A-Za-z0-9_-]+)/
          ) || [])[1] || "";
          if (linked && linked !== postCode) return false;
        }
        if (IG_AVATAR_ALT.test(node.getAttribute("alt") || "")) return false;
        const src =
          node.currentSrc || node.getAttribute("src") || node.getAttribute("poster") || "";
        if (!mediaHost(src)) return false;
        const rect = node.getBoundingClientRect();
        return (
          Math.max(
            rect.width || 0,
            rect.height || 0,
            node.naturalWidth || 0,
            node.naturalHeight || 0
          ) >= 300
        );
      });
    const findScroller = () => {
      const first = largeMedia()[0];
      if (!first) return null;
      let cur = first.parentElement;
      for (let depth = 0; cur && cur !== root && depth < 12; depth += 1, cur = cur.parentElement) {
        try {
          if (cur.scrollWidth <= cur.clientWidth + 40) continue;
          const rect = cur.getBoundingClientRect();
          if (rect.width < 200 || rect.height < 200) continue;
          return cur;
        } catch (e) {
          /* ignore */
        }
      }
      return null;
    };
    // main 兜底时不能直接扫整页：正文下方还有推荐流，里面有些图没有包在链接里。
    // 只扫当前正文大图所在的 slide 容器（有滚动容器时用滚动容器）。
    const mediaScope = () => {
      const first = largeMedia()[0];
      if (!first) return root;
      return first.closest("li") || first.parentElement || root;
    };
    const grabTarget = () => (rootIsArticle ? root : mediaScope());

    let sweptScroller = false;
    const scroller = findScroller();
    if (scroller) {
      const width = Math.max(
        1,
        Math.round(scroller.clientWidth || scroller.getBoundingClientRect().width || 0)
      );
      const originalLeft = scroller.scrollLeft;
      const setLeft = (left) => {
        scroller.scrollLeft = left;
        try {
          scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
        } catch (e) {
          /* ignore */
        }
      };
      try {
        setLeft(0);
        await pause(700);
        grab(scroller);
        for (let step = 0; step < 25; step += 1) {
          const max = scroller.scrollWidth - width;
          if (scroller.scrollLeft >= max - 2) break;
          setLeft(Math.min(max, scroller.scrollLeft + width));
          await pause(700);
          grab(scroller);
        }
        const max = scroller.scrollWidth - width;
        if (scroller.scrollLeft < max - 2) throw new Error("轮播没有读完，刷新页面再试");
        const expectedFromScroll = Math.max(1, Math.round(scroller.scrollWidth / width));
        if (expectedFromScroll > 1 && images.length + videos.length < expectedFromScroll) {
          throw new Error("没读到这条帖子的完整图片列表，刷新页面再试");
        }
        sweptScroller = images.length + videos.length > 0;
      } finally {
        try {
          setLeft(originalLeft);
        } catch (e) {
          /* ignore */
        }
      }
    }

    if (!sweptScroller) {
      if (!rootIsArticle) {
        // 无 article 的页面只走滚动容器；没有滚动容器时不要点 main 里的“返回”等页面按钮
        grab(grabTarget());
      } else {
        // 老版布局：先回到第一张，只看「上一张」按钮是否还可用，不猜图片是否变化
        let atFirst = !carouselButton("prev");
        for (let i = 0; i < 30 && !atFirst; i += 1) {
          const prev = carouselButton("prev");
          if (!prev) {
            atFirst = true;
            break;
          }
          prev.click();
          await pause();
          if (!sameRoot()) throw new Error("页面已经跳转，请重新采集");
          if (!carouselButton("prev")) atFirst = true;
        }
        if (!atFirst) throw new Error("没读到轮播的第一张，刷新页面再试");

        // 从第一张开始按顺序收；到达「下一张」消失/禁用为止
        grab(grabTarget());
        let atEnd = !carouselButton("next");
        for (let i = 0; i < 30 && !atEnd; i += 1) {
          const next = carouselButton("next");
          if (!next) {
            atEnd = true;
            break;
          }
          next.click();
          await pause();
          if (!sameRoot()) throw new Error("页面已经跳转，请重新采集");
          grab(grabTarget());
          if (!carouselButton("next")) atEnd = true;
        }
        if (!atEnd) throw new Error("轮播没有读完，刷新页面再试");
      }
    }

    // 旧版按钮布局如果本地化标签没认出来，至少要能从 slide 指示器看出这是轮播，
    // 不能把当前一张当成整条帖子成功返回。
    const carouselEvidence = () => {
      const slideLabels = new Set();
      $$("[aria-label]", root).forEach((node) => {
        const label = labelOf(node);
        if (label && /(slide|幻灯片|スライド|슬라이드|diapositive)/i.test(label)) slideLabels.add(label);
      });
      if (slideLabels.size > 1) return true;
      return $$('[role="progressbar"]', root).some((node) => {
        const max = Number(node.getAttribute("aria-valuemax")) || 0;
        return max > 1 && max <= 30 && /(slide|幻灯片|スライド|슬라이드)/i.test(labelOf(node));
      });
    };

    const imgIndex = Number(
      (() => {
        try {
          return new URL(sourceUrl()).searchParams.get("img_index") || 0;
        } catch (e) {
          return 0;
        }
      })()
    );
    if (images.length + videos.length <= 1 && (imgIndex > 1 || carouselEvidence())) {
      throw new Error("没读到这条帖子的完整图片列表，刷新页面再试");
    }
    if (images.length > 0 && imgIndex > images.length + videos.length) {
      throw new Error("没读到这条帖子的完整图片列表，刷新页面再试");
    }

    const ogTitle = meta("og:title");
    const titleCaption = (ogTitle.match(/[:：]\s*["“]([\s\S]*?)["”]\s*$/) || [])[1] || "";
    const caption = textOf("h1", root) || titleCaption || meta("og:description") || "";
    let authorLink = $('header a[href^="/"]', root);
    if (!authorLink && !rootIsArticle) {
      authorLink = $$('a[href^="/"]', root).find((a) =>
        /^\/[A-Za-z0-9._]+\/?$/.test(String(a.getAttribute("href") || ""))
      );
    }
    const metaAuthor = (ogTitle.match(/Instagram\s*(?:用户)?\s*([^:：]+?)\s*[:：]/) || [])[1] || "";
    const linkedAuthor = authorLink
      ? String(authorLink.getAttribute("href") || "").replace(/\//g, "")
      : "";
    const author = (metaAuthor.trim() || linkedAuthor).replace(/^@/, "");
    const timeEl = $("time", root);
    const imagesMd = images.map((img) => `![](${img.url})`).join("\n\n");
    const markdown = cleanMarkdown([escapeLeadingHash(caption), imagesMd].filter(Boolean).join("\n\n"));

    return {
      kind: videos.length ? "video" : images.length > 1 ? "gallery" : "post",
      title: caption ? caption.split("\n")[0].slice(0, 80) : author,
      author,
      authorUrl: author ? `https://www.instagram.com/${author}/` : "",
      publishedAt: timeEl ? timeEl.getAttribute("datetime") || "" : "",
      text: caption,
      markdown,
      videos,
      notes,
      loggedOut: false
    };
  }

  /* ------------------------------------------------------------------ */
  /* X                                                                   */
  /* ------------------------------------------------------------------ */

  function twimgBest(src) {
    let url = abs(src);
    if (!url) return "";
    if (hostOf(url).endsWith("twimg.com")) {
      url = url.replace(/([?&])name=[^&]+/, "$1name=orig");
      if (!/[?&]name=/.test(url)) url += (url.includes("?") ? "&" : "?") + "name=orig";
      url = url.replace(/[?&]name=orig&?$/, (m) => m.replace(/&$/, ""));
    }
    return url;
  }

  function xFromMeta() {
    const ogTitle = meta("og:title");
    const text = meta("og:description") || "";
    const image = abs(meta("og:image"));
    // og:image 在纯文字推文上就是作者头像，登录页则是 X 的默认卡片图
    const imageHost = hostOf(image);
    const usableImage =
      image &&
      /(^|\.)(pbs\.twimg\.com|video\.twimg\.com)$/i.test(imageHost) &&
      !isJunkImage(image, 0)
        ? image
        : "";
    const author = (ogTitle.match(/X\s*上的\s*(.*?)\s*[(@（]/) || ogTitle.match(/^(.*?)\s*[(@（]/) || [])[1] || "";
    const markdown = cleanMarkdown([text, usableImage ? `![](${usableImage})` : ""].filter(Boolean).join("\n\n"));
    return {
      kind: "post",
      url: sourceUrl(),
      title: text.split("\n")[0].slice(0, 80),
      author: author.trim(),
      authorUrl: author ? `https://x.com/${author.trim()}` : "",
      publishedAt: "",
      text,
      markdown,
      videos: [],
      loggedOut: !$('article[data-testid="tweet"]')
    };
  }

  async function collectX() {
    await waitFor(() => $('article[data-testid="tweet"]') || meta("og:description"), 15000);
    const art = $('article[data-testid="tweet"]');
    if (!art) return xFromMeta();

    const text = textOf('[data-testid="tweetText"]', art) || meta("og:description");
    const nameBlock = $('[data-testid="User-Name"]', art);
    let author = "";
    if (nameBlock) {
      const link = $$('a[href^="/"]', nameBlock).find((a) => !a.href.includes("/status/"));
      if (link) author = link.getAttribute("href").replace(/\//g, "");
    }
    const timeEl = $("time", art);

    const images = [];
    const seen = new Set();
    // 引用推文会复用 tweetPhoto；只认属于当前推文这一层的图片
    const ownerOf = (node) => node.closest('article[data-testid="tweet"], [data-testid="tweet"]');
    $$('[data-testid="tweetPhoto"] img', art).forEach((img) => {
      const owner = ownerOf(img);
      if (owner && owner !== art) return;
      const url = twimgBest(img.currentSrc || img.getAttribute("src"));
      if (!url || seen.has(url)) return;
      seen.add(url);
      images.push({ url, w: img.naturalWidth, h: img.naturalHeight });
    });

    const videos = [];
    const videoEl = $$("video", art).find((v) => {
      const owner = ownerOf(v);
      return !owner || owner === art;
    }) || null;
    const videoUrl = videoEl ? abs(videoEl.currentSrc || videoEl.getAttribute("src")) : "";
    if (videoUrl) {
      videos.push({
        url: videoUrl,
        kind: "video",
        poster: abs(videoEl.getAttribute("poster")) || (images[0] ? images[0].url : "")
      });
    } else if (videoEl) {
      // blob: 地址不能直接下载；不要拿页面全局的资源计时去猜别的视频
      videos.push({
        url: "",
        kind: "video",
        poster: abs(videoEl.getAttribute("poster")) || (images[0] ? images[0].url : ""),
        note: "视频地址需要登录后重新采集"
      });
    }

    const markdown = cleanMarkdown(
      [escapeLeadingHash(text), images.map((img) => `![](${img.url})`).join("\n\n")].filter(Boolean).join("\n\n")
    );

    return {
      kind: videos.length ? "video" : images.length > 1 ? "gallery" : "post",
      url: sourceUrl(),
      title: text.split("\n")[0].slice(0, 120),
      author,
      authorUrl: author ? `https://x.com/${author}` : "",
      publishedAt: timeEl ? timeEl.getAttribute("datetime") || "" : "",
      text,
      markdown,
      videos,
      loggedOut: false
    };
  }

  /* ------------------------------------------------------------------ */
  /* Facebook                                                            */
  /* ------------------------------------------------------------------ */

  const FB_NOISE = /^(赞|评论|分享|所有心情|最相关|写评论|Like|Comment|Share|All reactions|Most relevant)$/i;
  const FB_TEXT_NOISE =
    /^(赞|评论|分享|所有心情|最相关|写评论|查看更多|查看成效分析|速推.*|还没有任何评论哦|Like|Comment|Share|All reactions|Most relevant|See more)$/i;
  const FB_POST_LINK =
    'a[href*="/posts/"], a[href*="story_fbid"], a[href*="/videos/"], a[href*="/reel/"], a[href*="/watch"], a[href*="/photo"]';

  /** 从帖子链接里认出视频 id：/reel/、/videos/、watch/?v=、video.php?v= */
  function fbVideoId(value) {
    const raw = String(value || "");
    const hit =
      raw.match(/\/reel\/(\d{5,})/i) ||
      raw.match(/\/videos\/(?:[^/?#]+\/)?(\d{5,})/i) ||
      raw.match(/[?&]v=(\d{5,})/i) ||
      raw.match(/\/video\.php\?[^#]*\bv=(\d{5,})/i) ||
      raw.match(/\/share\/[rv]\/(\d{5,})/i);
    return hit ? hit[1] : "";
  }

  function fbVideoQuality(entry) {
    const quality = String((entry && entry.metadata && entry.metadata.quality) || "").toUpperCase();
    if (quality === "HD") return 3;
    if (quality === "SD") return 2;
    return 1;
  }

  /** 视频页把每个清晰度的 mp4 直链放在内嵌 JSON 的 progressive_urls 里，按视频 id 建表 */
  function fbVideoUrlMap() {
    const map = new Map();
    const add = (id, list) => {
      const key = String(id || "");
      if (!key || !Array.isArray(list) || !list.length) return;
      const bucket = map.get(key) || [];
      list.forEach((entry) => {
        const url = decodeText((entry && (entry.progressive_url || entry.url)) || "");
        if (!/^https:\/\//i.test(url) || !/\.mp4(\?|$)/i.test(url)) return;
        if (bucket.some((row) => row.url === url)) return;
        bucket.push({ url, quality: fbVideoQuality(entry) });
      });
      if (!bucket.length) return;
      bucket.sort((a, b) => b.quality - a.quality);
      map.set(key, bucket);
    };

    const visit = (node, depth, seen) => {
      if (!node || typeof node !== "object" || depth > 24) return;
      if (seen.has(node)) return;
      seen.add(node);
      if (Array.isArray(node)) {
        node.forEach((child) => visit(child, depth + 1, seen));
        return;
      }
      if (Array.isArray(node.progressive_urls)) {
        const manifestId = (node.dash_manifest_urls || [])
          .map((row) => fbVideoId(row && row.manifest_url))
          .find(Boolean);
        add(node.id || node.video_id || manifestId, node.progressive_urls);
      }
      Object.values(node).forEach((child) => {
        if (child && typeof child === "object") visit(child, depth + 1, seen);
      });
    };

    const seen = new WeakSet();
    $$('script[type="application/json"]').forEach((script) => {
      const text = script.textContent || "";
      if (!text.includes("progressive_urls")) return;
      const json = parseJson(text);
      if (json) visit(json, 0, seen);
    });
    return map;
  }

  function fbUrlsForIds(map, ids) {
    const urls = [];
    ids.forEach((id) => {
      const bucket = map.get(String(id || "")) || [];
      bucket.forEach((row) => {
        if (!urls.includes(row.url)) urls.push(row.url);
      });
    });
    return urls;
  }

  function fbArticleVideoIds(post) {
    const ids = [];
    const push = (value) => {
      const id = fbVideoId(value);
      if (id && !ids.includes(id)) ids.push(id);
    };
    // 评论也被渲染成嵌套的 role=article；只认当前帖子这一层，别把评论里的视频算进来
    const inPost = (node) => node.closest('div[role="article"]') === post;
    $$("[data-video-id]", post).forEach((node) => {
      if (inPost(node)) push(node.getAttribute("data-video-id"));
    });
    $$("a[href]", post).forEach((a) => {
      if (inPost(a)) push(a.getAttribute("href"));
    });
    push(location.href);
    return ids;
  }

  function fbCleanText(text) {
    return String(text || "")
      .replace(/(?:…|\.\.\.)\s*(?:展开|See more)\s*$/i, "")
      .replace(/^\s*(?:展开|See more)\s*$/i, "")
      .trim();
  }

  function fbTextBlocks(scope) {
    const seen = new Set();
    const out = [];
    $$('[dir="auto"]', scope).forEach((el) => {
      const text = fbCleanText(el.innerText || "");
      if (!text || text.length < 2) return;
      if (FB_NOISE.test(text) || FB_TEXT_NOISE.test(text)) return;
      // 点赞数、评论数这类纯数字（12.9 万 / 1,642）不是正文
      if (/^[\d\s.,]+$/.test(text) || /^[\d.,]+\s*[万亿KkMm]$/.test(text)) return;
      if (seen.has(text)) return;
      seen.add(text);
      out.push(text);
    });
    // 同一个容器里，整段和它的分行常常各存一份；只留包含关系里最长的那份
    return out.filter(
      (text) => !out.some((other) => other.length > text.length && other.includes(text))
    );
  }

  function fbAuthorOf(scope) {
    const blocked = /^(视频|影音|Video|Videos|评论|Comments?|还没有任何评论哦|Reels?)$/i;
    const heading = $$("h1, h2, h3", scope)
      .map((el) => textOf(el))
      .find((text) => text && text.length <= 80 && !blocked.test(text) && !FB_NOISE.test(text));
    return heading || "";
  }

  function fbPublishedOf(scope, ids) {
    for (const id of ids) {
      const link = $$(`a[href*="${id}"]`, scope).find((a) =>
        /(\d{1,2}月\d{1,2}日|\d{4}年|^\d{1,2}:\d{2}$|^[A-Z][a-z]{2,} \d{1,2})/.test(textOf(a))
      );
      if (link) return textOf(link).split("\n")[0];
    }
    return "";
  }

  function fbFromMeta() {
    const title = meta("og:title");
    const text = meta("og:description") || "";
    const rawImage = abs(meta("og:image"));
    // 登录墙/纯文字帖的 og:image 常是主页头像或 Facebook 默认卡片，不能当帖子媒体
    const image = rawImage && /fbcdn/i.test(hostOf(rawImage)) && !isJunkImage(rawImage, 0) ? rawImage : "";
    const markdown = cleanMarkdown([text, image ? `![](${image})` : ""].filter(Boolean).join("\n\n"));
    return {
      kind: "post",
      title: text.split("\n")[0].slice(0, 80) || title,
      author: title,
      authorUrl: "",
      publishedAt: "",
      text,
      markdown,
      videos: [],
      loggedOut: !$('div[role="article"]')
    };
  }

  /** 页面是首页兜底（FB 没渲染出单条帖子）时，按请求的链接挑出正确的那条 */
  function fbArticleMatches(article, requested) {
    let target = null;
    try {
      target = new URL(String(requested || ""));
    } catch (e) {
      return false;
    }
    const targetPath = target.pathname.replace(/\/+$/, "");
    const pathMatch = /\/(?:posts|videos|reel)\//i.test(targetPath);
    const targetVideo = fbVideoId(target.href);
    const targetStory = target.searchParams.get("story_fbid") || "";
    const targetFbid = target.searchParams.get("fbid") || "";
    return $$("a[href]", article).some((a) => {
      let link = null;
      try {
        link = new URL(a.getAttribute("href"), location.origin);
      } catch (e) {
        return false;
      }
      if (link.protocol !== "https:" || !/(^|\.)facebook\.com$/i.test(link.hostname)) return false;
      if (targetVideo && fbVideoId(link.href) === targetVideo) return true;
      if (targetStory && link.searchParams.get("story_fbid") === targetStory) return true;
      if (targetFbid && link.searchParams.get("fbid") === targetFbid) return true;
      if (pathMatch && link.pathname.replace(/\/+$/, "") === targetPath) return true;
      return false;
    });
  }

  function collectFacebookArticle(arts, requested) {
    // 评论区是嵌套的 role=article，只在最外层帖子容器里选目标
    const outerArts = arts.filter((a) => !a.parentElement || !a.parentElement.closest('div[role="article"]'));
    const scope = outerArts.length ? outerArts : arts;
    const candidates = scope.filter((a) => $(FB_POST_LINK, a));
    const matched = requested ? scope.find((a) => fbArticleMatches(a, requested)) : null;
    const sole = scope.length === 1 ? scope[0] : null;
    // 有链接却对不上请求的帖子时宁可报错，也不要把唯一一条信息流当成目标
    const post =
      matched ||
      (!requested && candidates.length === 1 ? candidates[0] : null) ||
      (requested ? (sole && !$(FB_POST_LINK, sole) ? sole : null) : candidates[0] || scope[0]);
    if (!post) {
      throw new Error("打开的不是这条帖子，可能已经删除，或者当前账号看不到");
    }

    // 正文：优先 FB 自己的正文容器，其次取最长的一段 dir=auto
    let text = "";
    const msgBox = $('[data-ad-preview="message"], [data-ad-comet-preview="message"]', post);
    if (msgBox) {
      text = fbTextBlocks(msgBox).join("\n\n");
    }
    if (!text) {
      const blocks = fbTextBlocks(post);
      blocks.sort((a, b) => b.length - a.length);
      text = blocks[0] || fbCleanText(meta("og:description"));
    }

    const images = [];
    const seen = new Set();
    $$('a[href*="/photo"] img, [data-imgperflogname] img', post).forEach((img) => {
      // 评论里的图片/表情包也在 post 内部，但属于嵌套的评论 article，不能算帖子媒体
      if (img.closest('div[role="article"]') !== post) return;
      const url = abs(img.currentSrc || img.getAttribute("src"));
      if (!url || isJunkImage(url, img.naturalWidth)) return;
      if (!/fbcdn/i.test(hostOf(url))) return;
      const key = url.split("?")[0];
      if (seen.has(key)) return;
      seen.add(key);
      images.push({ url, w: img.naturalWidth, h: img.naturalHeight });
    });
    if (!images.length) {
      const rawCover = abs(meta("og:image"));
      const cover =
        rawCover && /fbcdn/i.test(hostOf(rawCover)) && !isJunkImage(rawCover, 0) ? rawCover : "";
      if (cover) images.push({ url: cover, w: 0, h: 0 });
    }

    // 视频：只按当前帖子里的视频 id 到页面 JSON 找直链；不要拿页面全局的
    // performance 资源去猜，否则纯图文帖也会下到信息流里别的 mp4
    const videoEl =
      $$("video", post).find((v) => v.closest('div[role="article"]') === post) || null;
    const ids = fbArticleVideoIds(post);
    const videoUrls = fbUrlsForIds(fbVideoUrlMap(), ids);
    const videos = [];
    if (videoUrls.length) {
      videos.push({
        url: videoUrls[0],
        fallbacks: videoUrls.slice(1),
        kind: "video",
        poster: videoEl ? abs(videoEl.getAttribute("poster")) : ""
      });
    } else if (videoEl) {
      videos.push({
        url: "",
        kind: "video",
        poster: abs(videoEl.getAttribute("poster")),
        note: "没有拿到视频直链，可能需要登录后重新采集"
      });
    }

    const author =
      textOf("h2 a, h3 a, strong a", post) ||
      textOf('a[role="link"] span', post) ||
      meta("og:title");

    const markdown = cleanMarkdown(
      [escapeLeadingHash(text), images.map((img) => `![](${img.url})`).join("\n\n")].filter(Boolean).join("\n\n")
    );

    return {
      kind: videos.length ? "video" : images.length > 1 ? "gallery" : "post",
      title: text.split("\n")[0].slice(0, 100) || meta("og:title"),
      author,
      authorUrl: "",
      publishedAt: fbPublishedOf(post, ids),
      text,
      markdown,
      videos,
      loggedOut: false
    };
  }

  /** 视频详情页（/reel/、/watch/?v=、/videos/）没有 role=article，直接从页面数据里取视频 */
  async function collectFacebookVideoPage(main, id) {
    const ids = id ? [id] : [];
    const videoUrls =
      (await waitFor(() => {
        const urls = fbUrlsForIds(fbVideoUrlMap(), ids);
        return urls.length ? urls : null;
      }, 8000, 500)) || [];

    const videosOnPage = $$("video", main);
    const videoEl =
      videosOnPage.find((v) => !v.paused && v.duration) ||
      videosOnPage.sort(
        (a, b) => (b.videoWidth || 0) * (b.videoHeight || 0) - (a.videoWidth || 0) * (a.videoHeight || 0)
      )[0] ||
      null;
    const poster = videoEl ? abs(videoEl.getAttribute("poster")) : "";

    // 视频先挂出来、正文后渲染；后台标签页里标题还可能被挂在 role=main 外面。
    // 先在正文区找，找不到再放宽到整页，取前几段里最长的一段。
    const blocks =
      (await waitFor(() => {
        const inMain = fbTextBlocks(main);
        if (inMain.some((t) => t.length >= 10)) return inMain;
        const wide = fbTextBlocks(document);
        return wide.some((t) => t.length >= 10) ? wide : null;
      }, 5000, 300)) || fbTextBlocks(main);
    const head = blocks.slice(0, 10);
    head.sort((a, b) => b.length - a.length);
    const text = head[0] || fbCleanText(meta("og:description"));
    const author = fbAuthorOf(document) || fbAuthorOf(main) || meta("og:title");
    // 视频页的播放器可能是广告/预加载的下一条；poster 不再当图片下载
    const images = [];

    const videos = [];
    if (videoUrls.length) {
      videos.push({
        url: videoUrls[0],
        fallbacks: videoUrls.slice(1),
        kind: "video",
        poster
      });
    } else if (videoEl) {
      videos.push({
        url: "",
        kind: "video",
        poster,
        note: "没有拿到视频直链，可能需要登录后重新采集"
      });
    }

    const markdown = cleanMarkdown(
      [escapeLeadingHash(text), images.map((img) => `![](${img.url})`).join("\n\n")].filter(Boolean).join("\n\n")
    );

    return {
      kind: "video",
      title: text.split("\n")[0].slice(0, 100) || meta("og:title"),
      author,
      authorUrl: "",
      publishedAt: fbPublishedOf(main, ids),
      text,
      markdown,
      videos,
      loggedOut: false
    };
  }

  function fbVideoDetailPage() {
    for (const value of [sourceUrl(), location.href]) {
      try {
        const u = new URL(value);
        const id = fbVideoId(u.href);
        if (!id) continue;
        const path = u.pathname;
        if (
          /^\/reel\//i.test(path) ||
          /^\/watch\/?$/i.test(path) ||
          /^\/videos\//i.test(path) ||
          /^\/[^/]+\/videos\//i.test(path) ||
          /^\/video\.php$/i.test(path)
        ) {
          return id;
        }
      } catch (e) {
        /* try next */
      }
    }
    return "";
  }

  async function collectFacebook(requested) {
    const detailId = fbVideoDetailPage();
    await waitFor(() => {
      if (detailId && $('[role="main"] video')) return true;
      const arts = $$('div[role="article"]');
      if (
        arts.some(
          (a) => $(FB_POST_LINK, a) || a.querySelector("video") || (a.innerText || "").trim().length > 10
        )
      ) {
        return true;
      }
      return !arts.length && ($('[role="main"] video') || meta("og:description") || fbVideoId(location.href));
    }, 15000);

    const main = $('[role="main"]') || document.body;
    if (detailId || (!$$('div[role="article"]').length && ($("video", main) || fbVideoId(location.href)))) {
      return collectFacebookVideoPage(main, detailId || fbVideoId(location.href));
    }
    const arts = $$('div[role="article"]');
    if (arts.length) return collectFacebookArticle(arts, requested);
    return fbFromMeta();
  }

  /* ------------------------------------------------------------------ */
  /* Pinterest                                                           */
  /* ------------------------------------------------------------------ */

  function pinterestPinId() {
    for (const value of [sourceUrl(), location.href]) {
      try {
        const id = (new URL(value).pathname.match(/\/pin\/(\d{5,32})/i) || [])[1] || "";
        if (id) return id;
      } catch (e) {
        /* try next */
      }
    }
    const canonical = meta("og:url") || $('link[rel="canonical"]')?.getAttribute("href") || "";
    return (String(canonical).match(/\/pin\/(\d{5,32})/i) || [])[1] || "";
  }

  function pinterestPinCandidate(value, pinId) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const id = String(value.id ?? value.pin_id ?? value.pinId ?? "");
    if (pinId && id !== pinId) return false;
    return Boolean(
      value.images ||
      value.image ||
      value.videos ||
      value.video_list ||
      value.story_pin_data ||
      value.video_url ||
      value.video
    );
  }

  function pinterestReduxState(props) {
    return props?.initialReduxState || props?.props?.initialReduxState || props || null;
  }

  function pinterestPinFromState(state, pinId) {
    const redux = pinterestReduxState(state);
    if (!redux) return null;
    const direct = pinId ? redux?.pins?.[pinId] : null;
    if (pinterestPinCandidate(direct, pinId)) return direct;
    const resources = redux?.resources?.PinResource;
    if (resources && typeof resources === "object") {
      for (const row of Object.values(resources)) {
        if (pinterestPinCandidate(row?.data, pinId)) return row.data;
      }
    }
    return deepFind(redux, (value) => pinterestPinCandidate(value, pinId));
  }

  function pinterestResourceError(pinId) {
    const props =
      jsonFromScript("__PWS_INITIAL_PROPS__") ||
      jsonFromScript(/__PWS_INITIAL_PROPS__/);
    const resources = pinterestReduxState(props)?.resources?.PinResource;
    if (!resources || typeof resources !== "object") return null;
    for (const row of Object.values(resources)) {
      if (pinterestPinCandidate(row?.data, pinId)) continue;
      const value = row?.error || row?.errors || row?.data || row;
      if (!value || typeof value !== "object") continue;
      const text = JSON.stringify(value);
      if (/404|not found|未找到|不存在|不可见|code["']?\s*:\s*50\b/i.test(text)) {
        return { notFound: true, message: text };
      }
      if (/unauthor|forbidden|permission|private|restricted|login|登录|无权限/i.test(text)) {
        return { needLogin: true, message: text };
      }
    }
    return null;
  }

  function pinterestPinData(pinId) {
    const stateSources = [
      jsonFromScript("__PWS_INITIAL_PROPS__"),
      jsonFromScript(/__PWS_INITIAL_PROPS__/),
      window.__PWS_INITIAL_PROPS__
    ].filter(Boolean);
    for (const source of stateSources) {
      const pin = pinterestPinFromState(source, pinId);
      if (pin) return pin;
    }
    const sources = [
      window.__PWS_DATA__,
      jsonFromScript("__PWS_DATA__"),
      jsonFromScript(/__PWS_DATA__|PinResource|story_pin_data/i)
    ].filter(Boolean);
    for (const source of sources) {
      const hit = deepFind(source, (value) => pinterestPinCandidate(value, pinId));
      if (hit) return hit;
    }
    const ld = $$('script[type="application/ld+json"]')
      .map((node) => parseJson(node.textContent || ""))
      .find((value) => value && pinterestPinCandidate(value, pinId));
    return ld || null;
  }

  function pinterestImageScore(url) {
    const pathname = (() => {
      try {
        return new URL(url).pathname.toLowerCase();
      } catch (e) {
        return String(url || "").toLowerCase();
      }
    })();
    if (/avatar|profile|user|75x75|30x30|_rs\//i.test(pathname)) return -1;
    if (/\/originals\//.test(pathname)) return 100000;
    const sized = /\/(?:control\d*\/)?(\d+)x\//.exec(pathname);
    return sized ? Number(sized[1]) || 0 : 1;
  }

  function pinterestBestImage(value) {
    const urls = collectUrls(
      value,
      (url) => /(^|\.)pinimg\.com$/i.test(hostOf(url)) && !/\.svg(\?|$)/i.test(url)
    );
    urls.sort((a, b) => pinterestImageScore(b) - pinterestImageScore(a));
    return urls[0] || "";
  }

  function pinterestImages(pin) {
    const out = [];
    const add = (value) => {
      const url = pinterestBestImage(value);
      if (!url) return;
      const key = url.replace(/\/(?:originals|control\d*\/\d+x|\d+x)\//i, "/");
      if (out.some((item) => item.key === key)) return;
      out.push({ url, key });
    };
    add(pin?.images);
    add(pin?.image);
    add(pin?.story_pin_data?.cover_image);
    const pages = pin?.story_pin_data?.pages;
    if (Array.isArray(pages)) {
      pages.forEach((page) => {
        add(page?.image);
        add(page?.images);
        add(page?.cover_image);
      });
    }
    return out.map((item) => ({ url: item.url, alt: "" }));
  }

  function pinterestVideoUrls(pin) {
    const rows = [];
    const addList = (list) => {
      if (!list || typeof list !== "object") return;
      Object.values(list).forEach((item) => {
        if (!item || typeof item !== "object") return;
        const url = decodeText(item.url || item.src || "");
        if (!/^https?:\/\//i.test(url) || !/\.mp4(?:\?|$)/i.test(url)) return;
        rows.push({
          url,
          width: Number(item.width) || 0,
          height: Number(item.height) || 0
        });
      });
    };
    addList(pin?.videos?.video_list);
    addList(pin?.video_list);
    const storyPages = pin?.story_pin_data?.pages;
    if (Array.isArray(storyPages)) {
      storyPages.forEach((page) => {
        addList(page?.videos?.video_list);
        addList(page?.video_list);
      });
    }
    rows.sort((a, b) => {
      if (a.height !== b.height) return b.height - a.height;
      if (a.width !== b.width) return b.width - a.width;
      return 0;
    });
    const direct = dedupeUrls(rows.map((row) => row.url));
    if (direct.length) return direct;
    const urls = collectUrls(
      {
        videos: pin?.videos,
        video_list: pin?.video_list,
        story: pin?.story_pin_data,
        video: pin?.video,
        video_url: pin?.video_url
      },
      (url) => /\.(?:mp4|webm|m4v)(?:\?|$)/i.test(url)
    );
    return dedupeUrls(urls);
  }

  function pinterestDomData() {
    const pinId = pinterestPinId();
    const root =
      $('[data-test-id="closeup"], [data-test-id="pin-closeup"], [data-test-id="closeup-container"]') ||
      $('main [data-test-id="pin"]');
    if (!root) return [];
    const imageNodes = $$(
      '[data-test-id="pin-closeup-image"] img, [data-test-id="pin-image"] img, [data-test-id="pin"] img, img[src*="pinimg.com"]',
      root
    );
    const images = [];
    const seen = new Set();
    for (const img of imageNodes) {
      const url = abs(img.currentSrc || img.getAttribute("src"));
      if (!url || !/(^|\.)pinimg\.com$/i.test(hostOf(url))) continue;
      const pathname = (() => {
        try {
          return new URL(url).pathname;
        } catch (e) {
          return "";
        }
      })();
      // _RS 是 Pinterest 的用户头像；推荐 Pin 的缩略图也会 >= 200
      if (/_rs\/|avatar|profile|75x75|30x30/i.test(pathname)) continue;
      if (!img.naturalWidth || img.naturalWidth < 200) continue;
      if (isJunkImage(url, img.naturalWidth)) continue;
      const link = img.closest('a[href*="/pin/"]');
      if (link && pinId) {
        const linked = (String(link.getAttribute("href") || "").match(/\/pin\/(\d{5,32})/i) || [])[1] || "";
        if (linked && linked !== pinId) continue;
      }
      const key = url.replace(/\/(?:originals|control\d*\/\d+x|\d+x)\//i, "/");
      if (seen.has(key)) continue;
      seen.add(key);
      images.push({ url, alt: img.getAttribute("alt") || "" });
    }
    return images;
  }

  async function collectPinterest() {
    await waitFor(
      () => pinterestPinId() || $('[data-test-id="pin-closeup-image"]') || meta("og:title"),
      12000
    );

    const pinId = pinterestPinId();
    if (!pinId) {
      throw new Error("这个 Pinterest Pin 不存在、已删除或当前账号不可见");
    }
    const pin = pinterestPinData(pinId);
    if (!pin && /[?&]show_error=true(?:&|$)/i.test(location.href)) {
      throw new Error("这个 Pinterest Pin 不存在、已删除或当前账号不可见");
    }
    const domImages = pinterestDomData();
    const images = pin ? pinterestImages(pin) : domImages;
    if (!images.length) domImages.forEach((img) => images.push(img));

    const body = pickText(
      pin?.description,
      pin?.closeup_unified_description,
      pin?.grid_description,
      pin?.unauth_on_page_description,
      pin?.closeup_description,
      textOf('[data-test-id="truncated-description"]'),
      textOf('[data-test-id="pin-description"]'),
      textOf('[data-test-id="closeup-description"]'),
      textOf('[data-test-id="description-content-container"]'),
      textOf('[data-test-id="structured-description"]'),
      meta("og:description")
    );
    const title = pickText(
      pin?.title,
      pin?.unauth_on_page_title,
      pin?.grid_title,
      pin?.seo_title,
      textOf("h1"),
      meta("og:title"),
      body.split("\n")[0]
    );
    const pinner = pin?.pinner || pin?.owner || {};
    const author = pickText(
      pinner.full_name,
      pinner.username,
      pin?.origin_pinner?.full_name,
      pin?.origin_pinner?.username,
      textOf('[data-test-id="creator-profile-name"]'),
      meta("author")
    );
    const authorSlug = pickText(pinner.username, author);
    const videoUrls = pinterestVideoUrls(pin);
    const closeup =
      $('[data-test-id="closeup"], [data-test-id="pin-closeup"], [data-test-id="closeup-container"]') ||
      $('main [data-test-id="pin"]');
    // 只在 Pin 详情容器里、且 JSON 没给出视频时才用 DOM 视频；页面其他播放器可能是广告/推荐
    const domVideo = closeup ? $("video", closeup) : null;
    if (domVideo && !videoUrls.length) {
      const src = abs(domVideo.currentSrc || domVideo.getAttribute("src"));
      if (/\.mp4(?:\?|$)/i.test(src)) videoUrls.unshift(src);
    }
    const poster = images[0]?.url || abs(domVideo?.getAttribute("poster"));
    const videos = videoUrls.length
      ? [{ url: videoUrls[0], fallbacks: videoUrls.slice(1), kind: "video", poster }]
      : [];

    const pageText = String(document.body?.innerText || "");
    const loginModal = Boolean(
      $('[data-test-id="fullPageSignupModal"], [data-test-id="login-modal-redesign"], input[type="password"]')
    );
    const loginGate = /log in to see|sign in to see|登录后查看这个 Pin|登录后查看此 Pin|登录以查看/i.test(pageText);
    if (!images.length && !videos.length) {
      const resourceError = pinterestResourceError(pinId);
      if (resourceError?.notFound) {
        throw new Error("这个 Pinterest Pin 不存在、已删除或当前账号不可见");
      }
      return {
        needLogin: Boolean(resourceError?.needLogin || loginModal || loginGate),
        loggedOut: Boolean(loginModal || loginGate),
        error: resourceError?.needLogin || loginModal || loginGate
          ? "这个 Pinterest Pin 需要登录后才能查看"
          : "",
        title
      };
    }

    return {
      kind: videos.length ? "video" : images.length > 1 ? "gallery" : "post",
      title: title || `Pinterest ${pinId}`,
      author,
      authorUrl: authorSlug ? `https://www.pinterest.com/${authorSlug.replace(/^@/, "")}/` : "",
      publishedAt: isoTime(pin?.created_at || pin?.createdAt || ""),
      text: body,
      markdown: cleanMarkdown([escapeLeadingHash(body), imagesToMarkdown(images)].filter(Boolean).join("\n\n")),
      images,
      videos,
      loggedOut: false
    };
  }

  /* ------------------------------------------------------------------ */
  /* YouTube                                                             */
  /* ------------------------------------------------------------------ */

  function youtubeVideoIdFrom(value) {
    try {
      const u = new URL(value);
      if (u.hostname === "youtu.be") return (u.pathname.split("/").filter(Boolean)[0] || "").slice(0, 32);
      const queryId = u.searchParams.get("v") || "";
      if (queryId) return queryId;
      return (u.pathname.match(/^\/(?:shorts|live|embed)\/([A-Za-z0-9_-]{6,})/) || [])[1] || "";
    } catch (e) {
      return "";
    }
  }

  function youtubeVideoId() {
    return youtubeVideoIdFrom(sourceUrl()) || youtubeVideoIdFrom(location.href);
  }

  function youtubePlayerResponse() {
    const wanted = youtubeVideoId();
    const candidates = [];
    for (const playerId of ["movie_player", "shorts-player"]) {
      try {
        const player = document.getElementById(playerId);
        if (player && typeof player.getPlayerResponse === "function") candidates.push(player.getPlayerResponse());
      } catch (e) {
        /* ignore */
      }
    }
    if (window.ytInitialPlayerResponse) candidates.push(window.ytInitialPlayerResponse);
    if (!wanted) return null;
    // Shorts/SPA 导航后 ytInitialPlayerResponse 可能还是上一条视频，必须按 id 对上
    return candidates.find((value) => String(value?.videoDetails?.videoId || "") === wanted) || null;
  }

  function youtubeHasAudio(format) {
    const mime = String(format?.mimeType || "").toLowerCase();
    return /mp4a|opus|audio\//.test(mime);
  }

  function youtubeFormatScore(format) {
    return [
      Number(format?.height) || 0,
      Number(format?.width) || 0,
      Number(format?.fps) || 0,
      Number(format?.bitrate || format?.averageBitrate) || 0
    ];
  }

  function youtubeFormats(response) {
    const data = response?.streamingData || {};
    return [
      ...(Array.isArray(data.formats) ? data.formats : []),
      ...(Array.isArray(data.adaptiveFormats) ? data.adaptiveFormats : [])
    ].filter((format) => /^https?:\/\//i.test(String(format?.url || "")));
  }

  async function youtubeAndroidPlayer(videoId) {
    const key = window.ytcfg?.get?.("INNERTUBE_API_KEY") || "";
    if (!videoId || !key) return null;
    try {
      const response = await fetch(
        `/youtubei/v1/player?key=${encodeURIComponent(key)}&prettyPrint=false`,
        {
          method: "POST",
          credentials: "include",
          cache: "no-store",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            videoId,
            params: "CgIQBg==",
            contentCheckOk: true,
            racyCheckOk: true,
            context: {
              client: {
                clientName: "ANDROID",
                clientVersion: "20.10.38",
                androidSdkVersion: 30,
                hl: "en",
                gl: "US"
              }
            }
          }),
          signal:
            typeof AbortSignal.timeout === "function"
              ? AbortSignal.timeout(15000)
              : undefined
        }
      );
      if (!response.ok) return null;
      return await response.json();
    } catch (e) {
      return null;
    }
  }

  async function collectYoutube() {
    const videoId = youtubeVideoId();
    if (!videoId) throw new Error("没找到这个 YouTube 视频的 id");
    let player = await waitFor(() => youtubePlayerResponse(), 15000, 300);
    if (!player) {
      // 页面播放器没暴露正确响应时，用 videoId 直接问一次 player 接口
      player = await youtubeAndroidPlayer(videoId);
      if (player && String(player?.videoDetails?.videoId || "") !== videoId) player = null;
    }
    if (!player) {
      const pageText = String(document.body?.innerText || "");
      if (/登录|sign in|log in|not a bot|captcha|验证/i.test(pageText)) {
        return { needLogin: true, error: "YouTube 需要登录或完成验证后才能读取播放信息" };
      }
      throw new Error("没找到这个 YouTube 视频的播放信息，可能页面还没加载好");
    }
    const playability = player?.playabilityStatus || {};
    const status = String(playability.status || "").toUpperCase();
    const reason = String(playability.reason || "");
    const details = player?.videoDetails || {};
    if (details.videoId && String(details.videoId) !== videoId) {
      throw new Error("播放信息属于另一个 YouTube 视频，页面可能还没切换过来");
    }
    if (
      status === "LOGIN_REQUIRED" ||
      status === "AGE_VERIFICATION_REQUIRED" ||
      /sign in|log in|not a bot|age|私密|会员|登录/i.test(reason)
    ) {
      return {
        needLogin: true,
        error: `YouTube 需要登录或完成验证：${reason || status || "请先登录"}`
      };
    }
    if (details.isPrivate) {
      return { needLogin: true, error: "这个 YouTube 视频是私密内容，需要登录或授权" };
    }
    if (details.isLive || playability.liveStreamability) {
      throw new Error("暂不支持下载 YouTube 直播内容");
    }

    let formats = youtubeFormats(player);
    if (!formats.some((format) => /^https?:\/\//i.test(String(format.url || "")) && youtubeHasAudio(format))) {
      const android = await youtubeAndroidPlayer(videoId);
      const androidStatus = String(android?.playabilityStatus?.status || "").toUpperCase();
      const androidReason = String(android?.playabilityStatus?.reason || "");
      if (
        androidStatus === "LOGIN_REQUIRED" ||
        androidStatus === "AGE_VERIFICATION_REQUIRED" ||
        /sign in|log in|not a bot|age|私密|会员|登录/i.test(androidReason)
      ) {
        return {
          needLogin: true,
          error: `YouTube 需要登录或完成验证：${androidReason || androidStatus}`
        };
      }
      if (android) formats = [...formats, ...youtubeFormats(android)];
    }
    const muxed = formats
      .filter(
        (format) =>
          youtubeHasAudio(format) &&
          /^video\//i.test(String(format.mimeType || "")) &&
          !format.isTypeOTF
      )
      .sort((a, b) => {
        const aa = youtubeFormatScore(a);
        const bb = youtubeFormatScore(b);
        for (let i = 0; i < aa.length; i += 1) {
          if (aa[i] !== bb[i]) return bb[i] - aa[i];
        }
        return 0;
      });
    const videoOnly = formats
      .filter((format) => !youtubeHasAudio(format) && /^video\//i.test(String(format.mimeType || "")))
      .sort((a, b) => {
        const aa = youtubeFormatScore(a);
        const bb = youtubeFormatScore(b);
        for (let i = 0; i < aa.length; i += 1) {
          if (aa[i] !== bb[i]) return bb[i] - aa[i];
        }
        return 0;
      });
    const urls = [];
    const chosen = muxed[0] || videoOnly[0];
    if (chosen?.url) urls.push(chosen.url);
    (muxed.length ? muxed.slice(1) : videoOnly.slice(1)).forEach((format) => {
      if (format.url) urls.push(format.url);
    });

    if (!urls.length) {
      if (status === "UNPLAYABLE" || status === "ERROR") {
        throw new Error(reason || "这个 YouTube 视频当前无法播放");
      }
      throw new Error("没有在 YouTube 页面里找到可直接下载的 MP4 视频");
    }

    const title = pickText(
      details.title,
      textOf("h1 yt-formatted-string"),
      textOf("h1"),
      meta("og:title")
    );
    const author = pickText(details.author, meta("og:site_name"));
    const authorUrl = details.channelId ? `https://www.youtube.com/channel/${details.channelId}` : "";
    const description = pickText(
      details.shortDescription,
      meta("og:description")
    );
    const publishedAt = isoTime(
      player?.microformat?.playerMicroformatRenderer?.publishDate ||
      player?.microformat?.playerMicroformatRenderer?.uploadDate ||
      ""
    );
    const thumbs = details.thumbnail?.thumbnails || [];
    const poster = [...thumbs].sort((a, b) => (b.width || 0) - (a.width || 0))[0]?.url || "";
    const notes = [];
    if (!muxed.length && chosen) {
      notes.push("YouTube 没有返回带音频的单文件 MP4，ZIP 中下载的是无声画面；登录后重试可能得到带音频的版本");
    }
    return {
      kind: "video",
      title: title || videoId || "YouTube 视频",
      author,
      authorUrl,
      publishedAt,
      text: description,
      markdown: escapeLeadingHash(description),
      images: [],
      videos: [
        {
          url: urls[0],
          fallbacks: urls.slice(1),
          kind: "video",
          poster,
          size: Number(chosen?.contentLength) || 0,
          mime: String(chosen?.mimeType || "").split(";")[0].trim().toLowerCase(),
          note: muxed.length ? "" : "可能是无声画面"
        }
      ],
      notes,
      loggedOut: false
    };
  }

  /* ------------------------------------------------------------------ */
  /* TikTok                                                              */
  /* ------------------------------------------------------------------ */

  function tiktokPostIdFrom(value) {
    try {
      const path = new URL(value).pathname;
      return (
        (path.match(/\/(?:video|photo)\/(\d{6,})/) || [])[1] ||
        (path.match(/\/v\/(\d+)\.html/) || [])[1] ||
        ""
      );
    } catch (e) {
      return "";
    }
  }

  function tiktokPostId() {
    return tiktokPostIdFrom(sourceUrl()) || tiktokPostIdFrom(location.href);
  }

  function tiktokDetail() {
    const wanted = tiktokPostId();
    const sources = [
      window.__UNIVERSAL_DATA_FOR_REHYDRATION__,
      jsonFromScript("__UNIVERSAL_DATA_FOR_REHYDRATION__"),
      jsonFromScript(/__UNIVERSAL_DATA_FOR_REHYDRATION__|itemStruct|webapp\.video-detail/i),
      window.SIGI_STATE
    ].filter(Boolean);
    const scopeKeys = ["webapp.video-detail", "webapp.photo-detail", "webapp.image-detail"];
    for (const source of sources) {
      const scope = source.__DEFAULT_SCOPE__ || source;
      for (const key of scopeKeys) {
        const detail = scope?.[key]?.itemInfo?.itemStruct;
        if (detail && (!wanted || String(detail.id || "") === String(wanted))) return detail;
      }
      const hit = deepFind(source, (value) => {
        if (!value || typeof value !== "object") return false;
        const id = String(value.id || value.awemeId || "");
        return (
          (!wanted || id === wanted) &&
          (value.desc != null || value.video || value.imagePost) &&
          (value.author || value.stats || value.video || value.imagePost)
        );
      });
      if (hit) return hit;
    }
    return null;
  }

  function tiktokVideoUrls(detail) {
    const candidates = [];
    const add = (value) => {
      const url = decodeText(value);
      if (/^https?:\/\//i.test(url) && !candidates.includes(url)) candidates.push(url);
    };
    const bitrates = Array.isArray(detail?.video?.bitrateInfo) ? [...detail.video.bitrateInfo] : [];
    bitrates
      .sort((a, b) => (Number(b?.Bitrate) || 0) - (Number(a?.Bitrate) || 0))
      .forEach((item) => {
        const urls = item?.PlayAddr?.UrlList || item?.playAddr?.urlList || [];
        if (Array.isArray(urls)) urls.forEach(add);
      });
    add(detail?.video?.playAddr);
    add(detail?.video?.downloadAddr);
    const structured = detail?.video?.PlayAddrStruct?.UrlList || detail?.video?.playAddrStruct?.urlList;
    if (Array.isArray(structured)) structured.forEach(add);
    return dedupeUrls(candidates);
  }

  function tiktokImageUrl(imageData) {
    const urls = imageData?.imageURL?.urlList || imageData?.imageUrl?.urlList || [];
    return (
      urls.find((url) => /\.jpe?g(?:\?|$)/i.test(String(url))) ||
      urls.find((url) => /^https?:\/\//i.test(String(url))) ||
      ""
    );
  }

  function tiktokDetailRoot() {
    return document.querySelector(
      'article#one-column-item-0, [data-e2e="video-detail"], [data-e2e="browse-video"], #media-card-0'
    );
  }

  function tiktokRootPostId(root) {
    const link = root.querySelector('a[href*="/video/"], a[href*="/photo/"]');
    return (String(link?.getAttribute("href") || "").match(/\/(?:video|photo)\/(\d{6,})/) || [])[1] || "";
  }

  function tiktokDomVideos(root) {
    if (!root) return [];
    const rootId = tiktokRootPostId(root);
    const wanted = tiktokPostId();
    if (rootId && wanted && rootId !== wanted) return [];
    const out = [];
    root.querySelectorAll("video").forEach((video) => {
      const src = abs(video.currentSrc || video.getAttribute("src"));
      if (/^https?:\/\//i.test(src) && !out.includes(src)) out.push(src);
    });
    return out;
  }

  function tiktokDomImages(root) {
    if (!root) return [];
    const postId = tiktokPostId();
    const rootId = tiktokRootPostId(root);
    if (rootId && postId && rootId !== postId) return [];
    const out = [];
    const seen = new Set();
    root.querySelectorAll('img[class*="ImgPhotoSlide"], #media-card-0 img').forEach((img) => {
      const url = abs(img.currentSrc || img.getAttribute("src"));
      if (!url || !img.naturalWidth || img.naturalWidth < 200) return;
      if (isJunkImage(url, img.naturalWidth)) return;
      const link = img.closest('a[href*="/video/"], a[href*="/photo/"]');
      if (link && postId) {
        const linked = (String(link.getAttribute("href") || "").match(/\/(?:video|photo)\/(\d{6,})/) || [])[1] || "";
        if (linked && linked !== postId) return;
      }
      let key = url.split("?")[0];
      try {
        const u = new URL(url);
        key = u.hostname + u.pathname;
      } catch (e) {
        /* keep default key */
      }
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ url, alt: img.getAttribute("alt") || "" });
    });
    return out;
  }

  async function collectTiktok() {
    await waitFor(
      () => tiktokDetail() || $("video") || meta("og:title"),
      15000
    );
    if (!tiktokPostId()) {
      throw new Error("没找到这个 TikTok 作品的 id，可能链接已失效或被重定向");
    }
    const detail = tiktokDetail();
    if (detail?.isContentClassified) {
      return { needLogin: true, error: "这个 TikTok 内容需要登录或年龄验证" };
    }

    const authorData = detail?.author || {};
    const imageData = detail?.imagePost?.images;
    const detailImages = [];
    if (Array.isArray(imageData)) {
      imageData.forEach((item) => {
        const url = tiktokImageUrl(item);
        if (url) detailImages.push({ url: decodeText(url), alt: "" });
      });
    }
    const root = tiktokDetailRoot();
    const videoUrls = detailImages.length ? [] : tiktokVideoUrls(detail);
    if (!detailImages.length && !videoUrls.length) {
      tiktokDomVideos(root).forEach((url) => videoUrls.push(url));
    }
    const images = detailImages.length ? detailImages : [];
    if (!images.length && !videoUrls.length) images.push(...tiktokDomImages(root));
    const body = pickText(
      detail?.desc,
      textOf('[data-e2e="browse-video-desc"]'),
      textOf('[data-e2e="video-desc"]'),
      textOf('#one-column-item-0 [data-e2e="video-desc"]'),
      meta("og:description")
    );
    const title = pickText(
      detail?.shareMeta?.title,
      textOf('[data-e2e="browse-video-desc"]'),
      body.split("\n")[0],
      meta("og:title"),
      "TikTok 视频"
    );
    const author = pickText(
      authorData.nickname,
      authorData.uniqueId,
      textOf('[data-e2e="browse-username"]'),
      textOf('[data-e2e="browse-user-username"]'),
      (() => {
        const link = $('a[data-e2e="video-author-avatar"]');
        return link ? link.getAttribute("href")?.replace(/^\/@/, "") || "" : "";
      })(),
      meta("author")
    );
    const poster = abs(
      detail?.video?.cover ||
      detail?.video?.originCover ||
      detail?.video?.dynamicCover ||
      $("video")?.getAttribute("poster") ||
      images[0]?.url ||
      ""
    );
    const videos = videoUrls.length
      ? [{ url: videoUrls[0], fallbacks: videoUrls.slice(1), kind: "video", poster }]
      : [];

    if (!images.length && !videos.length) {
      const pageText = String(document.body?.innerText || "");
      if (/目前无法观看|视频不存在|内容不存在|作品不存在|已被删除|item doesn't exist/i.test(pageText)) {
        throw new Error("这个 TikTok 内容不存在或已经被删除");
      }
      const loginGate = /log in|sign in|登录|verify to continue/i.test(pageText);
      if (loginGate) {
        return { needLogin: true, error: "这个 TikTok 内容需要先登录后才能查看" };
      }
      throw new Error("TikTok 页面没有返回这条帖子的视频或图片");
    }

    return {
      kind: videos.length ? "video" : images.length > 1 ? "gallery" : "post",
      title,
      author,
      authorUrl: authorData.uniqueId ? `https://www.tiktok.com/@${authorData.uniqueId}` : "",
      publishedAt: isoTime(detail?.createTime || ""),
      text: body,
      markdown: cleanMarkdown([escapeLeadingHash(body), imagesToMarkdown(images)].filter(Boolean).join("\n\n")),
      images,
      videos,
      loggedOut: false
    };
  }

  /* ------------------------------------------------------------------ */
  /* 抖音                                                                */
  /* ------------------------------------------------------------------ */

  function douyinAwemeIdFrom(value) {
    try {
      const u = new URL(value);
      const pathId = (u.pathname.match(/\/(?:video|note|slides)\/(\d{8,32})/) || [])[1] || "";
      if (pathId) return pathId;
      const modalId = u.searchParams.get("modal_id") || "";
      return /^\d{8,32}$/.test(modalId) ? modalId : "";
    } catch (e) {
      return "";
    }
  }

  function douyinAwemeId() {
    return douyinAwemeIdFrom(sourceUrl()) || douyinAwemeIdFrom(location.href);
  }

  function douyinDetailFromPage(wanted) {
    const sources = [
      window._ROUTER_DATA,
      jsonFromScript(/window\._ROUTER_DATA|_ROUTER_DATA/),
      jsonFromScript("RENDER_DATA"),
      window.INITIAL_STATE,
      jsonFromScript(/RENDER_DATA|aweme_detail|item_list/i)
    ].filter(Boolean);
    for (const source of sources) {
      const hit = deepFind(source, (value) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) return false;
        const id = String(value.aweme_id || value.awemeId || "");
        if (wanted && id !== wanted) return false;
        return Boolean(
          (value.video || value.images || value.image_infos) &&
          (value.desc != null || value.author || value.statistics)
        );
      });
      if (hit) return hit;
    }
    return null;
  }

  async function douyinApiDetail(wanted) {
    if (!wanted || hostOf(location.href) !== "www.douyin.com") return null;
    const version = (String(navigator.userAgent || "").match(/Chrome\/(\d+(?:\.\d+)*)/) || [])[1] || "131.0.0.0";
    const query = new URLSearchParams({
      aweme_id: wanted,
      device_platform: "webapp",
      aid: "6383",
      channel: "channel_pc_web",
      request_source: "600",
      origin_type: "video_page",
      pc_client_type: "1",
      version_code: "190500",
      version_name: "19.5.0",
      cookie_enabled: String(document.cookie.length > 0),
      screen_width: String(window.screen?.width || 1280),
      screen_height: String(window.screen?.height || 900),
      browser_language: navigator.language || "zh-CN",
      browser_platform: navigator.platform || "MacIntel",
      browser_name: "Chrome",
      browser_version: version,
      browser_online: String(navigator.onLine !== false),
      engine_name: "Blink",
      engine_version: version,
      platform: "PC"
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const response = await fetch(`/aweme/v1/web/aweme/detail/?${query.toString()}`, {
          credentials: "include",
          cache: "no-store",
          headers: { accept: "application/json, text/plain, */*" },
          signal:
            typeof AbortSignal.timeout === "function"
              ? AbortSignal.timeout(10000)
              : undefined
        });
        if (!response.ok) continue;
        const payload = await response.json();
        const detail =
          payload?.aweme_detail ||
          (Array.isArray(payload?.aweme_details)
            ? payload.aweme_details.find((item) => String(item?.aweme_id || "") === wanted)
            : null);
        if (detail && String(detail.aweme_id || detail.awemeId || "") === wanted) {
          return { detail };
        }
        const message = String(payload?.status_msg || "");
        if (/登录|验证|captcha|frequency|frequent/i.test(message)) {
          return { needLogin: true, error: message };
        }
        if (payload && payload.status_code != null) return { error: message || `抖音接口返回 ${payload.status_code}` };
      } catch (e) {
        /* retry */
      }
      await sleep(700);
    }
    return null;
  }

  function douyinCleanVideoUrl(url) {
    return decodeText(url)
      .replace(/\/playwm\//i, "/play/")
      .replace(/([?&])watermark=1(?=&|$)/i, "$1watermark=0");
  }

  function douyinVideoCandidates(detail) {
    // 和后台 shared/collect-core.js 的 MAX_VIDEO_BYTES 保持一致
    const SIZE_CAP = 80 * 1024 * 1024;
    const out = [];
    const seen = new Set();
    const addAddress = (address) => {
      const size = Number(address?.data_size) || 0;
      const urls = Array.isArray(address?.url_list) ? address.url_list : [];
      urls.forEach((value) => {
        const url = douyinCleanVideoUrl(value);
        if (!/^https?:\/\//i.test(url) || /\.mp3(?:[?#]|$)|ies-music/i.test(url)) return;
        if (seen.has(url)) return;
        seen.add(url);
        out.push({ url, size });
      });
    };
    const renditions = Array.isArray(detail?.video?.bit_rate) ? [...detail.video.bit_rate] : [];
    renditions
      .sort((a, b) => (Number(b?.bit_rate) || 0) - (Number(a?.bit_rate) || 0))
      .forEach((item) => addAddress(item?.play_addr));
    addAddress(detail?.video?.play_addr);
    addAddress(detail?.video?.play_addr_h264);
    addAddress(detail?.video?.download_addr);
    // 先试「不超过上限的最高清晰度」，再试大小未知的，超大的放最后兜底；
    // 长视频的最高档动辄几百 MB，直接放最前面会白白试一遍再失败
    const fit = out.filter((item) => item.size && item.size <= SIZE_CAP);
    const unknown = out.filter((item) => !item.size);
    const tooBig = out.filter((item) => item.size > SIZE_CAP);
    return [...fit, ...unknown, ...tooBig].map((item) => item.url);
  }

  function douyinBestImage(imageData) {
    for (const value of [
      imageData?.url_list,
      imageData?.display_image?.url_list,
      imageData?.origin_cover?.url_list,
      imageData?.cover?.url_list,
      imageData?.image?.url_list
    ]) {
      if (Array.isArray(value)) {
        const url = value.find((item) => /^https?:\/\//i.test(String(item || "")));
        if (url) return decodeText(url);
      }
    }
    return "";
  }

  function douyinDetailRoot() {
    return document.querySelector(
      '[data-e2e="video-detail"], [data-e2e="detail-video"], [data-e2e="image-gallery"], [data-e2e="note-detail"], [data-e2e="feed-active-video"], #sliderVideo'
    );
  }

  function douyinRootAwemeId(root) {
    const link = root.querySelector('a[href*="/video/"], a[href*="/note/"], a[href*="/slides/"]');
    return (String(link?.getAttribute("href") || "").match(/\/(?:video|note|slides)\/(\d{8,32})/) || [])[1] || "";
  }

  function douyinDomImages(root) {
    if (!root) return [];
    const rootId = douyinRootAwemeId(root);
    const wanted = douyinAwemeId();
    if (rootId && wanted && rootId !== wanted) return [];
    const out = [];
    const nodes = root.querySelectorAll(
      '[data-e2e="image-gallery"] img, .swiper-slide img, .image-container img, [data-e2e="detail-video"] img, [data-e2e="video-detail"] img'
    );
    for (const img of nodes) {
      const url = abs(img.currentSrc || img.getAttribute("src"));
      if (!url || !/douyinpic|byteimg/i.test(hostOf(url))) continue;
      if (!img.naturalWidth || img.naturalWidth < 200) continue;
      if (isJunkImage(url, img.naturalWidth)) continue;
      if (!out.some((item) => item.url === url)) out.push({ url, alt: img.getAttribute("alt") || "" });
    }
    return out.slice(0, 30);
  }

  function douyinDomVideos(root) {
    if (!root) return [];
    const rootId = douyinRootAwemeId(root);
    const wanted = douyinAwemeId();
    if (rootId && wanted && rootId !== wanted) return [];
    const out = [];
    root.querySelectorAll("video").forEach((video) => {
      const src = abs(video.currentSrc || video.getAttribute("src"));
      if (/^https?:\/\//i.test(src) && !out.includes(src)) out.push(src);
    });
    return out;
  }

  async function collectDouyin() {
    const wanted = douyinAwemeId();
    if (!wanted) {
      throw new Error("没找到这个抖音作品的 id，可能链接已失效或被重定向");
    }
    await waitFor(
      () => douyinDetailFromPage(wanted) || $("video") || meta("og:title"),
      15000
    );
    const root = douyinDetailRoot();
    let detail = douyinDetailFromPage(wanted);
    let apiNeedLogin = false;
    if (!detail) {
      const fromApi = await douyinApiDetail(wanted);
      if (fromApi?.detail) detail = fromApi.detail;
      if (fromApi?.needLogin) apiNeedLogin = true;
    }

    const body = pickText(
      detail?.desc,
      textOf('[data-e2e="video-desc"]'),
      textOf('[data-e2e="detail-video-desc"]'),
      textOf('[data-e2e="detail-video-info"]'),
      meta("og:description")
    );
    const authorData = detail?.author || {};
    const author = pickText(
      authorData.nickname,
      authorData.unique_id,
      textOf('[data-e2e="video-author-name"]'),
      textOf('[data-e2e="user-name"]'),
      textOf('[data-e2e="user-info"]'),
      meta("author")
    );
    const title = pickText(
      detail?.title,
      body.split("\n")[0],
      meta("og:title"),
      "抖音作品"
    );
    const imageItems = Array.isArray(detail?.images)
      ? detail.images
      : Array.isArray(detail?.image_infos)
        ? detail.image_infos
        : [];
    const images = imageItems
      .map((item) => ({ url: douyinBestImage(item), alt: "" }))
      .filter((item) => item.url);
    const videoUrls = images.length ? [] : douyinVideoCandidates(detail);
    if (!images.length && !videoUrls.length) videoUrls.push(...douyinDomVideos(root));
    if (!images.length && !videoUrls.length) images.push(...douyinDomImages(root));
    const poster = abs(
      detail?.video?.cover?.url_list?.[0] ||
      detail?.video?.origin_cover?.url_list?.[0] ||
      (root ? root.querySelector("video")?.getAttribute("poster") : "") ||
      images[0]?.url ||
      ""
    );
    const videos = videoUrls.length
      ? [{ url: videoUrls[0], fallbacks: videoUrls.slice(1), kind: "video", poster }]
      : [];

    if (!images.length && !videos.length) {
      const pageText = String(document.body?.innerText || "");
      if (/作品不存在|视频已删除|内容不存在|该作品已被删除/.test(pageText)) {
        throw new Error("这个抖音作品不存在或已经被删除");
      }
      if (apiNeedLogin || /登录|log in|sign in/i.test(pageText)) {
        return { needLogin: true, error: "这个抖音作品需要先登录后才能查看" };
      }
      if (/验证码|滑块验证|安全验证|访问过于频繁|captcha/i.test(pageText)) {
        return { needLogin: true, error: "抖音要求完成安全验证，请先在页面里完成验证再下载" };
      }
      throw new Error("抖音页面没有返回这条作品的视频或图片");
    }

    return {
      kind: videos.length ? "video" : images.length > 1 ? "gallery" : "post",
      title,
      author,
      authorUrl: authorData.sec_uid
        ? `https://www.douyin.com/user/${authorData.sec_uid}`
        : "",
      publishedAt: isoTime(detail?.create_time || ""),
      text: body,
      markdown: cleanMarkdown([escapeLeadingHash(body), imagesToMarkdown(images)].filter(Boolean).join("\n\n")),
      images,
      videos,
      loggedOut: false
    };
  }

  /* ------------------------------------------------------------------ */
  /* 快手                                                                */
  /* ------------------------------------------------------------------ */

  function kuaishouPhotoIdFrom(value) {
    try {
      const path = new URL(value).pathname;
      return (
        (path.match(/\/(?:short-video|photo)\/([A-Za-z0-9_-]{6,})/) || [])[1] ||
        (path.match(/\/fw\/photo\/([A-Za-z0-9_-]{6,})/) || [])[1] ||
        ""
      );
    } catch (e) {
      return "";
    }
  }

  function kuaishouPhotoId() {
    return kuaishouPhotoIdFrom(sourceUrl()) || kuaishouPhotoIdFrom(location.href);
  }

  function kuaishouState() {
    return (
      window.__APOLLO_STATE__ ||
      window.INIT_STATE ||
      jsonFromScript(/__APOLLO_STATE__|INIT_STATE|VisionVideoDetailPhoto/i)
    );
  }

  function hydrateKuaishou(client, value, seen = new Set(), depth = 0) {
    if (!value || typeof value !== "object" || depth > 20) return value;
    if (Array.isArray(value)) {
      return value.map((item) => hydrateKuaishou(client, item, seen, depth + 1));
    }
    if (value.type === "json" && Object.prototype.hasOwnProperty.call(value, "json")) {
      return hydrateKuaishou(client, value.json, seen, depth + 1);
    }
    if (value.type === "id" && typeof value.id === "string" && client?.[value.id]) {
      if (seen.has(value.id)) return null;
      seen.add(value.id);
      const hydrated = hydrateKuaishou(client, client[value.id], seen, depth + 1);
      seen.delete(value.id);
      return hydrated;
    }
    const out = {};
    Object.entries(value).forEach(([key, child]) => {
      out[key] = hydrateKuaishou(client, child, seen, depth + 1);
    });
    return out;
  }

  function kuaishouPhotoCandidate(value, wanted) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const id = String(value.id || value.photoId || "");
    if (wanted && id !== wanted) return false;
    const photo = value.photo && typeof value.photo === "object" ? value.photo : value;
    return Boolean(
      photo &&
      (photo.photoUrl ||
        photo.photoH265Url ||
        photo.manifest ||
        photo.manifestH265 ||
        photo.videoResource ||
        photo.mainMvUrls ||
        photo.coverUrl)
    );
  }

  function kuaishouDetail() {
    const wanted = kuaishouPhotoId();
    const state = kuaishouState();
    if (!state) return null;
    const client = state.defaultClient && typeof state.defaultClient === "object" ? state.defaultClient : state;
    const direct = client?.[`VisionVideoDetailPhoto:${wanted}`];
    if (direct) {
      const photo = hydrateKuaishou(client, direct);
      if (kuaishouPhotoCandidate(photo, wanted)) return { photo, detail: null, client };
    }
    const detail = deepFind(state, (value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return false;
      if (value.photo && kuaishouPhotoCandidate(value.photo, wanted)) return true;
      return kuaishouPhotoCandidate(value, wanted);
    });
    if (!detail) return null;
    const hydrated = hydrateKuaishou(client, detail);
    const photo =
      hydrated?.photo && kuaishouPhotoCandidate(hydrated.photo, wanted)
        ? hydrated.photo
        : kuaishouPhotoCandidate(hydrated, wanted)
          ? hydrated
          : null;
    return photo ? { photo, detail: hydrated, client } : null;
  }

  function kuaishouVideoUrls(photo) {
    const values = [
      photo?.photoUrl,
      photo?.photoH265Url,
      photo?.manifest,
      photo?.manifestH265,
      photo?.videoResource,
      photo?.mainMvUrls
    ];
    return dedupeUrls(
      collectUrls(values, (url) => /^https?:\/\//i.test(url) && !/\.m3u8(?:\?|$)/i.test(url))
    );
  }

  async function collectKuaishou() {
    const wanted = kuaishouPhotoId();
    if (!wanted) {
      throw new Error("没找到这个快手作品的 id，可能链接已失效或被重定向");
    }
    await waitFor(() => kuaishouDetail() || $("video") || meta("og:title"), 15000);
    const found = kuaishouDetail();
    const photo = found?.photo || null;
    const detail = found?.detail || null;
    const body = pickText(
      photo?.caption,
      photo?.captionText,
      photo?.description,
      photo?.content,
      textOf(".short-video-info-container-detail .video-info-title"),
      textOf(".video-info-title"),
      meta("og:description")
    );
    const author = pickText(
      detail?.author?.name,
      photo?.userName,
      textOf(".profile-user-name-title"),
      textOf("a.profile-user-name"),
      textOf(".profile-user-name"),
      textOf(".user-name"),
      meta("author")
    );
    const title = pickText(
      photo?.title,
      photo?.workTitle,
      body.split("\n")[0],
      meta("og:title"),
      "快手作品"
    );
    const root =
      document.querySelector(
        "#video-player, .video-player, .player-container, .video-container, .short-video-detail, .video-info"
      ) || null;
    const rootLink = root?.querySelector('a[href*="/short-video/"], a[href*="/photo/"]');
    const rootId = (String(rootLink?.getAttribute("href") || "").match(
      /\/(?:short-video|photo)\/([A-Za-z0-9_-]{6,})/
    ) || [])[1] || "";
    const domAllowed = !rootId || !wanted || rootId === wanted;
    const videoUrls = kuaishouVideoUrls(photo);
    if (!videoUrls.length && root && domAllowed) {
      // 只在详情播放器里取，别拿页面全局的 video/performance 去猜推荐视频
      const video = root.querySelector("video");
      const src = abs(video?.currentSrc || video?.getAttribute("src"));
      if (/^https?:\/\//i.test(src)) videoUrls.push(src);
    }
    const poster = abs(
      photo?.coverUrl ||
      photo?.coverUrls?.[0] ||
      photo?.webpCoverUrls?.[0] ||
      (domAllowed && root ? root.querySelector("video")?.getAttribute("poster") : "") ||
      ""
    );
    const videos = videoUrls.length
      ? [{ url: videoUrls[0], fallbacks: videoUrls.slice(1), kind: "video", poster }]
      : [];

    if (!videos.length) {
      const pageText = String(document.body?.innerText || "");
      if (/安全验证|滑块验证|请输入验证码|访问过于频繁|captcha|anticrawl/i.test(pageText)) {
        return { needLogin: true, error: "快手要求完成安全验证，请先在页面里完成验证再下载" };
      }
      if (/登录|log in|sign in/i.test(pageText)) {
        return { needLogin: true, error: "这个快手作品需要先登录后才能查看" };
      }
      throw new Error("快手页面没有返回这条作品的视频或图片");
    }

    return {
      kind: "video",
      title,
      author,
      authorUrl: photo?.userId
        ? `https://www.kuaishou.com/profile/${photo.userId}`
        : detail?.author?.id
          ? `https://www.kuaishou.com/profile/${detail.author.id}`
          : "",
      publishedAt: isoTime(photo?.timestamp || photo?.createTime || ""),
      text: body,
      markdown: escapeLeadingHash(body),
      images: [],
      videos,
      loggedOut: false
    };
  }

  /* ------------------------------------------------------------------ */
  /* Bilibili                                                            */
  /* ------------------------------------------------------------------ */

  function bilibiliVideoIdFrom(value) {
    try {
      return (new URL(value).pathname.match(/\/video\/((?:BV[A-Za-z0-9]+|av\d+))/i) || [])[1] || "";
    } catch (e) {
      return "";
    }
  }

  function bilibiliVideoId() {
    return bilibiliVideoIdFrom(sourceUrl()) || bilibiliVideoIdFrom(location.href);
  }

  function bilibiliState() {
    return window.__INITIAL_STATE__ || jsonFromScript(/__INITIAL_STATE__/);
  }

  function bilibiliViewFromState(id) {
    const state = bilibiliState();
    const video = state?.videoData || state?.video || null;
    if (video && typeof video === "object") {
      const stateId = String(video.bvid || (video.aid ? `av${video.aid}` : ""));
      if (id && stateId && stateId.toLowerCase() !== id.toLowerCase()) return null;
      const part = Number(new URLSearchParams(location.search).get("p") || 0);
      const pages = Array.isArray(video.pages) ? video.pages : [];
      const page = part > 0 ? pages[part - 1] : pages[0];
      return {
        ...video,
        cid: page?.cid || video.cid,
        bvid: video.bvid || id,
        aid: video.aid,
        title: video.title,
        desc: video.desc,
        owner: video.owner,
        stat: video.stat,
        pic: video.pic,
        pubdate: video.pubdate
      };
    }
    return null;
  }

  async function bilibiliViewFromApi(id) {
    try {
      const params = id.toLowerCase().startsWith("bv") ? `bvid=${encodeURIComponent(id)}` : `aid=${encodeURIComponent(id.replace(/^av/i, ""))}`;
      const response = await fetch(`https://api.bilibili.com/x/web-interface/view?${params}`, {
        credentials: "include",
        cache: "no-store",
        signal:
          typeof AbortSignal.timeout === "function"
            ? AbortSignal.timeout(10000)
            : undefined
      });
      if (!response.ok) return null;
      const payload = await response.json();
      return payload?.code === 0 && payload.data ? payload.data : null;
    } catch (e) {
      return null;
    }
  }

  function bilibiliDirectUrls(playinfo) {
    const data = playinfo?.data || playinfo?.result || playinfo;
    const urls = [];
    const durl = Array.isArray(data?.durl) ? data.durl : [];
    durl.forEach((item) => {
      const backups = item?.backup_url || item?.backupUrl || [];
      if (Array.isArray(backups)) backups.forEach((url) => urls.push(decodeText(url)));
      if (item?.url) urls.push(decodeText(item.url));
    });
    return dedupeUrls(urls);
  }

  function bilibiliDashUrls(playinfo) {
    const data = playinfo?.data || playinfo?.result || playinfo;
    const videos = Array.isArray(data?.dash?.video) ? [...data.dash.video] : [];
    videos.sort((a, b) => {
      const aa = [Number(a.height) || 0, Number(a.width) || 0, Number(a.bandwidth) || 0];
      const bb = [Number(b.height) || 0, Number(b.width) || 0, Number(b.bandwidth) || 0];
      for (let i = 0; i < aa.length; i += 1) {
        if (aa[i] !== bb[i]) return bb[i] - aa[i];
      }
      return 0;
    });
    return videos.flatMap((item) => {
      const urls = [item?.baseUrl || item?.base_url || item?.url];
      const backups = item?.backupUrl || item?.backup_url || item?.backupUrls || item?.backup_urls;
      if (Array.isArray(backups)) urls.push(...backups);
      return dedupeUrls(urls);
    });
  }

  async function bilibiliProgressive(view) {
    const id = view?.bvid || bilibiliVideoId();
    const cid = view?.cid;
    if (!id || !cid) return null;
    try {
      const params = new URLSearchParams({
        [id.toLowerCase().startsWith("bv") ? "bvid" : "avid"]: id.replace(/^av/i, ""),
        cid: String(cid),
        qn: "80",
        fnver: "0",
        fnval: "1",
        fourk: "1",
        high_quality: "1",
        platform: "pc",
        try_look: "1"
      });
      const response = await fetch(`https://api.bilibili.com/x/player/playurl?${params.toString()}`, {
        credentials: "include",
        cache: "no-store",
        signal:
          typeof AbortSignal.timeout === "function"
            ? AbortSignal.timeout(12000)
            : undefined
      });
      if (!response.ok) return null;
      const payload = await response.json();
      const urls = bilibiliDirectUrls(payload);
      if (urls.length) return { urls, payload };
      if (Number(payload?.code) === -101) return { needLogin: true, payload };
      return { urls: [], payload };
    } catch (e) {
      return null;
    }
  }

  async function collectBilibili() {
    await waitFor(() => bilibiliState()?.videoData || window.__playinfo__ || meta("og:title"), 15000);
    const id = bilibiliVideoId();
    if (!id) throw new Error("没找到这个 Bilibili 视频的 id");
    let view = bilibiliViewFromState(id);
    const stateMatched = !!view;
    if (!view) view = await bilibiliViewFromApi(id);
    if (!view) {
      const pageText = String(document.body?.innerText || "");
      if (/视频不存在|稿件不可见|已删除|404/.test(pageText)) {
        throw new Error("这个 Bilibili 视频不存在、已删除或不可见");
      }
      return { needLogin: true, error: "没有读到 Bilibili 视频信息，请先登录后再试" };
    }

    // __playinfo__ 是页面全局；SPA 切到另一个视频后可能还是上一个视频的流
    const playinfo = stateMatched ? window.__playinfo__ : null;
    let direct = bilibiliDirectUrls(playinfo);
    let progressive = null;
    if (!direct.length) {
      progressive = await bilibiliProgressive(view);
      direct = progressive?.urls || [];
    }
    let videoUrls = direct;
    let videoNote = "";
    if (!videoUrls.length) {
      videoUrls = bilibiliDashUrls(playinfo);
      if (videoUrls.length) {
        videoNote = "Bilibili 只返回了音视频分离的 DASH 流，扩展无法合并，ZIP 中的视频可能是无声画面";
      }
    }
    if (!videoUrls.length && progressive?.needLogin) {
      return { needLogin: true, error: "Bilibili 要求登录后才能获取视频地址" };
    }
    if (!videoUrls.length) {
      const pageText = String(document.body?.innerText || "");
      if (/登录|log in|sign in/i.test(pageText)) {
        return { needLogin: true, error: "这个 Bilibili 视频需要先登录后才能观看" };
      }
      throw new Error("没有读到 Bilibili 视频地址，可能需要登录或账号没有观看权限");
    }

    const owner = view.owner || {};
    const body = pickText(view.desc, meta("og:description"));
    const title = pickText(view.title, meta("og:title"), "Bilibili 视频");
    const poster = abs(view.pic || meta("og:image"));
    const notes = videoNote ? [videoNote] : [];

    return {
      kind: "video",
      title,
      author: owner.name || "",
      authorUrl: owner.mid ? `https://space.bilibili.com/${owner.mid}` : "",
      publishedAt: isoTime(view.pubdate || ""),
      text: body,
      markdown: escapeLeadingHash(body),
      images: [],
      videos: [
        {
          url: videoUrls[0],
          fallbacks: videoUrls.slice(1),
          kind: "video",
          poster,
          note: videoNote
        }
      ],
      notes,
      loggedOut: false
    };
  }

  /* ------------------------------------------------------------------ */
  /* 通用网页                                                            */
  /* ------------------------------------------------------------------ */

  function collectGeneric() {
    const title = meta("og:title") || textOf("h1") || document.title;
    const root =
      $("article") ||
      $("main") ||
      $('[role="main"]') ||
      (() => {
        // 选正文段落最多的容器
        let best = null;
        let bestLen = 0;
        $$("div,section").forEach((el) => {
          const len = $$("p", el).reduce((sum, p) => sum + (p.innerText || "").length, 0);
          if (len > bestLen) {
            bestLen = len;
            best = el;
          }
        });
        return best || document.body;
      })();

    const markdown = cleanMarkdown(blockMd(root));
    const images = mdImages(markdown).map((img) => ({ url: img.url, alt: img.alt }));
    return {
      kind: "article",
      title,
      author: meta("author") || meta("og:site_name") || hostOf(location.href),
      authorUrl: location.origin,
      publishedAt: meta("article:published_time") || "",
      text: textFromMarkdown(markdown),
      markdown,
      videos: [],
      extras: { images }
    };
  }

  /* ------------------------------------------------------------------ */
  /* 收尾                                                                */
  /* ------------------------------------------------------------------ */

  function normalize(data, platform, url) {
    if (data && data.needLogin) {
      return {
        ok: false,
        platform,
        needLogin: true,
        error: String(data.error || "这个页面需要先登录，登录后再下载")
      };
    }
    const markdown = cleanMarkdown(data.markdown || "");
    // 最后一道防线：markdown/extras 里的头像、表情、二维码、图标不要进入下载列表
    let images = mdImages(markdown).filter((img) => img.url && !isJunkImage(img.url, 0));
    if (!images.length && data.extras && Array.isArray(data.extras.images)) {
      images = data.extras.images.filter(
        (img) => img && img.url && !isJunkImage(img.url, img.w || img.width || 0)
      );
    }
    // 图文类：markdown 里只有图，正文从 text 补
    const text = String(data.text || textFromMarkdown(markdown)).trim();

    const hasVideo = (data.videos || []).some((video) => video && (video.url || video.poster));
    if (!markdown && !text && !images.length && !hasVideo) {
      return {
        ok: false,
        platform,
        needLogin: !!data.loggedOut,
        error: data.loggedOut
          ? "这个平台上没有读到内容，可能需要在浏览器里先登录"
          : "没有在这个页面里读到正文"
      };
    }

    const imagesOut = images.map((img, i) => ({
      url: img.url,
      alt: img.alt || "",
      order: i
    }));

    return {
      ok: true,
      platform,
      kind: data.kind || "article",
      url: url.split("#")[0],
      canonicalUrl: abs(meta("og:url")) || url.split("#")[0],
      title: String(data.title || "").trim() || text.slice(0, 40) || "未命名采集",
      author: String(data.author || "").trim(),
      authorUrl: data.authorUrl || "",
      publishedAt: data.publishedAt || "",
      text,
      markdown,
      images: imagesOut,
      videos: (data.videos || []).filter((v) => v && (v.url || v.poster)),
      extras: data.extras || {},
      notes: Array.isArray(data.notes) ? data.notes.map(String).filter(Boolean) : [],
      loggedOut: !!data.loggedOut,
      collectedAt: Date.now(),
      collector: VERSION
    };
  }
})();
