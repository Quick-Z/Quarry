/** Quarry 采集器 — 最小 zip 打包（store，不压缩） */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crcUpdate(crc, bytes) {
  let c = crc;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return c;
}

function crc32(bytes) {
  return (crcUpdate(0xffffffff, bytes) ^ 0xffffffff) >>> 0;
}

/** 边读边算 CRC：大视频不整块读进内存，只过一遍流（R7） */
async function crc32OfBlob(blob) {
  if (!blob.size) return 0;
  if (typeof blob.stream !== "function") return crc32(new Uint8Array(await blob.arrayBuffer()));
  const reader = blob.stream().getReader();
  let crc = 0xffffffff;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    crc = crcUpdate(crc, value);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** store 方式、不用 zip64 时的硬上限：偏移和大小都是 uint32 */
export const ZIP32_MAX_BYTES = 0xffffffff;

function dosTime(date) {
  const d = date instanceof Date ? date : new Date();
  const time = ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((d.getSeconds() / 2) & 31);
  const day = (((d.getFullYear() - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31);
  return { time, day };
}

function safeName(name) {
  return String(name || "file")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\.\.+/g, ".")
    .slice(0, 180);
}

const encoder = new TextEncoder();

function zipTooLarge(limit) {
  const gb = (limit / 1024 / 1024 / 1024).toFixed(1);
  const err = new Error(`内容太多，一个 zip 装不下（上限约 ${gb}GB）`);
  err.code = "ZIP_TOO_LARGE";
  return err;
}

/**
 * 打一个 store（不压缩）的 zip。
 *
 * Blob 条目只流式算一遍 CRC、不复制字节：最终的 zip 由「文件头 + 原 Blob 引用」拼成，
 * 浏览器下载时才去读这些 Blob，几百 MB 的视频不会在内存里多占一份（R7）。
 * 条目超过 65535 个时补写 zip64 结尾记录（只扩条目数；单条和总大小仍不超过 4GB）。
 *
 * @param {Array<{name: string, blob?: Blob, data?: Uint8Array|string}>} entries
 * @param {{ onProgress?: (done: number, total: number) => void, maxBytes?: number }} [opts]
 * @returns {Promise<Blob>}
 */
export async function makeZip(entries, opts = {}) {
  const onProgress = typeof opts.onProgress === "function" ? opts.onProgress : null;
  const maxBytes = Math.min(Number(opts.maxBytes) || ZIP32_MAX_BYTES, ZIP32_MAX_BYTES);
  const files = (entries || []).filter((entry) => entry && entry.name);

  const { time, day } = dosTime(new Date());
  // 片段每攒一批就收成一个 Blob，免得最后一次拼几十万个片段
  const chunks = [];
  let pending = [];
  const flush = () => {
    if (pending.length) chunks.push(new Blob(pending));
    pending = [];
  };
  const central = [];
  let offset = 0;
  let count = 0;

  for (const entry of files) {
    let body;
    let size;
    let crc;
    if (entry.blob) {
      body = entry.blob;
      size = entry.blob.size || 0;
      crc = await crc32OfBlob(entry.blob);
    } else {
      body =
        entry.data instanceof Uint8Array ? entry.data : encoder.encode(String(entry.data == null ? "" : entry.data));
      size = body.length;
      crc = crc32(body);
    }
    const file = { name: safeName(entry.name), crc, size };
    const nameBytes = encoder.encode(file.name);
    if (offset + 30 + nameBytes.length + size > maxBytes) throw zipTooLarge(maxBytes);
    const header = new Uint8Array(30 + nameBytes.length);
    const view = new DataView(header.buffer);
    view.setUint32(0, 0x04034b50, true);
    view.setUint16(4, 20, true);
    view.setUint16(6, 0x0800, true); // UTF-8
    view.setUint16(8, 0, true); // store
    view.setUint16(10, time, true);
    view.setUint16(12, day, true);
    view.setUint32(14, file.crc, true);
    view.setUint32(18, file.size, true);
    view.setUint32(22, file.size, true);
    view.setUint16(26, nameBytes.length, true);
    view.setUint16(28, 0, true);
    header.set(nameBytes, 30);

    pending.push(header, body);
    if (pending.length >= 512) flush();

    const cd = new Uint8Array(46 + nameBytes.length);
    const cdv = new DataView(cd.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(4, 20, true);
    cdv.setUint16(6, 20, true);
    cdv.setUint16(8, 0x0800, true);
    cdv.setUint16(10, 0, true);
    cdv.setUint16(12, time, true);
    cdv.setUint16(14, day, true);
    cdv.setUint32(16, file.crc, true);
    cdv.setUint32(20, file.size, true);
    cdv.setUint32(24, file.size, true);
    cdv.setUint16(28, nameBytes.length, true);
    cdv.setUint16(30, 0, true);
    cdv.setUint16(32, 0, true);
    cdv.setUint16(34, 0, true);
    cdv.setUint16(36, 0, true);
    cdv.setUint32(38, 0, true);
    cdv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    central.push(cd);

    offset += header.length + file.size;
    count += 1;
    if (onProgress) onProgress(count, files.length);
  }
  flush();

  const cdSize = central.reduce((sum, item) => sum + item.length, 0);
  if (offset + cdSize + 98 > ZIP32_MAX_BYTES) throw zipTooLarge(maxBytes);

  const tail = [];
  const zip64 = count > 0xffff;
  if (zip64) {
    // zip64 end of central directory record + locator：只为了写下超过 65535 的条目数
    const rec = new Uint8Array(56);
    const rv = new DataView(rec.buffer);
    rv.setUint32(0, 0x06064b50, true);
    rv.setBigUint64(4, 44n, true);
    rv.setUint16(12, 45, true);
    rv.setUint16(14, 45, true);
    rv.setUint32(16, 0, true);
    rv.setUint32(20, 0, true);
    rv.setBigUint64(24, BigInt(count), true);
    rv.setBigUint64(32, BigInt(count), true);
    rv.setBigUint64(40, BigInt(cdSize), true);
    rv.setBigUint64(48, BigInt(offset), true);
    const loc = new Uint8Array(20);
    const lv = new DataView(loc.buffer);
    lv.setUint32(0, 0x07064b50, true);
    lv.setUint32(4, 0, true);
    lv.setBigUint64(8, BigInt(offset + cdSize), true);
    lv.setUint32(16, 1, true);
    tail.push(rec, loc);
  }

  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, zip64 ? 0xffff : count, true);
  ev.setUint16(10, zip64 ? 0xffff : count, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  return new Blob([...chunks, ...central, ...tail, end], { type: "application/zip" });
}
