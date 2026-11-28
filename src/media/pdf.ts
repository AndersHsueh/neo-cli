/**
 * media/pdf.ts —— 工作区 PDF 的读取（GitHub issue #98）。
 *
 * 策略（issue 验收 2）：
 *  - 文本层提取：短文档（≤ MAX_TEXT_PAGES 页）整份提取；更长文档必须给 pages
 *    范围（单次最多 MAX_PAGES_PER_READ 页）。提取用 poppler 的 `pdftotext`。
 *  - 页面渲染：`pages` 模式下用 `pdftoppm -png` 把指定页渲染成图片，
 *    作为视觉附件交给模型（扫描件没有文本层，渲染是唯一能「看见」的路径）。
 *  - 依赖缺失：明确说明需要什么、怎么装（brew install poppler / apt install
 *    poppler-utils），不把二进制塞进文本历史，不假装读成功。
 *
 * 外部命令一律经可注入的 runner（默认 spawnSync），测试用假 runner，不依赖本机装没装 poppler。
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { prepareImage } from "./images.ts";
import { toolTmpDir } from "../runtimeTmp.ts";

/** 整份文本提取的页数上限：超过必须给 pages 范围。 */
export const MAX_TEXT_PAGES = 10;

/** 单次读取的页数上限（pages 范围展开后计）。 */
export const MAX_PAGES_PER_READ = 20;

/** 页渲染分辨率（dpi）。100 dpi 对 A4 约 827×1169，模型可读且字节可控。 */
export const RENDER_DPI = 100;

/** 外部命令执行结果（runner 抽象的最小面）。 */
export interface CmdResult {
  ok: boolean;
  /** stdout 原始字节（文本提取用 utf8 解；渲染路径不用）。 */
  stdout: Buffer;
  stderr: string;
}

export type CmdRunner = (cmd: string, args: string[]) => CmdResult;

/** 默认 runner：spawnSync，返回码非 0 即失败。 */
export const defaultRunner: CmdRunner = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: "buffer" as const });
  return {
    ok: r.status === 0,
    stdout: r.stdout ?? Buffer.alloc(0),
    stderr: (r.stderr ?? Buffer.alloc(0)).toString("utf8"),
  };
};

export function isPdfPath(path: string): boolean {
  return path.toLowerCase().endsWith(".pdf");
}

/**
 * PDF 页数：优先取页面树根的 /Count；取不到就数 /Type /Page 对象（不含 /Pages）。
 * 解析失败返回 null —— 调用方按「未知页数」处理，不猜。
 */
export function pdfPageCount(buf: Buffer): number | null {
  const s = buf.toString("latin1");
  // 1) /Type /Pages ... /Count N：取所有 Count 的最大值近似页面树根
  const counts = [...s.matchAll(/\/Type\s*\/Pages[^>]*?\/Count\s+(\d+)/g)].map((m) => Number(m[1]));
  // 2) /Count N ... /Type /Pages（键序颠倒的写法）
  for (const m of s.matchAll(/\/Count\s+(\d+)\s*\/Type\s*\/Pages/g)) counts.push(Number(m[1]));
  if (counts.length > 0) return Math.max(...counts);
  // 兜底：数页对象
  const pages = [...s.matchAll(/\/Type\s*\/Page(?![sA-Za-z])/g)].length;
  return pages > 0 ? pages : null;
}

export function pdfPageCountOfFile(path: string): number | null {
  try {
    return pdfPageCount(readFileSync(path));
  } catch {
    return null;
  }
}

/** 解析 pages 参数：`"1-5"` / `"3"` / `"1,3-5"`。返回有序去重的页码数组（1 起）。 */
export function parsePageRanges(spec: string, totalPages: number): number[] | "too-many" | "invalid" {
  const trimmed = spec.trim();
  if (trimmed === "") return "invalid";
  const out = new Set<number>();
  for (const part of trimmed.split(",")) {
    const seg = part.trim();
    if (seg === "") continue;
    const m = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(seg);
    if (!m) return "invalid";
    const a = Number(m[1]);
    const b = m[2] !== undefined ? Number(m[2]) : a;
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b < a) return "invalid";
    for (let p = a; p <= b; p++) {
      if (p > totalPages) break;
      out.add(p);
    }
  }
  if (out.size === 0) return "invalid";
  if (out.size > MAX_PAGES_PER_READ) return "too-many";
  return [...out].sort((a, b) => a - b);
}

/**
 * 把有序页码分组为连续段（Boris 评审：离散页不是闭区间——"1,20" 是两页，
 * 绝不能展开成 -f 1 -l 20 整段渲染）。pdftotext/pdftoppm 只认 -f/-l，
 * 离散段逐次调用。
 */
