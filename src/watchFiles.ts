/**
 * issue #58：编辑器内 AI 注释触发（--watch-files）的纯逻辑。
 *
 * 这一层不碰进程、不碰 TUI、不写文件：只负责
 *   1. 从源码行里识别 `AI` / `AI!` / `AI?` 注释（Aider 风格，语言无关）；
 *   2. 决定一轮触发类型（edit / ask / 仅标记不触发）；
 *   3. 把注释连同上下文拼成发给模型的指令；
 *   4. 生成「移除注释后」的文件内容。
 *
 * 有状态的文件监视与回合接线在 `src/watchFilesWatcher.ts`。
 */

/** `AI!` 改码 / `AI?` 提问 / `AI` 仅标记。 */
export type AiTrigger = "edit" | "ask" | "mark";

export interface AiAnnotation {
  /** 调用方给的路径（一般是相对 cwd 的路径）。 */
  file: string;
  /** 1 起的行号。 */
  line: number;
  /** 命中的标记原文：AI / AI! / AI?。 */
  marker: "AI" | "AI!" | "AI?";
  trigger: AiTrigger;
  /** 标记后面的指令正文（已去掉注释收尾符与前后空白）。 */
  instruction: string;
  /** 该行原文（用于拼上下文 / 移除）。 */
  raw: string;
}

/** IDE 里带上下文的一个文件快照。 */
export interface WatchFileSnapshot {
  path: string;
  lines: string[];
  annotations: AiAnnotation[];
}

/** 常见注释起始符；覆盖 //、#、/*、*、--、;、% 与 HTML 注释。 */
const COMMENT_STARTERS = ["<!--", "/*", "//"] as const;
/** 单字符注释符只在行首（允许缩进）算，避免把 `int x = 1;` 的分号当注释。 */
const LINE_START_STARTERS = ["#", "--", ";", "%", "*"] as const;
/** 注释收尾符，从指令正文尾部剥掉。 */
const COMMENT_ENDERS = ["-->", "*/", "//"] as const;

/**
 * 找出一行里最早出现的注释起始位置；没有注释返回 -1。
 *
 * 关键：跳过字符串字面量内部的注释符。URL（`https://…`）里的 `//`、
 * `"a/*b"` 里的 `/*` 都不是注释 —— 否则 strip 会把 `https://` 砍成 `https:`。
 * 支持单引号 / 双引号 / 反引号与 `\` 转义。
 * `# / -- / ; / % / *` 只在行首（可有缩进）算注释，避免 `int x = 1;` 的分号、
 * `a * b` 的星号被误认；`*` 在行首算块注释续行。
 */
export function commentStart(line: string): number {
  const firstNonSpace = line.search(/\S/);
  let quote: "'" | '"' | "`" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] ?? "";
    if (quote !== null) {
      if (escaped) { escaped = false; continue; }
      if (ch === "\\") { escaped = true; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; continue; }
    for (const token of COMMENT_STARTERS) {
      if (line.startsWith(token, i)) return i;
    }
    if (i === firstNonSpace) {
      for (const token of LINE_START_STARTERS) {
        if (line.startsWith(token, i)) return i;
      }
    }
  }
  return -1;
}

/**
 * 独立 token 匹配 `AI` / `AI!` / `AI?`：前后不能紧挨字母数字或下划线，
 * 于是 `AIM`、`xAI`、`AIdemo` 不算，而 `AI!refactor`、`(AI?)`、`AI:` 都算。
 */
const AI_TOKEN = /(?<![A-Za-z0-9_])AI([!?])?(?![A-Za-z0-9_])/g;
/** 非全局副本：给 .test() 用，避免全局正则的 lastIndex 在调用间泄漏。 */
const AI_TOKEN_TEST = /(?<![A-Za-z0-9_])AI[!?]?(?![A-Za-z0-9_])/;

function triggerOf(marker: string): AiTrigger {
  if (marker === "AI!") return "edit";
  if (marker === "AI?") return "ask";
  return "mark";
}

function cleanInstruction(text: string): string {
  let s = text.trim();
  // `AI: do x` / `AI - do x` 里紧跟的分隔符不算指令正文。
  s = s.replace(/^[:：\-\u2013\u2014]+/, "").trim();
  for (;;) {
    let changed = false;
    for (const ender of COMMENT_ENDERS) {
      if (s.endsWith(ender)) {
        s = s.slice(0, -ender.length).trimEnd();
        changed = true;
      }
    }
    if (!changed) break;
  }
  return s.trim();
}

/**
 * 解析单个文件的注释标记。只认出现在注释里的 AI token（注释符之后）。
 * 同一行有多个标记时取「最强」的一个：edit > ask > mark。
 */
