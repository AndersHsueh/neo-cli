/**
 * read_file 工具：带行号读取文本，支持 offset/limit 分页。
 * issue #98：工作区图片（PNG/JPEG/GIF/WebP）作为视觉附件进入上下文；
 * PDF 支持文本层提取与按页渲染（pages 参数，依赖 poppler）。
 */
import { readFileSync, statSync } from "node:fs";
import { ToolError, type ToolImpl, type ToolOutput } from "./types.ts";
import { MAX_READ, abs, requireFile } from "./fsPaths.ts";
import { isImagePath, imageSize, mimeOfPath, prepareImage } from "../media/images.ts";
import { isPdfPath, readPdf } from "../media/pdf.ts";

export const readFile: ToolImpl = {
  sensitive: false,
  kind: "evidence",
  parallelizable: true,
  spec: {
    type: "function",
    function: {
      name: "read_file",
      description:
        "读取文本文件内容。返回带行号的内容（cat -n 风格）。可指定 offset/limit 分页读取大文件。" +
        "图片（PNG/JPEG/GIF/WebP）作为视觉附件交给模型；PDF 提取文本层，pages 参数（如 \"1-5\"）按页渲染成图片（单次最多 20 页，依赖 poppler）。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "文件路径，相对路径基于工作目录" },
          offset: { type: "integer", description: "起始行号（1 起），默认 1（仅文本文件）" },
          limit: { type: "integer", description: "最多读取行数，默认 2000（仅文本文件）" },
          pages: {
            type: "string",
            description: 'PDF 页范围（如 "1-5"、"3"、"1,3-5"，单次最多 20 页）。指定时把页面渲染成图片（模型直接看版面）',
          },
        },
        required: ["path"],
      },
    },
  },
  execute(args, ctx): ToolOutput | string {
    const path = abs(ctx, String(args["path"] ?? ""));
    requireFile(path);
    const offset = Math.max(1, Number(args["offset"] ?? 1) || 1);
    const limit = Math.max(1, Number(args["limit"] ?? 2000) || 2000);
    const pages = args["pages"] === undefined ? undefined : String(args["pages"]);

    // ---- 图片：视觉附件路径（issue 验收 1）----
    if (isImagePath(path)) {
      const st = statSync(path);
      if (st.size > 50_000_000) throw new ToolError(`图片过大 (${st.size} bytes)，请先手工缩小`);
      const prepared = prepareImage(path);
      if (!prepared.ok) throw new ToolError(prepared.reason);
      const size = imageSizeLabel(path);
      const note = prepared.scaledNote ? `（${prepared.scaledNote}）` : "";
      return {
        text: `[图片已作为视觉附件提供：${path}${size}${note}]`,
        images: [prepared.dataUrl],
      };
    }

    // ---- PDF：文本层 / 按页渲染（issue 验收 2）----
    if (isPdfPath(path)) {
      if (pages === undefined && (offset !== 1 || limit !== 2000)) {
        throw new ToolError(
          "PDF 不支持 offset/limit（那是文本行分页）；要用 pages 参数按页范围读取，如 pages=\"1-5\"。",
        );
      }
      const r = readPdf(path, { pages });
      if (!r.ok) throw new ToolError(r.reason);
      if (r.images.length > 0) {
        return { text: `[PDF 页面已渲染为视觉附件：${path}]\n${r.note}`, images: r.images };
      }
      return r.text ?? "";
    }

    // ---- 普通文本：原有路径，行为不变 ----
    const st = statSync(path);
    if (st.size > MAX_READ) throw new ToolError(`文件过大 (${st.size} bytes)，请用 offset/limit 分段读取`);

    const raw = readFileSync(path, "utf8");
    const all = raw.split("\n");
    const slice = all.slice(offset - 1, offset - 1 + limit);
    const body = slice.map((l, i) => `${String(offset + i).padStart(5, " ")}\t${l}`).join("\n");
    const more = all.length > offset - 1 + limit ? `\n\n[还有 ${all.length - (offset - 1 + limit)} 行未显示]` : "";
    // 完整读取才记账：从第 1 行起且切片覆盖全部行（结果中没有「还有 N 行未显示」）。
    // 部分读取既不更新指纹，也不关闭已启用的检查。
    if (offset === 1 && more === "") {
      ctx.fileFreshness?.recordCompleteRead(path, raw);
    }
    return `${body}${more}`;
  },
};

/** 图片的人类可读尺寸标注；解析失败不标注（不猜）。 */
function imageSizeLabel(path: string): string {
  const dim = imageSize(path, mimeOfPath(path));
  return dim ? `，尺寸 ${dim.width}×${dim.height}` : "";
}