export function pageRuns(pages: number[]): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  for (const p of pages) {
    const last = runs[runs.length - 1];
    if (last && last[1] + 1 === p) last[1] = p;
    else runs.push([p, p]);
  }
  return runs;
}

/** 页码清单的人读描述："全部 N 页" / "第 1, 20 页（共 N 页）" / "第 1-5 页（共 N 页）"。 */
function pagesDesc(pages: number[], total: number): string {
  if (pages.length === total) return `全部 ${total} 页`;
  const list = pages.length <= 8 ? pages.join(", ") : `${pages[0]}-${pages[pages.length - 1]}（${pages.length} 页）`;
  return `第 ${list} 页（共 ${total} 页）`;
}

/** 可执行依赖说明（issue 验收 2：缺依赖给说明而不是失败成乱码）。 */
export function popplerMissingHint(tool: "pdftotext" | "pdftoppm"): string {
  return (
    `读取 PDF 需要 poppler-utils 的 ${tool}，本机未安装。` +
    `安装后重试：macOS「brew install poppler」；Debian/Ubuntu「sudo apt install poppler-utils」。`
  );
}

/**
 * 提取 PDF 文本层。pages 缺省 = 整份（仅当总页数 ≤ MAX_TEXT_PAGES）。
 * 返回 text 为人类可读的提取结果（含说明头）；失败时 ok:false + 可执行 reason。
 */
export function pdfExtractText(
  path: string,
  opts: { pages?: string; runner?: CmdRunner } = {},
): { ok: true; text: string } | { ok: false; reason: string } {
  const run = opts.runner ?? defaultRunner;
  const total = pdfPageCountOfFile(path);
  if (total === null) {
    return { ok: false, reason: "无法解析 PDF 页数（文件损坏或加密）。请确认这是有效的 PDF。" };
  }
  let runs: Array<[number, number]> = [];
  let label = `全部 ${total} 页`;
  if (opts.pages !== undefined) {
    const parsed = parsePageRanges(opts.pages, total);
    if (parsed === "invalid") {
      return { ok: false, reason: `pages 参数无效：「${opts.pages}」。示例："1-5"、"3"、"1,3-5"。` };
    }
    if (parsed === "too-many") {
      return {
        ok: false,
        reason: `单次最多读 ${MAX_PAGES_PER_READ} 页，请拆分 pages 范围（例如先 "1-${MAX_PAGES_PER_READ}"）。`,
      };
    }
    runs = pageRuns(parsed);
    label = pagesDesc(parsed, total);
  } else if (total > MAX_TEXT_PAGES) {
    return {
      ok: false,
      reason:
        `PDF 有 ${total} 页，超过整份读取上限 ${MAX_TEXT_PAGES} 页。` +
        `请用 pages 参数按范围读取，例如 pages="1-${MAX_PAGES_PER_READ}"（单次最多 ${MAX_PAGES_PER_READ} 页）。`,
    };
  }

  // 离散段逐次调用（"1,20" 是两页，不是 1–20 整段——Boris 评审 #122）。
  if (runs.length === 0) runs = [[1, total]];
  const texts: string[] = [];
  for (const [f, l] of runs) {
    const r = run("pdftotext", ["-f", String(f), "-l", String(l), path, "-"]);
    if (!r.ok) {
      if (isMissingTool(r.stderr)) return { ok: false, reason: popplerMissingHint("pdftotext") };
      return { ok: false, reason: `pdftotext 失败（${f}-${l} 页）：${r.stderr.trim() || "退出码非 0"}` };
    }
    texts.push(r.stdout.toString("utf8").trim());
  }
  const text = texts.filter((t) => t !== "").join("\n\n").trim();
  if (text === "") {
    return {
      ok: false,
      reason:
        `${label}没有文本层（可能是扫描件）。` +
        `请改用 pages 参数触发页面渲染（pdftoppm 转图后模型可以直接看），例如 pages="1-${Math.min(total, MAX_PAGES_PER_READ)}"。`,
    };
  }
  return { ok: true, text: `PDF ${path}（${label}）文本层：\n\n${text}` };
}

export interface PdfPageRender {
  ok: true;
  /** 渲染出的 PNG（按页序）。dataUrl 供 image_url 通道使用。 */
  pages: { page: number; dataUrl: string; bytes: number }[];
  note: string;
}
export type PdfRenderResult = PdfPageRender | { ok: false; reason: string };

/** 判断 stderr 是否是「命令不存在」（ENOENT / not found / not recognized）。 */
function isMissingTool(stderr: string): boolean {
  return /ENOENT|not found|not recognized|No such file/i.test(stderr);
}

