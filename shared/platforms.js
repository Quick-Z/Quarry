/** Quarry 采集器 — 可采集的平台定义（界面与采集器共用一份） */

export const PLATFORMS = {
  wechat: {
    id: "wechat",
    label: "公众号",
    full: "微信公众号",
    tone: { bg: "rgba(7, 193, 96, 0.13)", ink: "#0f7a45", text: "微" },
    hosts: ["mp.weixin.qq.com"]
  },
  xhs: {
    id: "xhs",
    label: "小红书",
    full: "小红书",
    tone: { bg: "rgba(255, 36, 66, 0.11)", ink: "#b3172f", text: "小" },
    hosts: ["www.xiaohongshu.com", "xiaohongshu.com", "xhslink.com", "www.xhslink.com"]
  },
  instagram: {
    id: "instagram",
    label: "Instagram",
    full: "Instagram",
    tone: { bg: "rgba(225, 48, 108, 0.12)", ink: "#a82a58", text: "IG" },
    hosts: ["www.instagram.com", "instagram.com"]
  },
  x: {
    id: "x",
    label: "X",
    full: "X（Twitter）",
    tone: { bg: "rgba(15, 20, 25, 0.08)", ink: "#0f1419", text: "X" },
    hosts: ["x.com", "www.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com"]
  },
  facebook: {
    id: "facebook",
    label: "Facebook",
    full: "Facebook",
    tone: { bg: "rgba(24, 119, 242, 0.12)", ink: "#0f5bbd", text: "f" },
    hosts: ["www.facebook.com", "facebook.com", "m.facebook.com", "web.facebook.com"]
  },
  pinterest: {
    id: "pinterest",
    label: "Pinterest",
    full: "Pinterest",
    tone: { bg: "rgba(230, 0, 35, 0.11)", ink: "#b0001d", text: "P" },
    hosts: ["www.pinterest.com", "pinterest.com", "m.pinterest.com", "pin.it", "www.pin.it"]
  },
  youtube: {
    id: "youtube",
    label: "YouTube",
    full: "YouTube",
    tone: { bg: "rgba(255, 0, 0, 0.1)", ink: "#c4302b", text: "YT" },
    hosts: [
      "www.youtube.com",
      "youtube.com",
      "m.youtube.com",
      "music.youtube.com",
      "youtu.be",
      "www.youtube-nocookie.com",
      "youtube-nocookie.com"
    ]
  },
  tiktok: {
    id: "tiktok",
    label: "TikTok",
    full: "TikTok",
    tone: { bg: "rgba(37, 244, 238, 0.12)", ink: "#111111", text: "TT" },
    hosts: [
      "www.tiktok.com",
      "tiktok.com",
      "m.tiktok.com",
      "vt.tiktok.com",
      "vm.tiktok.com",
      "t.tiktok.com"
    ]
  },
  douyin: {
    id: "douyin",
    label: "抖音",
    full: "抖音",
    tone: { bg: "rgba(23, 23, 23, 0.08)", ink: "#111111", text: "抖" },
    hosts: [
      "www.douyin.com",
      "douyin.com",
      "m.douyin.com",
      "v.douyin.com",
      "www.iesdouyin.com",
      "iesdouyin.com"
    ]
  },
  kuaishou: {
    id: "kuaishou",
    label: "快手",
    full: "快手",
    tone: { bg: "rgba(255, 74, 0, 0.1)", ink: "#c93c00", text: "快" },
    hosts: [
      "www.kuaishou.com",
      "kuaishou.com",
      "m.kuaishou.com",
      "v.kuaishou.com",
      "www.chenzhongtech.com",
      "chenzhongtech.com",
      "m.chenzhongtech.com",
      "www.gifshow.com",
      "gifshow.com",
      "m.gifshow.com"
    ]
  },
  bilibili: {
    id: "bilibili",
    label: "Bilibili",
    full: "哔哩哔哩",
    tone: { bg: "rgba(0, 174, 236, 0.11)", ink: "#007a9e", text: "B" },
    hosts: ["www.bilibili.com", "bilibili.com", "m.bilibili.com", "b23.tv"]
  }
};

export const PLATFORM_LIST = Object.values(PLATFORMS);

/** 分享文案里的链接常常黏着中文标点，截断后再去掉句尾符号 */
function trimUrlTail(url) {
  return String(url || "").replace(/[.,;:!?)\]】》。，、；：！？…"']+$/g, "");
}

/** 从用户粘贴的内容里抠出链接（允许带说明文字或分享口令） */
export function extractUrl(input) {
  const raw = String(input || "").trim();
  if (!raw) return "";
  const hit = raw.match(/https?:\/\/[^\s"'<>（）【】[\]，。；：！？、…]+/i);
  if (hit) return trimUrlTail(hit[0]);
  // 没有协议头时补一个，例如 www.xiaohongshu.com/explore/xxx
  const bare = raw.match(/(?:^|\s)((?:[a-z0-9-]+\.)*(?:weixin\.qq\.com|xiaohongshu\.com|xhslink\.com|instagram\.com|twitter\.com|x\.com|facebook\.com|pinterest\.com|pin\.it|youtube\.com|youtu\.be|youtube-nocookie\.com|tiktok\.com|douyin\.com|iesdouyin\.com|kuaishou\.com|chenzhongtech\.com|gifshow\.com|bilibili\.com|b23\.tv)\/[^\s"'<>（）【】[\]，。；：！？、…]+)/i);
  return bare ? trimUrlTail("https://" + bare[1]) : "";
}

export function platformOf(url) {
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch (e) {
    return null;
  }
  return PLATFORM_LIST.find((p) => p.hosts.some((h) => host === h || host.endsWith("." + h))) || null;
}

export function platformById(id) {
  return PLATFORMS[id] || null;
}
