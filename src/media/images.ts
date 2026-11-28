/**
 * media/images.ts —— 工作区图片的检测与视觉附件构造（GitHub issue #98）。
 *
 * 目标：工作区里已经存在的 PNG / JPEG / GIF / WebP 能作为视觉内容进入对话，
 * 而不是被当 UTF-8 文本读成乱码。与 Ctrl+V 贴图共用同一条 image_url 通道
 * （PRD docs/paste-enhancement-prd[done].md §5.5），Anthropic 协议侧由
 * vendor compat 把 data URL 转成 base64 image block。
 *
 * 缩放：过大的图先降采样再发送（issue 验收 1/3）。缩放是**纯 TS** 实现：
 * 只支持 PNG（行过滤 + 抽样），JPEG/GIF/WebP 不支持时原样返回并保留原因 ——
 * neo 不引入原生图像依赖（口径同 #29/#35：不引 pty/tree-sitter 这类原生包），
 * 无损路径（文件 ≤ 上限）覆盖绝大多数截图场景。
 *
 * 本模块零模块级可变状态，全部纯函数。
 */
import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";

/** 支持视觉读取的图片扩展名（issue 验收 1：至少 PNG/JPEG，含 GIF/WebP）。 */
export const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

/** 扩展名 → data URL media type（jpg/jpeg 同型）。 */
const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

/** 图片字节上限：超过则尝试缩放（PNG），不能缩放时拒绝并说明。 */
export const MAX_IMAGE_BYTES = 5_000_000;

/** 缩放后仍超上限时的兜底上限（在此之上直接拒绝，避免撑爆上下文）。 */
export const MAX_IMAGE_BYTES_HARD = 8_000_000;

/** 判断路径是否按扩展名属于可视觉读取的图片。 */
export function isImagePath(path: string): boolean {
  const dot = path.lastIndexOf(".");
  if (dot === -1) return false;
  return IMAGE_EXTENSIONS.has(path.slice(dot).toLowerCase());
}

/** 图片的 data URL（data:<mime>;base64,…）。 */
export function imageDataUrl(path: string): string {
  const dot = path.lastIndexOf(".");
  const mime = MIME_BY_EXT[dot === -1 ? "" : path.slice(dot).toLowerCase()] ?? "application/octet-stream";
  const data = readFileSync(path);
  return `data:${mime};base64,${data.toString("base64")}`;
}

/**
 * PNG 尺寸探测：只读前 33 字节（8 签名 + IHDR 长度/类型 + 13 数据 + CRC）。
 * 非标准 PNG（缺 IHDR / 截断）返回 null，调用方按「未知尺寸」处理。
 */
export function pngSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 33) return null;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buf.subarray(0, 8).equals(sig)) return null;
  // IHDR 必须是第一个 chunk：长度 13 + "IHDR"
  if (buf.readUInt32BE(8) !== 13) return null;
  if (buf.toString("latin1", 12, 16) !== "IHDR") return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width === 0 || height === 0) return null;
  return { width, height };
}

/** JPEG 尺寸探测：扫 SOF0-SOF15 段（不含 DHT/DAC/JPG 的 0xC4/0xC8/0xCC）。 */
export function jpegSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let off = 2;
  while (off + 9 <= buf.length) {
    if (buf[off] !== 0xff) return null; // 段不对齐，放弃
    const marker = buf[off + 1]!;
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd9)) {
      off += 2; // 独立标记无长度
      continue;
    }
    const len = buf.readUInt16BE(off + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (off + 9 > buf.length) return null;
      const height = buf.readUInt16BE(off + 5);
      const width = buf.readUInt16BE(off + 7);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    off += 2 + len;
  }
  return null;
}

/** GIF 尺寸探测：逻辑屏幕描述符（LE16 宽高，偏移 6）。 */
export function gifSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 10) return null;
  const head = buf.toString("latin1", 0, 6);
  if (head !== "GIF87a" && head !== "GIF89a") return null;
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  return width > 0 && height > 0 ? { width, height } : null;
}

