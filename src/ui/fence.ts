/**
 * 代码围栏的画法（E4）。
 *
 * 流式（StreamFormatter）和事后（renderMarkdown）共用这一套，
 * 避免一边是 `┌─ … └────`、另一边是 `── … 全宽横线`。
 * 顶边是短标签，底边按宽度封顶，不画厚框。
 */
import { c } from "./theme.ts";
import { highlightCodeLine } from "./syntax.ts";

/** 底边最长列数：再宽的终端也不拉一条横贯全屏的线。 */
const FENCE_RULE_MAX = 80;

export function fenceOpenLine(lang: string): string {
  const label = lang ? ` ${lang} ` : " code ";
  return c.dim(`──${label}`);
}

export function fenceBodyLine(code: string, lang: string, colorize: boolean): string {
  const body = colorize ? highlightCodeLine(code, lang) : code;
  return c.dim("│ ") + body;
}

export function fenceCloseLine(width: number): string {
  const n = Math.max(2, Math.min(Math.trunc(width) || FENCE_RULE_MAX, FENCE_RULE_MAX));
  return c.dim("─".repeat(n));
}
