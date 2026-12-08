/**
 * 代码围栏里的最低限度语法色（E5）。
 *
 * 不是完整高亮器：只给常见语言标出关键字、字符串、注释和数字，
 * 让代码块从「一整片中绿」里分开。未知语言只上字符串和数字。
 * 颜色用既有语义色（青 / 品红 / 灰 / 档位蓝），不另做一套皮肤。
 */
import { c, colorEnabled } from "./theme.ts";

type LangKind = "js" | "py" | "sh" | "plain";

const JS_KEYWORDS = new Set([
  "const", "let", "var", "function", "return", "if", "else", "for", "while",
  "class", "import", "export", "from", "async", "await", "new", "typeof",
  "interface", "type", "extends", "implements", "public", "private", "protected",
  "static", "this", "super", "true", "false", "null", "undefined", "void",
  "break", "continue", "switch", "case", "default", "try", "catch", "finally",
  "throw", "of", "in", "instanceof",
]);

const PY_KEYWORDS = new Set([
  "def", "class", "return", "if", "elif", "else", "for", "while", "import",
  "from", "as", "with", "try", "except", "finally", "raise", "lambda", "pass",
  "break", "continue", "True", "False", "None", "and", "or", "not", "in", "is",
  "async", "await", "yield",
]);

const SH_KEYWORDS = new Set([
  "if", "then", "else", "elif", "fi", "for", "while", "do", "done", "case",
  "esac", "in", "function", "return", "local", "export", "echo", "exit",
]);

function langKind(lang: string): LangKind {
  const l = lang.trim().toLowerCase().split(/[\s.]/)[0] ?? "";
  if (["ts", "tsx", "js", "jsx", "javascript", "typescript", "mjs", "cjs", "mts", "cts"].includes(l)) return "js";
  if (["py", "python"].includes(l)) return "py";
  if (["sh", "bash", "zsh", "shell"].includes(l)) return "sh";
  return "plain";
}

function keywordsOf(kind: LangKind): Set<string> {
  if (kind === "js") return JS_KEYWORDS;
  if (kind === "py") return PY_KEYWORDS;
  if (kind === "sh") return SH_KEYWORDS;
  return new Set();
}

function isIdentStart(ch: string): boolean {
  return /[A-Za-z_]/.test(ch);
}

function isIdent(ch: string): boolean {
  return /[A-Za-z0-9_]/.test(ch);
}

/**
 * 给一行代码上色。`colorEnabled()` 为假时原样返回。
 * 行内已有的 ANSI 不在考虑范围内：围栏正文是模型原文。
 */
export function highlightCodeLine(line: string, lang: string): string {
  if (!colorEnabled() || line.length === 0) return line;
  const kind = langKind(lang);
  const keywords = keywordsOf(kind);
  const allowTick = kind === "js";
  const allowHash = kind === "py" || kind === "sh";
  const allowSlash = kind === "js" || kind === "plain";
  const out: string[] = [];
  const n = line.length;
  let i = 0;
  while (i < n) {
    if (allowSlash && line.startsWith("//", i)) {
      out.push(c.muted(line.slice(i)));
      break;
    }
    if (allowHash && line[i] === "#") {
      out.push(c.muted(line.slice(i)));
      break;
    }
    if (kind === "js" && line.startsWith("/*", i)) {
      const end = line.indexOf("*/", i + 2);
      const stop = end === -1 ? n : end + 2;
      out.push(c.muted(line.slice(i, stop)));
      i = stop;
      continue;
    }
    const q = line[i] ?? "";
    if (q === '"' || q === "'" || (q === "`" && allowTick)) {
      let j = i + 1;
      while (j < n) {
        if (line[j] === "\\") { j += 2; continue; }
        if (line[j] === q) { j++; break; }
        j++;
      }
      out.push(c.accentMagenta(line.slice(i, j)));
      i = j;
      continue;
    }
    const prev = i > 0 ? (line[i - 1] ?? "") : "";
    if (/[0-9]/.test(q) && (i === 0 || !isIdent(prev))) {
      let j = i;
      while (j < n && /[0-9._xXa-fA-F]/.test(line[j] ?? "")) j++;
      out.push(c.tier("fast", line.slice(i, j)));
      i = j;
      continue;
    }
    if (isIdentStart(q)) {
      let j = i + 1;
      while (j < n && isIdent(line[j] ?? "")) j++;
      const word = line.slice(i, j);
      out.push(keywords.has(word) ? c.tool(word) : c.text(word));
      i = j;
      continue;
    }
    out.push(c.text(q));
    i++;
  }
  return out.join("");
}