/** WebP 尺寸探测：RIFF 容器 + VP8/VP8L/VP8X 三种子块。 */
export function webpSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 30) return null;
  if (buf.toString("latin1", 0, 4) !== "RIFF" || buf.toString("latin1", 8, 12) !== "WEBP") return null;
  const fourcc = buf.toString("latin1", 12, 16);
  if (fourcc === "VP8 ") {
    // 有损：关键帧头从 chunk data 偏移 20 起算（data 起点在 20），尺寸在 +6/+8（LE14 位）
    if (buf.length < 30) return null;
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (fourcc === "VP8L") {
    // 无损：20 起 4 字节 packed：14 位宽-1 / 14 位高-1
    const b = buf.readUInt32LE(21);
    const width = (b & 0x3fff) + 1;
    const height = ((b >> 14) & 0x3fff) + 1;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (fourcc === "VP8X") {
    // 扩展：24 起宽高各 LE24（-1）
    const width = buf.readUIntLE(24, 3) + 1;
    const height = buf.readUIntLE(27, 3) + 1;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

/** 按扩展名/魔数探测图片尺寸；解析不了返回 null（不猜）。 */
export function imageSize(path: string, mime?: string): { width: number; height: number } | null {
  let buf: Buffer;
  try {
    buf = readFileSync(path);
  } catch {
    return null;
  }
  return imageSizeOfBuffer(buf, mime);
}

/** 同 imageSize，但对已有字节操作（发送路径避免二次读盘）。 */
export function imageSizeOfBuffer(buf: Buffer, mime?: string): { width: number; height: number } | null {
  const byMagic = ((): { width: number; height: number } | null => {
    if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50) return pngSize(buf);
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8) return jpegSize(buf);
    if (buf.length >= 6 && buf.toString("latin1", 0, 3) === "GIF") return gifSize(buf);
    if (buf.length >= 12 && buf.toString("latin1", 0, 4) === "RIFF") return webpSize(buf);
    return null;
  })();
  if (byMagic) return byMagic;
  // 魔数不认识但扩展名明确：至少能说「格式支持但解析失败」的只有这四种，不猜尺寸。
  return mime === "image/png" ? pngSize(buf) : null;
}

/* ------------------------------------------------------------------ */
/* PNG 降采样（纯 TS，无原生依赖）                                       */
/* ------------------------------------------------------------------ */

interface PngImage {
  width: number;
  height: number;
  /** 每像素通道数（解码后统一转成 RGB 或 RGBA）。 */
  channels: 3 | 4;
  /** 行序展开的像素，长度 = width*height*channels。 */
  data: Uint8Array;
}

/** CRC32（PNG chunk 校验用）。 */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]!) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** zlib stored block：无压缩 deflate 块 + adler32（本地重编码用，样本已比原图小）。 */
function zlibStore(data: Uint8Array): Buffer {
  const maxBlock = 65535;
  const nBlocks = Math.max(1, Math.ceil(data.length / maxBlock));
  const out = Buffer.alloc(2 + data.length + nBlocks * 5 + 4);
  let off = 0;
  off = out.writeUInt8(0x78, off);
  off = out.writeUInt8(0x01, off);
  let src = 0;
  for (let i = 0; i < nBlocks; i++) {
    const n = Math.min(maxBlock, data.length - src);
    const last = i === nBlocks - 1 ? 1 : 0;
    off = out.writeUInt8(last, off);
    off = out.writeUInt16LE(n, off);
    off = out.writeUInt16LE(n ^ 0xffff, off);
    Buffer.from(data.buffer, data.byteOffset + src, n).copy(out, off);
    off += n;
    src += n;
  }
  out.writeUInt32BE(adler32(data), off);
  return out.subarray(0, off + 4);
}

/** PAETH 预测器（PNG 规范）。 */
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/**
 * 解码 PNG 为未过滤像素。支持 8-bit 深度、color type 0/2/3/4/6（即全部常规类型）；
 * interlaced（Adam7）不支持 —— 截图/设计稿几乎从不交错，遇到就返回 null 走降级。
 */