/**
 * 渲染指定页为 PNG 并构造视觉附件。pages 必填（渲染是按页操作，整份渲染太贵）。
 * 渲染产物落 ~/.neo/tmp/pdf-<pid>-<ts>/（NEO_TMP_DIR 可覆盖），读取后立即删除。
 */
export function pdfRenderPages(
  path: string,
  pages: string,
  opts: { runner?: CmdRunner } = {},
): PdfRenderResult {
  const run = opts.runner ?? defaultRunner;
  const total = pdfPageCountOfFile(path);
  if (total === null) {
    return { ok: false, reason: "无法解析 PDF 页数（文件损坏或加密）。请确认这是有效的 PDF。" };
  }
  const parsed = parsePageRanges(pages, total);
  if (parsed === "invalid") {
    return { ok: false, reason: `pages 参数无效：「${pages}」。示例："1-5"、"3"、"1,3-5"。` };
  }
  if (parsed === "too-many") {
    return {
      ok: false,
      reason: `单次最多渲染 ${MAX_PAGES_PER_READ} 页，请拆分 pages 范围（例如先 "1-${MAX_PAGES_PER_READ}"）。`,
    };
  }

  const dir = join(toolTmpDir(), `pdf-${process.pid}-${Date.now()}`);
  try {
    mkdirSync(dir, { recursive: true });
    // 离散段逐次渲染（"1,20" 是两页，不是 1–20 整段——Boris 评审 #122）。
    for (const [f, l] of pageRuns(parsed)) {
      const r = run("pdftoppm", ["-png", "-r", String(RENDER_DPI), "-f", String(f), "-l", String(l), path, join(dir, "page")]);
      if (!r.ok) {
        if (isMissingTool(r.stderr)) return { ok: false, reason: popplerMissingHint("pdftoppm") };
        return { ok: false, reason: `pdftoppm 失败（${f}-${l} 页）：${r.stderr.trim() || "退出码非 0"}` };
      }
    }
    // pdftoppm 输出 page-<页码>.png：从文件名解析真实页码排序——
    // 离散段逐次渲染后字典序 ≠ 页序（page-1 与 page-20）。
    const pageNumOf = (f: string): number => Number(/^page-(\d+)\.png$/.exec(f)![1]);
    const files = readdirSync(dir)
      .filter((f) => /^page-(\d+)\.png$/.test(f))
      .sort((a, b) => pageNumOf(a) - pageNumOf(b));
    if (files.length === 0) {
      return { ok: false, reason: `pdftoppm 没有产出任何页面图（页范围 ${parsed[0]}-${parsed[parsed.length - 1]} 超出文档？）` };
    }
    const out: PdfPageRender["pages"] = [];
    for (const f of files) {
      const p = join(dir, f);
      const prepared = prepareImage(p, "image/png");
      if (prepared.ok) {
        out.push({ page: 0, dataUrl: prepared.dataUrl, bytes: prepared.bytes });
      }
    }
    if (out.length === 0) {
      return { ok: false, reason: "页面渲染成功但图片处理失败（过大且无法降采样）。请缩小页范围重试。" };
    }
    // 页码从渲染文件名回填（离散段页号不连续）
    out.forEach((p, i) => {
      p.page = pageNumOf(files[i]!);
    });
    const rendered = out.map((p) => `第 ${p.page} 页（${p.bytes} bytes）`).join("、");
    return { ok: true, pages: out, note: `已渲染 ${out.length} 页：${rendered}（dpi ${RENDER_DPI}）。图片已作为视觉附件提供。` };
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 临时目录清理失败不影响结果（~/.neo/tmp 会随系统清理或手动清理）
    }
  }
}

/** PDF 统一入口：有 pages 且要求看版面 → 渲染；否则文本提取（短文档整份）。 */
export function readPdf(
  path: string,
  opts: { pages?: string; runner?: CmdRunner } = {},
): { ok: true; text: string | null; images: string[]; note: string } | { ok: false; reason: string } {
  const pages = opts.pages?.trim();
  if (pages !== undefined && pages !== "") {
    const r = pdfRenderPages(path, pages, { runner: opts.runner });
    if (!r.ok) return r;
    return { ok: true, text: null, images: r.pages.map((p) => p.dataUrl), note: r.note };
  }
  const r = pdfExtractText(path, { runner: opts.runner });
  if (!r.ok) return r;
  return { ok: true, text: r.text, images: [], note: "" };
}

/** 工作区里是否真有这个文件（供 references 复用的最小检查）。 */
export function pdfExists(path: string): boolean {
  return existsSync(path);
}
