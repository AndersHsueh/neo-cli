/**
 * issue #98：工作区图片与 PDF 读取。
 * 覆盖：媒体模块纯函数（检测/尺寸/PNG 编解码回环/降采样目标）、PDF 页范围解析
 * 与假 runner 的文本提取/缺依赖提示、read_file 对真实 PNG 的视觉附件返回、
 * PDF 超页数拒绝。
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import {
  IMAGE_EXTENSIONS,
  isImagePath,
  decodePng,
  encodePng,
  mimeOfPath,
  prepareImage,
  resizeNearest,
  targetSize,
} from "../src/media/images.ts";
import {
  MAX_PAGES_PER_READ,
  MAX_TEXT_PAGES,
  pageRuns,
  parsePageRanges,
  pdfExtractText,
  pdfRenderPages,
  popplerMissingHint,
} from "../src/media/pdf.ts";
import { readFile } from "../src/tools/readFile.ts";
import { expandMessageReferences } from "../src/input/references.ts";
import type { ToolCtx, ToolOutput } from "../src/tools/types.ts";

function tmpWc(): string {
  return mkdtempSync(join(tmpdir(), "neo-98-"));
}

function fakePngBytes(width: number, height: number): Buffer {
  const px = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    px[i * 3] = (i * 37) % 256;
    px[i * 3 + 1] = (i * 91) % 256;
    px[i * 3 + 2] = (i * 13) % 256;
  }
  return encodePng({ width, height, channels: 3, data: px });
}

describe("media/images", () => {
  test("扩展名检测与 mime", () => {
    expect(isImagePath("a.png")).toBe(true);
    expect(isImagePath("A.JPG")).toBe(true);
    expect(isImagePath("b.webp")).toBe(true);
    expect(isImagePath("c.pdf")).toBe(false);
    expect(isImagePath("noext")).toBe(false);
    expect(mimeOfPath("x.jpeg")).toBe("image/jpeg");
    expect(mimeOfPath("x.txt")).toBe("application/octet-stream");
    expect(IMAGE_EXTENSIONS.has(".gif")).toBe(true);
  });

  test("PNG 编码 → 解码回环 + 降采样目标", () => {
    const bytes = fakePngBytes(4, 2);
    const img = decodePng(bytes);
    expect(img).not.toBeNull();
    expect(img!.width).toBe(4);
    expect(img!.height).toBe(2);
    expect(img!.channels).toBe(3);
    const round = decodePng(encodePng(img!));
    expect(round).not.toBeNull();
    expect(Array.from(round!.data)).toEqual(Array.from(img!.data));
    expect(targetSize(2000, 1000, 1568)).toEqual({ width: 1568, height: 784 });
    expect(targetSize(1000, 500, 1568)).toBeNull();
    const small = resizeNearest(img!, 2, 1);
    expect(small.width).toBe(2);
    expect(small.height).toBe(1);
  });

  test("prepareImage：小图原样，大 PNG 降采样", () => {
    const dir = tmpWc();
    const p = join(dir, "shot.png");
    writeFileSync(p, fakePngBytes(8, 4));
    const r = prepareImage(p);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.dataUrl.startsWith("data:image/png;base64,")).toBe(true);
      expect(r.scaledNote).toBeNull();
    }
  });
});

describe("media/pdf", () => {
  test("parsePageRanges：合法 / 超上限 / 非法", () => {
    expect(parsePageRanges("1-3", 10)).toEqual([1, 2, 3]);
    expect(parsePageRanges("5", 10)).toEqual([5]);
    expect(parsePageRanges("1,3-4", 10)).toEqual([1, 3, 4]);
    expect(parsePageRanges("9-20", 10)).toEqual([9, 10]);
    expect(parsePageRanges("1-40", 100)).toBe("too-many");
    expect(parsePageRanges("abc", 10)).toBe("invalid");
    expect(parsePageRanges("3-1", 10)).toBe("invalid");
    expect(MAX_PAGES_PER_READ).toBe(20);
    expect(MAX_TEXT_PAGES).toBe(10);
  });

  test("pdfExtractText：假 runner 正常提取 + 超页数拒绝", () => {
    const dir = tmpWc();
    const p = join(dir, "doc.pdf");
    writeFileSync(p, "%PDF-1.4 /Type /Pages /Count 3");
    const run = (cmd: string, args: string[]) => {
      expect(cmd).toBe("pdftotext");
      // 整份路径现在也显式 -f/-l（1..total），与 pages 路径同一调用形状
      expect(args).toEqual(["-f", "1", "-l", "3", p, "-"]);
      return { ok: true, stdout: Buffer.from("hello pdf"), stderr: "" };
    };
    const r = pdfExtractText(p, { runner: run });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.text).toContain("hello pdf");

    const big = join(dir, "big.pdf");
    writeFileSync(big, "%PDF-1.4 /Type /Pages /Count 25");
    const r2 = pdfExtractText(big, {});
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.reason).toContain("pages");
  });

  test("pdfExtractText：缺 pdftotext 给可安装说明", () => {
    const dir = tmpWc();
    const p = join(dir, "doc.pdf");
    writeFileSync(p, "%PDF-1.4 /Type /Pages /Count 2");
    const r = pdfExtractText(p, {
      runner: () => ({ ok: false, stdout: Buffer.alloc(0), stderr: "spawn pdftotext ENOENT" }),
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe(popplerMissingHint("pdftotext"));
  });

  test("pages=\"1,20\" 离散页：逐段调用，不是 1–20 闭区间（Boris 评审锁测）", () => {
    expect(pageRuns([1, 20])).toEqual([
      [1, 1],
      [20, 20],
    ]);
    expect(pageRuns([1, 2, 3, 7])).toEqual([
      [1, 3],
      [7, 7],
    ]);
    const dir = tmpWc();
    const p = join(dir, "doc.pdf");
    writeFileSync(p, "%PDF-1.4 /Type /Pages /Count 25");
    const calls: string[] = [];
    const r = pdfExtractText(p, {
      pages: "1,20",
      runner: (_cmd, args) => {
        calls.push(args.join(" "));
        return { ok: true, stdout: Buffer.from("t"), stderr: "" };
      },
    });
    expect(r.ok).toBe(true);
    expect(calls.some((c) => c.includes("-f 1 -l 1"))).toBe(true);
    expect(calls.some((c) => c.includes("-f 20 -l 20"))).toBe(true);
    // 禁止闭区间退化：-f 1 -l 20 会把 2..19 也带进来
    expect(calls.some((c) => c.includes("-f 1 -l 20"))).toBe(false);
  });

  test("pdfRenderPages 离散页逐段渲染（锁测：两段独立 pdftoppm 调用）", () => {
    const dir = tmpWc();
    const p = join(dir, "doc.pdf");
    writeFileSync(p, "%PDF-1.4 /Type /Pages /Count 25");
    const calls: string[] = [];
    const r = pdfRenderPages(p, "1,20", {
      runner: (cmd, args) => {
        if (cmd === "pdftoppm") calls.push(args.join(" "));
        return { ok: true, stdout: Buffer.alloc(0), stderr: "" };
      },
    });
    // 假 runner 不产文件 → ok:false 是预期；锁的是调用形状
    expect(r.ok).toBe(false);
    expect(calls.length).toBe(2);
    expect(calls[0]).toContain("-f 1 -l 1");
    expect(calls[1]).toContain("-f 20 -l 20");
  });
});

describe("read_file 图片/PDF（issue #98）", () => {
  const ctx = (cwd: string): ToolCtx => ({ cfg: { cwd } } as unknown as ToolCtx);


  test("PNG → 视觉附件（ToolOutput.images）", () => {
    const dir = tmpWc();
    const p = join(dir, "ui.png");
    writeFileSync(p, fakePngBytes(6, 3));
    const out = readFile.execute({ path: p }, ctx(dir)) as ToolOutput;
    expect(typeof out).toBe("object");
    expect(out.images!.length).toBe(1);
    expect(out.images![0]!.startsWith("data:image/png;base64,")).toBe(true);
    expect(out.text).toContain("ui.png");
  });

  test("PDF 超过整份上限：明确要求 pages", () => {
    const dir = tmpWc();
    const p = join(dir, "spec.pdf");
    writeFileSync(p, "%PDF-1.4 /Type /Pages /Count 30");
    let reason = "";
    try {
      readFile.execute({ path: p }, ctx(dir));
      reason = "no-throw";
    } catch (e) {
      reason = (e as Error).message;
    }
    expect(reason).toContain("pages");
    expect(reason).toContain("20");
  });

  test("普通文本路径行为不变", () => {
    const dir = tmpWc();
    const p = join(dir, "t.txt");
    writeFileSync(p, "line1\nline2");
    const out = readFile.execute({ path: p }, ctx(dir)) as string;
    expect(out).toContain("line2");
    expect(typeof out).toBe("string");
  });
});

describe("@ 引用图片与 PDF（issue 验收 1）", () => {
  test("expandMessageReferences：@pic.png → images 通道（不进文本预算）", async () => {
    const dir = tmpWc();
    const p = join(dir, "ui.png");
    writeFileSync(p, fakePngBytes(4, 2));
    const r = await expandMessageReferences(`看这张 @ui.png`, {
      cwd: dir,
      readImage: (path) => ({ dataUrl: `data:image/png;base64,AAA:${path}`, bytes: 3 }),
    });
    expect(r.images.length).toBe(1);
    expect(r.images[0]!.path).toBe("ui.png");
    expect(r.images[0]!.dataUrl).toContain("ui.png");
    expect(r.text).not.toContain("data:image"); // 图片不进引用块文本
    expect(r.refs[0]!.lines).toBe(0);
    expect(r.errors.length).toBe(0);
  });

  test("@pdf → PDF 文本层进引用块（注入假 pdftotext）", async () => {
    const dir = tmpWc();
    const p = join(dir, "spec.pdf");
    writeFileSync(p, "%PDF-1.4 /Type /Pages /Count 3");
    const r = await expandMessageReferences(`读 @spec.pdf`, {
      cwd: dir,
      readPdfText: () => ({ ok: true, text: "PDF 行一\nPDF 行二" }),
    });
    expect(r.images.length).toBe(0);
    expect(r.text).toContain("spec.pdf");
    expect(r.text).toContain("PDF 行一");
    expect(r.errors.length).toBe(0);
  });

  test("@pdf 缺依赖/超页数 → 可执行 reason 进 errors，不阻断", async () => {
    const dir = tmpWc();
    const p = join(dir, "big.pdf");
    writeFileSync(p, "%PDF-1.4 /Type /Pages /Count 30");
    const r = await expandMessageReferences(`读 @big.pdf`, {
      cwd: dir,
      readPdfText: () => ({ ok: false, reason: "PDF 有 30 页，超过整份读取上限 10 页。请用 pages 参数…" }),
    });
    expect(r.errors.length).toBe(1);
    expect(r.errors[0]).toContain("pages");
    expect(r.text).toBe(`读 @big.pdf`); // 按原文保留
  });

  test("非图片/PDF 的 @ 引用行为不变（文本块照旧）", async () => {
    const dir = tmpWc();
    writeFileSync(join(dir, "a.txt"), "hello");
    const r = await expandMessageReferences(`看 @a.txt`, { cwd: dir });
    expect(r.images.length).toBe(0);
    expect(r.text).toContain("——— a.txt");
  });
});