export function decodePng(buf: Buffer): PngImage | null {
  const size = pngSize(buf);
  if (!size) return null;
  // IHDR 数据：24..37 = depth(24),color(25),compression(26),filter(27),interlace(28)
  const depth = buf.readUInt8(24);
  const colorType = buf.readUInt8(25);
  const interlace = buf.readUInt8(28);
  if (depth !== 8) return null;
  if (interlace !== 0) return null;
  if (colorType !== 0 && colorType !== 2 && colorType !== 3 && colorType !== 4 && colorType !== 6) return null;

  // 收集 IDAT
  const idat: Buffer[] = [];
  let off = 8;
  let palette: Buffer | null = null;
  let trns: Buffer | null = null;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("latin1", off + 4, off + 8);
    const dataStart = off + 8;
    if (dataStart + len + 4 > buf.length) return null;
    if (type === "IDAT") idat.push(buf.subarray(dataStart, dataStart + len));
    else if (type === "PLTE") palette = buf.subarray(dataStart, dataStart + len);
    else if (type === "tRNS") trns = buf.subarray(dataStart, dataStart + len);
    else if (type === "IEND") break;
    off = dataStart + len + 4;
  }
  if (idat.length === 0) return null;
  if (colorType === 3 && !palette) return null;

  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idat));
  } catch {
    return null;
  }

  const channels = colorType === 3 ? 1 : colorType === 4 || colorType === 6 ? 4 : 3;
  const { width, height } = size;
  const bpp = channels; // 8-bit：每像素字节数 == 通道数
  const stride = width * bpp;

  // 反滤波：PNG 每行前置 1 字节 filter type
  const expected = (stride + 1) * height;
  if (raw.length < expected) return null;
  const out = new Uint8Array(width * height * channels);
  const prev = new Uint8Array(stride);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const ft = raw[pos++]!;
    const line = raw.subarray(pos, pos + stride);
    pos += stride;
    const cur = out.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp]! : 0;
      const b = prev[x]!;
      const c = x >= bpp ? prev[x - bpp]! : 0;
      const v = line[x]!;
      switch (ft) {
        case 0: cur[x] = v; break;
        case 1: cur[x] = (v + a) & 0xff; break;
        case 2: cur[x] = (v + b) & 0xff; break;
        case 3: cur[x] = (v + ((a + b) >> 1)) & 0xff; break;
        case 4: cur[x] = (v + paeth(a, b, c)) & 0xff; break;
        default: return null;
      }
    }
    Buffer.from(cur.buffer, cur.byteOffset, stride).copy(Buffer.from(prev.buffer, prev.byteOffset, stride));
  }

  // 调色板展开成 RGB(A)；灰度展开成 RGB
  if (colorType === 3) {
    const rgb = new Uint8Array(width * height * (trns ? 4 : 3));
    for (let i = 0; i < width * height; i++) {
      const idx = out[i]!;
      if (idx * 3 + 2 >= palette!.length) return null;
      rgb[i * 3] = palette![idx * 3]!;
      rgb[i * 3 + 1] = palette![idx * 3 + 1]!;
      rgb[i * 3 + 2] = palette![idx * 3 + 2]!;
      if (trns) {
        // tRNS 对 color type 3 是 alpha 表（逐调色板项）；缺项不透明
        rgb[i * 3 + 3] = idx < trns.length ? trns[idx]! : 255;
      }
    }
    return { width, height, channels: trns ? 4 : 3, data: rgb };
  }
  if (colorType === 0) {
    const rgb = new Uint8Array(width * height * 3);
    for (let i = 0; i < width * height; i++) {
      const g = out[i]!;
      rgb[i * 3] = g;
      rgb[i * 3 + 1] = g;
      rgb[i * 3 + 2] = g;
    }
    return { width, height, channels: 3, data: rgb };
  }
  return { width, height, channels: channels as 3 | 4, data: out };
}

/** 按目标宽高最近邻抽样（x 轴抽样 + y 轴抽样；质量足以供模型看图）。 */
export function resizeNearest(img: PngImage, tw: number, th: number): PngImage {
  const out = new Uint8Array(tw * th * img.channels);
  for (let y = 0; y < th; y++) {
    const sy = Math.min(img.height - 1, Math.floor((y * img.height) / th));
    for (let x = 0; x < tw; x++) {
      const sx = Math.min(img.width - 1, Math.floor((x * img.width) / tw));
      const s = (sy * img.width + sx) * img.channels;
      const d = (y * tw + x) * img.channels;
      for (let ch = 0; ch < img.channels; ch++) out[d + ch] = img.data[s + ch]!;
    }
  }
  return { width: tw, height: th, channels: img.channels, data: out };
}