export function parseAiComments(file: string, content: string): AiAnnotation[] {
  const lines = content.split("\n");
  const out: AiAnnotation[] = [];
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx] ?? "";
    const cStart = commentStart(line);
    if (cStart < 0) continue;
    const comment = line.slice(cStart);
    let strongest: AiAnnotation | null = null;
    for (const m of comment.matchAll(AI_TOKEN)) {
      const at = m.index ?? 0;
      const marker = (m[0] === "AI!" || m[0] === "AI?" ? m[0] : "AI") as AiAnnotation["marker"];
      const after = comment.slice(at + m[0].length);
      const instruction = cleanInstruction(after);
      const ann: AiAnnotation = {
        file,
        line: idx + 1,
        marker,
        trigger: triggerOf(marker),
        instruction,
        raw: line,
      };
      if (
        strongest === null ||
        rank(ann.trigger) > rank(strongest.trigger) ||
        (ann.trigger === strongest.trigger && ann.instruction.length > strongest.instruction.length)
      ) {
        strongest = ann;
      }
    }
    if (strongest) out.push(strongest);
  }
  return out;
}

function rank(t: AiTrigger): number {
  return t === "edit" ? 2 : t === "ask" ? 1 : 0;
}

/** 一轮里只要有 `AI!` 就是改码轮；否则有 `AI?` 是提问轮；只有 `AI` 不触发。 */
export function decideTrigger(annotations: readonly AiAnnotation[]): "edit" | "ask" | null {
  if (annotations.some((a) => a.trigger === "edit")) return "edit";
  if (annotations.some((a) => a.trigger === "ask")) return "ask";
  return null;
}

const HEADER_EDIT = "编辑器里检测到了 AI 注释。请按注释里的指令改代码；改完后这些 AI 注释会被自动移除，不要自己再写一遍。";
const HEADER_ASK = "编辑器里检测到了 AI 注释。请回答注释里的问题；这些 AI 注释在回答后会被自动移除。";

/** ±2 行上下文，让模型知道注释落在哪个函数 / 代码块。 */
const CONTEXT_RADIUS = 2;

function renderFileBlock(snap: WatchFileSnapshot): string {
  const lines: string[] = [`文件：${snap.path}`];
  const shown = new Set<number>();
  for (const ann of snap.annotations) {
    const from = Math.max(1, ann.line - CONTEXT_RADIUS);
    const to = Math.min(snap.lines.length, ann.line + CONTEXT_RADIUS);
    for (let n = from; n <= to; n++) shown.add(n);
  }
  const sorted = [...shown].sort((a, b) => a - b);
  let prev = 0;
  for (const n of sorted) {
    if (prev !== 0 && n > prev + 1) lines.push("  …");
    const text = snap.lines[n - 1] ?? "";
    const isAnn = snap.annotations.some((a) => a.line === n);
    lines.push(`${isAnn ? "▶" : " "} ${String(n).padStart(4)} | ${text}`);
    prev = n;
  }
  const instructions = snap.annotations
    .filter((a) => a.instruction !== "")
    .map((a) => `  - 第 ${a.line} 行 ${a.marker}：${a.instruction}`);
  if (instructions.length > 0) {
    lines.push("  指令：");
    lines.push(...instructions);
  }
  return lines.join("\n");
}

/** 把多文件注释汇总成一轮发给模型的指令。 */
export function buildWatchPrompt(files: readonly WatchFileSnapshot[], trigger: "edit" | "ask"): string {
  const parts = [trigger === "edit" ? HEADER_EDIT : HEADER_ASK, ""];
  for (const f of files) parts.push(renderFileBlock(f), "");
  parts.push("说明：标注 `AI` 的行只作上下文，不需要单独处理；以 `AI!` / `AI?` 为准。");
  return parts.join("\n");
}

/**
 * 生成移除 AI 注释后的内容：删掉当前内容里所有命中的注释行。
 * 重新解析而不是复用旧行号 —— 模型可能已经改过这个文件，行号会漂移。
 */
export function stripAiComments(content: string): { content: string; removed: number } {
  const lines = content.split("\n");
  const kept: string[] = [];
  let removed = 0;
  for (const line of lines) {
    const cStart = commentStart(line);
    if (cStart < 0 || !hasAiToken(line.slice(cStart))) {
      kept.push(line);
      continue;
    }
    removed += 1;
    // 独占一行（前面只有空白）的注释：整行删掉。
    // 行尾注释：只删注释部分，绝不把代码一起删了（Aider 的注释也可能写在代码后面）。
    if (line.slice(0, cStart).trim() !== "") kept.push(line.slice(0, cStart).trimEnd());
  }
  if (removed === 0) return { content, removed: 0 };
  return { content: kept.join("\n"), removed };
}

function hasAiToken(text: string): boolean {
  return AI_TOKEN_TEST.test(text);
}

export type WatchCommand =
  | { kind: "start" }
  | { kind: "stop" }
  | { kind: "status" }
  | { kind: "error"; message: string };

/** 解析 `/watch [start|stop|status]`；无参 = status。 */
export function parseWatchCommand(arg: string): WatchCommand {
  const word = arg.trim().toLowerCase();
  if (word === "" || word === "status") return { kind: "status" };
  if (word === "start" || word === "on") return { kind: "start" };
  if (word === "stop" || word === "off") return { kind: "stop" };
  return { kind: "error", message: "用法：/watch [start|stop|status]（或 neo --watch-files 启动时开启）" };
}

export const WATCH_USAGE = "/watch [start|stop|status] · 启动时用 neo --watch-files 开启";
