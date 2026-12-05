/** Quarry 采集器 — 文本清理与显示格式 */

/**
 * 小红书网页版把话题渲染成 `#话题[话题]#`，采集时还原成标准的 `#话题`。
 * 只处理话题标记和多余空白，不动行尾的双空格。
 */
export function normalizeXhsTags(text) {
  let out = String(text || "");

  if (out.includes("[话题]")) {
    out = out.replace(/#([^#\n]{1,60}?)\[话题\]#/g, (match, name) => `#${name.trim()} `);
    out = out.replace(/([^\s#])\[话题\]#/g, "$1 ");
  }

  out = out.replace(/[ \t]{2,}(?=\S)/g, " ");
  out = out.replace(/#[ \t]+#/g, "# #");
  out = out.replace(/(^|\s)#[ \t]*$/gm, "$1");
  out = out.replace(/\n[ \t]+\n/g, "\n\n");

  return out.replace(/[ \t]+$/, "").trim();
}

function toDate(ts) {
  if (ts == null || ts === "") return null;
  const date = ts instanceof Date ? new Date(ts.getTime()) : new Date(ts);
  return Number.isNaN(date.getTime()) ? null : date;
}

const pad2 = (number) => String(number).padStart(2, "0");

function dayStart(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/**
 * 界面上的时间：今天 13:35 · 昨天 13:35 · 11 月 29 日 · 2025 年 11 月 29 日
 * @param {number|string|Date} ts
 * @param {{ time?: boolean|"always", now?: number|Date }} [opts]
 */
export function formatWhen(ts, { time = true, now = Date.now() } = {}) {
  const date = toDate(ts);
  if (!date) return "";
  const nowDate = toDate(now) || new Date();
  const clock = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const today = dayStart(nowDate);
  const day = dayStart(date);
  const yesterday = dayStart(new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - 1));
  if (day === today) return time ? `今天 ${clock}` : "今天";
  if (day === yesterday) return time ? `昨天 ${clock}` : "昨天";
  const label =
    date.getFullYear() === nowDate.getFullYear()
      ? `${date.getMonth() + 1} 月 ${date.getDate()} 日`
      : `${date.getFullYear()} 年 ${date.getMonth() + 1} 月 ${date.getDate()} 日`;
  return time === "always" ? `${label} ${clock}` : label;
}

const UNTITLED = {
  collect: "未命名素材",
  article: "未命名帖子",
  photo: "未命名图文"
};

/** 没有标题时的兜底名 */
export function untitledLabel(kind = "collect") {
  const key = String(kind || "").toLowerCase();
  if (key === "collect" || key === "record" || key === "material" || key === "clip") return UNTITLED.collect;
  if (key === "photo" || key === "image" || key === "note") return UNTITLED.photo;
  return UNTITLED.article;
}

export function titleOr(title, kind = "collect") {
  const text = String(title == null ? "" : title).trim();
  return text || untitledLabel(kind);
}