/** 像素 → PNG 文件（无压缩 deflate；色彩类型 2/6，filter 0）。 */
export function encodePng(img: PngImage): Buffer {
  const stride = img.width * img.channels;
  const raw = Buffer.alloc((stride + 1) * img.height);
  for (let y = 0; y < img.height; y++) {
    raw[y * (stride + 1)] = 0; // filter none —— 存储块无压缩，行过滤没有收益
    Buffer.from(img.data.buffer, img.data.byteOffset + y * stride, stride).copy(
      raw,
      y * (stride + 1) + 1,
    );
  }
  const idat = zlibStore(raw);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(img.width, 0);
  ihdr.writeUInt32BE(img.height, 4);
  ihdr.writeUInt8(8, 8); // depth
  ihdr.writeUInt8(img.channels === 4 ? 6 : 2, 9); // color type
  ihdr.writeUInt8(0, 10); // compression
  ihdr.writeUInt8(0, 11); // filter
  ihdr.writeUInt8(0, 12); // interlace

  const chunk = (type: string, data: Buffer): Buffer => {
    const c = Buffer.alloc(12 + data.length);
    c.writeUInt32BE(data.length, 0);
    c.write(type, 4, "latin1");
    data.copy(c, 8);
    c.writeUInt32BE(crc32(c, 4, 8 + data.length), 8 + data.length);
    return c;
  };

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** 降采样目标：最长边不超过该值（Claude Code 同量级；模型输入分辨率敏感区之上没收益）。 */
export const MAX_IMAGE_EDGE = 1568;

export interface PreparedImage {
  dataUrl: string;
  bytes: number;
  /** 发生了降采样时说明原因；null = 原样发送。 */
  scaledNote: string | null;
}

/**
 * 工作区图片 → 视觉附件。过大（PNG）先降采样；其它格式过大时如实拒绝。
 * 返回 rejected 时 reason 是给模型看的可执行说明（缩小图片 / 转成 PNG / 贴剪贴板图）。
 */
export function prepareImage(path: string, mime?: string):
  | ({ ok: true } & PreparedImage)
  | { ok: false; reason: string } {
  let data: Buffer;
  try {
    data = readFileSync(path);
  } catch (e) {
    return { ok: false, reason: `图片读取失败：${(e as Error).message}` };
  }
  if (data.length === 0) return { ok: false, reason: "图片是空文件" };

  if (data.length <= MAX_IMAGE_BYTES) {
    // 尺寸解析失败也要发：服务端对合法图片尺寸的容忍度比本地解析器高，别因本地解析不了就拒绝。
    const url = `data:${mime ?? mimeOfPath(path)};base64,${data.toString("base64")}`;
    return { ok: true, dataUrl: url, bytes: data.length, scaledNote: null };
  }

  // 超上限：PNG 尝试降采样
  const img = decodePng(data);
  if (!img) {
    return {
      ok: false,
      reason:
        `图片过大（${data.length} bytes > 上限 ${MAX_IMAGE_BYTES}），且不是 neo 能本地降采样的 PNG。` +
        `可行做法：用工具把图缩小或转成 PNG 后重试，或走剪贴板 Ctrl+V 贴图（同样有大小限制）。`,
    };
  }
  const target = targetSize(img.width, img.height, MAX_IMAGE_EDGE);
  const scaled = target ? resizeNearest(img, target.width, target.height) : img;
  const png = encodePng(scaled);
  if (png.length > MAX_IMAGE_BYTES_HARD) {
    return {
      ok: false,
      reason: `图片缩放后仍过大（${png.length} bytes > ${MAX_IMAGE_BYTES_HARD}），已拒绝发送。请手工缩小后重试。`,
    };
  }
  return {
    ok: true,
    dataUrl: `data:image/png;base64,${png.toString("base64")}`,
    bytes: png.length,
    scaledNote: `已降采样 ${img.width}×${img.height} → ${scaled.width}×${scaled.height}（${data.length} → ${png.length} bytes）`,
  };
}

/** mime 按扩展名；未知扩展返回 octet-stream（调用方一般已经过 isImagePath）。 */
export function mimeOfPath(path: string): string {
  const dot = path.lastIndexOf(".");
  return MIME_BY_EXT[dot === -1 ? "" : path.slice(dot).toLowerCase()] ?? "application/octet-stream";
}

/** 等比缩到最长边 ≤ maxEdge；已达标返回 null（不需要缩）。 */
export function targetSize(
  width: number,
  height: number,
  maxEdge: number,
): { width: number; height: number } | null {
  const long = Math.max(width, height);
  if (long <= maxEdge) return null;
  const ratio = maxEdge / long;
  const tw = Math.max(1, Math.floor(width * ratio));
  const th = Math.max(1, Math.floor(height * ratio));
  return { width: tw, height: th };
}
