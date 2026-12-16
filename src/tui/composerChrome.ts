/**
 * tui/composerChrome.ts — 全宽等宽字符框输入框（与 Banner / 所有浮层 100% 同宽对齐）。
 *
 * 框体结构（每行去 ANSI 后 displayWidth === width）：
 *   ╭─ <模式标签> ────────────────────────────────── <Agent: Name> ─╮
 *   │ ❯ <输入正文>                                                   │
 *   ╰───────────────────────────────────────────────────────────────╯
 */
import {
  boxBottom,
  boxRow,
  boxTop,
  c,
  palette,
  truncate,
} from "../ui/theme.ts";
import type { VisualLine, TextBuffer } from "./buffer.ts";
import { accentPaintFor, normalizeMode } from "./permissionMode.ts";
import { INPUT_VIEWPORT, type Composer } from "./composer.ts";
import type { TitleView } from "./title.ts";

export function accentPaint(this: Composer): (s: string) => string {
  const status = this.deps.getStatus();
  if (!this.shellMode && !status.planning && status.debugging) return c.warn;
  return accentPaintFor(status.mode, this.shellMode, status.planning);
}

function formatModeLabel(
  mode: string | undefined,
  kind: "normal" | "ask" | "shell",
  planning = false,
  debugging = false,
  compact = false,
): string {
  if (kind === "ask") return c.bold(c.warn(compact ? "确认" : "⛨ 确认"));
  if (kind === "shell") return c.bgChip("bgWarn", "amber", compact ? " ! " : " ! shell · 直通命令 ");
  if (planning) return c.bgChip("bgInfo", "cyan", compact ? " planning " : " planning · 规划中 ");
  if (debugging) return c.bgChip("bgWarn", "amber", compact ? " debugging " : " debugging · 排障中 ");
  switch (normalizeMode(mode)) {
    case "auto-edit":
      return c.bgChip("bgViolet", "magenta", compact ? " auto-edit " : " auto-edit · 自动编辑 ");
    case "auto-all":
      return c.bgChip("bgErr", "red", compact ? " auto-all " : " auto-all · 全自动 ");
    case "plan":
      return c.bgChip("bgInfo", "cyan", compact ? " plan " : " plan · 只读模式 ");
    default:
      return c.bold(c.ink2(compact ? "ask" : "ask · 逐次确认"));
  }
}

function formatRightTitle(label: string | TitleView | null, busy: boolean): string {
  if (!label) return busy ? c.muted("运行中") : "";
  if (typeof label === "string") {
    const full = busy ? `${label} · 运行中` : label;
    return c.muted(full);
  }
  const prefix = `${label.prefix}: `;
  const suffixText = [label.suffix, busy ? "运行中" : null].filter(Boolean).join(" · ");
  const suffix = suffixText ? ` · ${suffixText}` : "";
  const namePainted = label.matrix ? c.matrix(label.text) : c.ink2(label.text);
  return `${c.muted(prefix)}${namePainted}${c.muted(suffix)}`;
}

