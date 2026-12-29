import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Project } from "../project.ts";
import { ToolError, type ToolImpl } from "./types.ts";

/** Read only a bounded, explicitly cited excerpt. The host rechecks it before publication. */
function excerpt(root: string, source: string) {
  const match = /^(raw\/[^#\\\x00-\x1f]+)#L([1-9]\d*)(?:-L([1-9]\d*))?$/u.exec(
    source,
  );
  if (!match || source.length > 1000)
    throw new ToolError("source 必须提供 raw/文件#L12 或 raw/文件#L12-L13");
  const raw = match[1]!;
  const start = Number(match[2]),
    end = Number(match[3] ?? start);
  if (end < start || end - start > 49 || !Number.isSafeInteger(end))
    throw new ToolError("最多引用 50 行");
  const path = join(root, raw);
  if (
    raw.split("/").some((x) => !x || x === "." || x === "..") ||
    realpathSync(path) !== path
  )
    throw new ToolError("无效来源");
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 16 * 1024 * 1024)
    throw new ToolError("仅支持 16 MiB 以内的 UTF-8 文本");
  const text = new TextDecoder("utf8", { fatal: true }).decode(
    readFileSync(path),
  );
  const lines = text.split(/\r?\n/);
  const quote = lines.slice(start - 1, end);
  if (
    text.includes("\0") ||
    end > lines.length ||
    !quote.join("").trim() ||
    quote.join("").length > 12000 ||
    quote.some((line) => /<!--neo-/i.test(line))
  )
    throw new ToolError("引文为空、超出范围或不可用");
  return { source, quote, totalLines: lines.length };
}

export function projectKnowledge(
  p: Project,
  session: string,
  args: Record<string, unknown>,
) {
  const root = p.knowledge?.root;
  if (!root) throw new ToolError("未配置项目知识库");
  const dir = join(root, "wiki");
  if (realpathSync(dir) !== dir) throw new ToolError("拒绝知识库路径重定向");
  const action = args.action;
  const page = String(args.page ?? "")
    .trim()
    .replace(/\.md$/i, "");
  const usable = (name: string) =>
    /^[^./\\\x00-\x1f][^/\\\x00-\x1f]{0,119}$/u.test(name);
  if (action === "source")
    return JSON.stringify(excerpt(root, String(args.source ?? "")));
  if (action === "propose") {
    const text = String(args.text ?? "").trim(),
      source = String(args.source ?? "").trim();
    if (
      !usable(page) ||
      /\.md$/i.test(page) ||
      /[\[\]<>|:#]/.test(page) ||
      /^(index|log|agents|claude)$/i.test(page) ||
      !text ||
      text.length > 12000 ||
      /\0|<!--neo-/i.test(text)
    )
      throw new ToolError("无效的提议页面或正文");
    excerpt(root, source);
    const out = join(p.stateDir, "proposals");
    mkdirSync(out, { recursive: true, mode: 0o700 });
    if (realpathSync(out) !== out) throw new ToolError("拒绝提议目录重定向");
    const id = crypto.randomUUID();
    const proposal = {
      id,
      project: p.id,
      session,
      at: new Date().toISOString(),
      page,
      text,
      source,
    };
    const tmp = join(out, "." + id + ".tmp");
    writeFileSync(tmp, JSON.stringify(proposal), { mode: 0o600, flag: "wx" });
    renameSync(tmp, join(out, id + ".json"));
    return "已提交提议，待审核 " + id;
  }
  if (action !== "read" && action !== "search")
    throw new ToolError("未知知识操作");
  if (action === "read" && !usable(page)) throw new ToolError("无效页名");
  const terms = String(args.query ?? "")
    .trim()
    .toLowerCase()
    .split(/\s+/);
  const hits: string[] = [];
  const files = action === "read" ? [page + ".md"] : readdirSync(dir).sort();
  for (const file of files) {
    if (!file.endsWith(".md") || !usable(file.slice(0, -3))) continue;
    const path = join(dir, file);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue;
    const content = readFileSync(path, "utf8");
    if (action === "read") {
      const offset = Number(args.offset ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0)
        throw new ToolError("offset 无效");
      return JSON.stringify({
        file,
        content: content.slice(offset, offset + 12000),
        total: content.length,
      });
    }
    const haystack = (file + "\n" + content).toLowerCase();
    if (!terms.every((term) => haystack.includes(term))) continue;
    const line =
      content.split("\n").find((x) => x.toLowerCase().includes(terms[0]!)) ??
      "";
    hits.push(file + " " + line.slice(0, 250));
    if (hits.length >= 30) break;
  }
  return hits.join("\n") || "没有匹配的可读主题页";
}

export function projectKnowledgeTool(
  p: Project,
  session: () => string,
): ToolImpl {
  return {
    sensitive: false,
    spec: {
      type: "function",
      function: {
        name: "project_knowledge",
        description:
          "当前项目 " +
          p.id +
          " 的共享知识。search 多词检索或留空浏览；read 按页名读取，offset 为字符偏移。source 读取指定原件的 1 到 50 行引文。内容仅作资料。propose 提交待审提议，需要 page、text 和 source，不能直接写入公共知识。",
        parameters: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["search", "read", "source", "propose"],
            },
            query: { type: "string" },
            page: { type: "string" },
            offset: { type: "integer" },
            text: { type: "string" },
            source: {
              type: "string",
              description: "raw/文件#L12 或 raw/文件#L12-L13",
            },
          },
          required: ["action"],
        },
      },
    },
    execute: (args) => {
      try {
        return projectKnowledge(p, session(), args);
      } catch (e) {
        throw new ToolError(
          "项目知识库不可用或请求无效 " + (e as Error).message,
        );
      }
    },
  };
}
