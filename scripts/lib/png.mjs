/**
 * 零依赖 PNG 解码/编码，只覆盖截图比对需要的那一小块：
 * 8bit、非隔行、颜色类型 0/2/4/6（灰/RGB/灰A/RGBA），
 * 也就是 Chromium headless --screenshot 实际会给出的格式。
 *
 * 为什么不装 pngjs：这条仓库的依赖表已经很长，视觉回归只需要
 * 「读两张图、数不同像素、把差异画红」三件事，node:zlib 足够。
 */
import { deflateSync, inflateSync } from "node:zlib";

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CHANNELS = { 0: 1, 2: 3, 4: 2, 6: 4 };

/** PAETH 预测器，PNG filter 4。 */
const paeth = (a, b, c) => {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

export function decodePng(buf) {
  if (!buf.subarray(0, 8).equals(SIGNATURE)) throw new Error("不是 PNG");
  let off = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      if (data[12] !== 0) throw new Error("不支持隔行 PNG（interlace=" + data[12] + "）");
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    off += 12 + len;
  }
  if (bitDepth !== 8) throw new Error("只支持 8bit PNG，实际 " + bitDepth);
  const channels = CHANNELS[colorType];
  if (!channels) throw new Error("不支持的颜色类型 " + colorType);

  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const data = Buffer.alloc(height * stride);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const base = y * (stride + 1);
    const filter = raw[base];
    const cur = data.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? cur[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let v = raw[base + 1 + x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) v += paeth(a, b, c);
      else if (filter !== 0) throw new Error("未知 filter " + filter);
      cur[x] = v & 0xff;
    }
    prev = cur;
  }
  return { width, height, channels, data };
}

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

const crc32 = (buf) => {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
};

const chunk = (type, data) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
};

/** 只写 RGBA8，够画差异图。 */
export function encodePng({ width, height, data }) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    SIGNATURE,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 6 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * 逐像素比两张图。通道差 <= tolerance 视为相同（抗锯齿与亚像素抖动会带来 1–2 的抖动）。
 * 返回差异率、差异像素数，以及一张把差异画红的 RGBA 图（给人看哪里变了）。
 */
export function diffPng(a, b, tolerance = 2) {
  if (a.width !== b.width || a.height !== b.height) {
    return { sizeMismatch: true, a: a.width + "×" + a.height, b: b.width + "×" + b.height };
  }
  const out = Buffer.alloc(a.width * a.height * 4);
  const ca = a.channels, cb = b.channels;
  let diff = 0;
  for (let i = 0, p = 0; p < a.width * a.height; p++, i += 4) {
    const ar = a.data[p * ca], ag = a.data[p * ca + 1], ab = a.data[p * ca + 2];
    const br = b.data[p * cb], bg = b.data[p * cb + 1], bb = b.data[p * cb + 2];
    const changed = Math.abs(ar - br) > tolerance || Math.abs(ag - bg) > tolerance || Math.abs(ab - bb) > tolerance;
    if (changed) {
      diff++;
      out[i] = 255; out[i + 1] = 60; out[i + 2] = 60; out[i + 3] = 255;
    } else {
      // 没变的部分压成浅灰，差异像素才跳出来。
      const g = (ar * 0.3 + ag * 0.6 + ab * 0.1) * 0.35 + 160;
      out[i] = g; out[i + 1] = g; out[i + 2] = g; out[i + 3] = 255;
    }
  }
  return {
    sizeMismatch: false,
    width: b.width,
    height: b.height,
    diffPixels: diff,
    totalPixels: a.width * a.height,
    rate: diff / (a.width * a.height),
    diffImage: { width: b.width, height: b.height, data: out },
  };
}