export function composeInput(
  this: Composer,
  width: number,
  buf: TextBuffer,
  kind: "normal" | "ask" | "shell",
): { rows: string[]; cursorRow: number; cursorCol: number } {
  const contentW = Math.max(4, width - 7);
  const layout = this.layoutFor(buf.text, buf.cursor, contentW);
  const maxRows = this.maxFrameRows();
  const viewH = Math.max(1, Math.min(INPUT_VIEWPORT, maxRows - 5));
  const total = layout.lines.length;
  let scroll = this.inputScroll;
  if (layout.cursorRow < scroll) scroll = layout.cursorRow;
  else if (layout.cursorRow >= scroll + viewH) scroll = layout.cursorRow - viewH + 1;
  scroll = Math.max(0, Math.min(scroll, Math.max(0, total - viewH)));
  this.inputScroll = scroll;

  const status = this.deps.getStatus();
  const linePaint = kind === "ask" ? c.warn : this.accentPaint();
  const innerBg = kind === "shell" ? palette.bgWarn : palette.bgBand;

  let ruleTitle: string | TitleView | null = kind === "ask" ? null : this.titleView();
  if (total > viewH) {
    const range = `${scroll + 1}-${Math.min(scroll + viewH, total)}/${total} 行`;
    if (typeof ruleTitle === "string") ruleTitle = ruleTitle ? `${ruleTitle} · ${range}` : range;
    else if (ruleTitle) {
      ruleTitle = {
        ...ruleTitle,
        suffix: ruleTitle.suffix ? `${ruleTitle.suffix} · ${range}` : range,
      };
    } else {
      ruleTitle = range;
    }
  }

  const rows: string[] = [];
  const leftLabel = formatModeLabel(status.mode, kind, status.planning, status.debugging, width < 52);
  const rightLabel = formatRightTitle(ruleTitle, kind !== "ask" && this.busy);
  rows.push(boxTop(width, { left: leftLabel, right: rightLabel, border: linePaint }));

  const prefix =
    kind === "ask"
      ? c.bold(c.warn("? "))
      : kind === "shell"
        ? c.bold(c.warn("! "))
        : c.bold(c.accent("❯ "));
  const cont = "  ";
  const placeholder =
    kind === "ask"
      ? "y / N（Enter 确认，Esc 取消）"
      : kind === "shell"
        ? "shell 命令 · Enter 执行 · 删空或 Esc 退出"
        : "输入消息 · @ 文件 · / 命令 · Ctrl+J 换行";
  const paint = kind === "shell" ? c.warn : c.text;
  const paintPlaceholder = (s: string): string =>
    c.placeholder(truncate(s, Math.max(0, contentW - 1)));
  const empty = buf.text === "";

  for (let v = scroll; v < Math.min(scroll + viewH, total); v++) {
    const line = layout.lines[v] as VisualLine;
    const isCursorLine = v === layout.cursorRow;
    const head = v === 0 ? prefix : cont;
    const body =
      empty && v === 0
        ? `${c.inverse(" ")}${paintPlaceholder(placeholder)}`
        : this.paintInputLine(line, isCursorLine ? layout.cursorIndex - line.start : null, contentW, paint);
    rows.push(boxRow(width, `${head}${body}`, "", { border: linePaint, bg: innerBg }));
  }

  if (rows.length === 1) {
    const body = `${c.inverse(" ")}${paintPlaceholder(placeholder)}`;
    rows.push(boxRow(width, `${prefix}${body}`, "", { border: linePaint, bg: innerBg }));
  }

  rows.push(boxBottom(width, linePaint));
  const cursorLine = Math.max(0, layout.cursorRow - scroll);
  return {
    rows,
    cursorRow: 1 + cursorLine,
    cursorCol: 4 + Math.min(layout.cursorCol, contentW),
  };
}

/** 单行输入渲染 + 光标反显（layout 已给出码点下标，不再二次换算显示列）。 */
export function paintInputLine(
  this: Composer,
  line: VisualLine,
  cursorIdx: number | null,
  _contentW: number,
  paint: (s: string) => string = c.text,
): string {
  const chars = [...line.text];
  if (cursorIdx === null) return paint(line.text);
  const idx = Math.max(0, Math.min(chars.length, cursorIdx));
  const before = chars.slice(0, idx).join("");
  const at = chars[idx];
  const after = chars.slice(idx + 1).join("");
  const cursorCell = idx < chars.length ? c.inverse(at as string) : c.inverse(" ");
  return paint(before) + cursorCell + paint(after);
}

/** 顶边框封装：保留方法签名供外部与浮层复用。 */
export function topRule(
  this: Composer,
  width: number,
  label: string | TitleView | null,
  busy = false,
  paint: ((s: string) => string) | null = null,
): string {
  const border = paint ?? c.border;
  if (!label) return boxTop(width, { border });
  return boxTop(width, { left: formatRightTitle(label, busy), border });
}

/** 纯文本 label 的顶边框兜底。 */
export function ruleWithPlainLabel(
  this: Composer,
  width: number,
  text: string,
  line: (s: string) => string = c.border,
): string {
  const safe = truncate(text, Math.max(4, width - 8));
  return boxTop(width, { right: c.muted(safe), border: line });
}

/** 当前标题视图：优先动画器，其次旧的 string/TitleView 注入点。 */
export function titleView(this: Composer): string | TitleView | null {
  const anim = this.titleAnimator?.getView();
  if (anim) return anim.text === "" ? null : anim;
  const raw = this.deps.getTitle?.();
  if (!raw) return null;
  if (typeof raw === "string") {
    const t = raw.trim();
    return t === "" ? null : t;
  }
  return raw.text.trim() === "" ? null : raw;
}
