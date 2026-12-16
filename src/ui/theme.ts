/**
 * 现代 TUI 主题与等宽字符框渲染层。
 * 全部使用 24 位真彩色（38;2 / 48;2），默认主题为暖炭陶墨（carbon），
 * 支持通过 setTheme() / `/theme` 在 carbon（暖炭陶墨）、obsidian（曜石微光）、
 * daylight（日光纸白）之间即时切换。
 */
import { homedir } from "node:os";
import { VERSION } from "../cli/version.ts";
import {
  DEFAULT_THEME,
  THEME_PALETTES,
  normalizeThemeName,
  type Rgb,
  type ThemeName,
  type ThemePalette,
} from "./themes.ts";

export {
  DEFAULT_THEME,
  THEME_LIST,
  THEME_PALETTES,
  normalizeThemeName,
  persistThemeSetting,
  themeMeta,
  type Rgb,
  type ThemeMeta,
  type ThemeName,
  type ThemePalette,
} from "./themes.ts";

const esc = "\x1b[";
const RESET = `${esc}0m`;

function fg(r: number, g: number, b: number): string {
  return `${esc}38;2;${r};${g};${b}m`;
}
function bg(r: number, g: number, b: number): string {
  return `${esc}48;2;${r};${g};${b}m`;
}

export const colorEnabled = (): boolean => {
  if (process.env.NO_COLOR) return false;
  if (process.env.FORCE_COLOR) return true;
  return process.stdout.isTTY === true;
};

let activeTheme: ThemeName = DEFAULT_THEME;

/** 当前生效调色板（setTheme 时原地更新，所有导入方即时联动）。 */
export const palette: ThemePalette = { ...THEME_PALETTES[DEFAULT_THEME] };

/** 获取当前主题规范名。 */
export function getTheme(): ThemeName {
  return activeTheme;
}

/** 切换当前主题（支持别名与中文名；非法值回退默认 carbon 并返回最终主题名）。 */
export function setTheme(name: string | undefined | null): ThemeName {
  const next = normalizeThemeName(name) ?? DEFAULT_THEME;
  activeTheme = next;
  Object.assign(palette, THEME_PALETTES[next]);
  return next;
}

type Role = keyof ThemePalette;

const wrap = (role: Role) => (s: string): string =>
  colorEnabled() ? `${fg(...palette[role])}${s}${RESET}` : s;

/**
 * tier → RGB。
 * `deep_reasoning` 用鸢尾紫（解耦报错红）、`fast` 青蓝、`balanced` 品牌主色、`default` 中性次级。
 */
export function tierRgb(tier: string): Rgb {
  switch (tier) {
    case "deep_reasoning":
    case "deep":
      return palette.tierDeep;
    case "fast":
      return palette.tierFast;
    case "default":
    case "auto":
      return palette.tierDefault;
    default:
      return palette.phosphor;
  }
}

function tierBgRgb(tier: string): Rgb {
  switch (tier) {
    case "deep_reasoning":
    case "deep":
      return palette.bgViolet;
    case "fast":
      return palette.bgInfo;
    case "default":
    case "auto":
      return palette.bgSel;
    default:
      return palette.bgBrand;
  }
}

/** 整行/局部背景色块：内部若有 RESET（\x1b[0m），重置后补回当前背景色以免色带断裂。 */
function applyBg(bgRgb: Rgb, s: string): string {
  if (!colorEnabled()) return s;
  const code = bg(...bgRgb);
  return `${code}${s.replaceAll(RESET, `${RESET}${code}`)}${RESET}`;
}

export const c = {
  reset: RESET,

  // 语义角色
  accent: wrap("phosphor"),
  dim: wrap("dimGreen"),
  border: wrap("dimGreen"),
  mid: wrap("midGreen"),
  ink2: wrap("midGreen"),
  bright: wrap("iceGreen"),
  faint: wrap("deadGreen"),
  muted: wrap("grey"),
  text: wrap("white"),

  ok: wrap("okTeal"),
  warn: wrap("amber"),
  err: wrap("red"),
  tool: wrap("cyan"),
  info: wrap("cyan"),
  think: wrap("grey"),
  accentMagenta: wrap("magenta"),
  violet: wrap("magenta"),
  matrix: wrap("phosphor"),
  synKw: wrap("synKw"),
  synStr: wrap("synStr"),
  synNum: wrap("synNum"),
  synCom: wrap("synCom"),

  tier: (tier: string, s: string): string =>
    colorEnabled() ? `${fg(...tierRgb(tier))}${s}${RESET}` : s,

  /** 真实 ANSI 空格色块标签，如 ` balanced `、` deep_reasoning `。 */
  tierBadge: (tier: string, label?: string): string => {
    const text = ` ${label ?? tier} `;
    if (!colorEnabled()) return `[${label ?? tier}]`;
    return `${bg(...tierBgRgb(tier))}${fg(...tierRgb(tier))}${esc}1m${text}${RESET}`;
  },

  /** 行内代码柔和背景块。 */
  inlineCode: (s: string): string =>
    colorEnabled() ? `${bg(...palette.bgCode)}${fg(...palette.codeFg)} ${s} ${RESET}` : `\`${s}\``,

  /** Diff 增删行色带。 */
  diffAdd: (s: string): string =>
    colorEnabled() ? `${bg(...palette.bgDiffAdd)}${fg(...palette.diffAddFg)}${s}${RESET}` : s,
  diffDel: (s: string): string =>
    colorEnabled() ? `${bg(...palette.bgDiffDel)}${fg(...palette.diffDelFg)}${s}${RESET}` : s,

  /** 表面背景色带（用于用户回合、输入区、菜单选中行）。 */
  bgBand: (s: string): string => applyBg(palette.bgBand, s),
  bgSel: (s: string): string => applyBg(palette.bgSel, s),
  bgWarn: (s: string): string => applyBg(palette.bgWarn, s),
  bgChip: (bgRole: "bgBrand" | "bgViolet" | "bgInfo" | "bgWarn" | "bgErr" | "bgSel", fgRole: Role, s: string): string =>
    colorEnabled() ? `${bg(...palette[bgRole])}${fg(...palette[fgRole])}${esc}1m${s}${RESET}` : s,

  bold: (s: string): string => (colorEnabled() ? `${esc}1m${s}${RESET}` : s),
  dimAttr: (s: string): string => (colorEnabled() ? `${esc}2m${s}${RESET}` : s),
  placeholder: (s: string): string =>
    colorEnabled() ? `${fg(...palette.grey)}${esc}2m${s}${RESET}` : s,
  italic: (s: string): string => (colorEnabled() ? `${esc}3m${s}${RESET}` : s),
  inverse: (s: string): string => (colorEnabled() ? `${esc}7m${s}${RESET}` : s),
  onAccent: (s: string): string =>
    colorEnabled() ? `${bg(...palette.bgBrand)}${fg(...palette.phosphor)}${esc}1m${s}${RESET}` : s,

  raw: { fg, bg, RESET },
};

/** 呼吸式闪烁的 Matrix 字符序列。 */
export const GLYPHS = [
  "0", "1", "ｦ", "ｧ", "ｨ", "ｩ", "ｪ", "ｫ", "ｲ", "ｭ",
  "ﾐ", "ﾋ", "ﾉ", "ﾘ", "ﾔ", "ﾕ", "ｶ", "ﾁ", "ﾈ",
  "ﾂ", "ﾃ", "ﾍ", "ﾒ", "ﾆ", "ﾃ",
] as const;

/** 随机磷光字符（用于 spinner / 装饰）。 */
export function glyph(): string {
  return GLYPHS[Math.floor(Math.random() * GLYPHS.length)] ?? "0";
}

/** 生成一条水平分隔线。 */
export function rule(width = 64, ch = "─"): string {
  return c.border(ch.repeat(Math.max(0, width)));
}

/* ------------------------------------------------------------------ */
/* 等宽字符框与双端填充原语（Banner / Composer / 所有浮层共享 0px 对齐） */
/* ------------------------------------------------------------------ */

/** 截断带 ANSI 的文本到 maxCols 显示列（不切断转义序列）。 */
function clipAnsi(s: string, maxCols: number): string {
  if (maxCols <= 0) return "";
  if (displayWidth(s) <= maxCols) return s;
  const plain = s.replace(ANSI_ESCAPE, "");
  return truncate(plain, maxCols);
}

/**
 * 把左右两段文本填入严格等于 width 列的单行（可选整行 ANSI 背景色带）。
 * 保证去 ANSI 后 displayWidth === width（绝不超宽、绝不缩水）。
 */
export function fillRow(width: number, left: string, right = "", bgRgb?: Rgb): string {
  const w = Math.max(1, Math.floor(width));
  let r = right;
  let rw = displayWidth(r);
  if (rw > w - 2) {
    r = rw > 0 ? clipAnsi(r, Math.max(0, w - 2)) : "";
    rw = displayWidth(r);
  }
  const availLeft = Math.max(0, w - rw - (rw > 0 ? 1 : 0));
  const l = displayWidth(left) <= availLeft ? left : clipAnsi(left, availLeft);
  const lw = displayWidth(l);
  const gap = Math.max(0, w - lw - rw);
  const line = `${l}${" ".repeat(gap)}${r}`;
  return bgRgb ? applyBg(bgRgb, line) : line;
}

/**
 * 全宽顶边框：`╭─ <left> ────── <right> ─╮`（或无标签 `╭──────╮`）。
 * 严格保证去 ANSI 后 displayWidth === width。
 */
export function boxTop(
  width: number,
  opts: { left?: string; right?: string; border?: (s: string) => string } = {},
): string {
  const w = Math.max(4, Math.floor(width));
  const paint = opts.border ?? c.border;
  let left = opts.left ?? "";
  let right = opts.right ?? "";
  let lw = displayWidth(left);
  let rw = displayWidth(right);

  const need = (): number => (lw > 0 ? 4 + lw : 1) + (rw > 0 ? 4 + rw : 1);
  if (rw > 0 && need() + 1 > w) {
    right = "";
    rw = 0;
  }
  if (lw > 0 && need() + 1 > w) {
    left = clipAnsi(left, Math.max(1, w - 6));
    lw = displayWidth(left);
  }

  const lPart = lw > 0 ? `${paint("╭─")} ${left} ` : paint("╭");
  const rPart = rw > 0 ? ` ${right} ${paint("─╮")}` : paint("╮");
  const fixedW = (lw > 0 ? 4 + lw : 1) + (rw > 0 ? 4 + rw : 1);
  const dashes = Math.max(0, w - fixedW);
  return `${lPart}${paint("─".repeat(dashes))}${rPart}`;
}

/**
 * 全宽内容行：`│ <left ... right> │`（内宽 = width - 4，总宽严格等于 width）。
 */
export function boxRow(
  width: number,
  left: string,
  right = "",
  opts: { border?: (s: string) => string; bg?: Rgb } = {},
): string {
  const w = Math.max(4, Math.floor(width));
  const paint = opts.border ?? c.border;
  const innerW = Math.max(0, w - 4);
  const body = fillRow(innerW, left, right, opts.bg);
  const pad = opts.bg ? applyBg(opts.bg, " ") : " ";
  return `${paint("│")}${pad}${body}${pad}${paint("│")}`;
}

/** 全宽底边框：`╰──────╯`（总宽严格等于 width）。 */
export function boxBottom(width: number, border: (s: string) => string = c.border): string {
  const w = Math.max(2, Math.floor(width));
  return border(`╰${"─".repeat(w - 2)}╯`);
}

/* ------------------------------------------------------------------ */
/* 启动横幅（与输入框 100% 同宽，大写 NEO v<VERSION>）                  */
/* ------------------------------------------------------------------ */

const BANNER_FALLBACK_WIDTH = 80;
const BANNER_BOX_MIN_WIDTH = 40;
const BANNER_HINT_SHORT = "/help · ? · Shift+Tab";
const BANNER_HINT_RICH_PARTS = [
  ["/help", " 命令"],
  ["?", " 快捷键"],
  ["Shift+Tab", " 切模式"],
] as const;
const BANNER_HINT = "/help 查看命令 · ? 快捷键 · Shift+Tab 切换模式";

export type BannerOptions = {
  model: string;
  baseUrl: string;
  providerName?: string;
  modelTier?: string;
  columns?: number;
  cwd?: string;
  toolCount?: number;
  mcpServerCount?: number;
  home?: string;
  verbose?: boolean;
  /** 可选：右上角会话与 shell 摘要（如 `Neo#4 · zsh`）。 */
  sessionTag?: string;
};

/** 终端列数 → 卡片外宽（取消 80 列硬顶，与输入框 100% 等宽）。 */
function bannerOuterWidth(columns: number | undefined): number {
  const n = columns;
  return typeof n === "number" && Number.isFinite(n) && n > 20 ? Math.floor(n) : BANNER_FALLBACK_WIDTH;
}

function shortenHomePath(p: string, home: string, max: number): string {
  const flat = p.replace(/\s+/g, " ").trim();
  const h = home.replace(/\/+$/, "");
  let s = flat;
  if (h !== "" && (flat === h || flat.startsWith(`${h}/`))) s = `~${flat.slice(h.length)}`;
  if (displayWidth(s) <= max) return s;
  const parts = s.split("/");
  if (parts.length <= 2) return truncate(s, max);
  const tail = parts.at(-1) ?? "";
  const head = parts.slice(0, 2).join("/");
  const short = `${head}/…/${tail}`;
  return displayWidth(short) <= max ? short : truncate(`${head}/…`, max);
}

type BannerField = { label: string; value: string };

function bannerFields(opts: BannerOptions): BannerField[] {
  const fields: BannerField[] = [];
  if (opts.providerName !== undefined) {
    const tier = opts.modelTier ? ` [${opts.modelTier}]` : "";
    fields.push({ label: "provider", value: `${opts.providerName}${tier}` });
  }
  fields.push({ label: "model", value: opts.model });
  fields.push({ label: "endpoint", value: hostOf(opts.baseUrl) });
  fields.push({ label: "cwd", value: opts.cwd ?? process.cwd() });
  return fields;
}

function bannerToolsSummary(opts: BannerOptions): string {
  return `${opts.toolCount ?? 0} tools · ${opts.mcpServerCount ?? 0} MCP`;
}

/** 首行左侧：大写 NEO 品牌主色 + 版本号。 */
function bannerTitle(): string {
  return `${c.bold(c.accent("NEO"))} ${c.muted(`v${VERSION}`)}`;
}

function wrapByWidth(s: string, max: number, sep = " · "): string[] {
  if (displayWidth(s) <= max) return [s];
  const parts = s.split(sep);
  const out: string[] = [];
  let cur = "";
  for (const part of parts) {
    const next = cur === "" ? part : `${cur}${sep}${part}`;
    if (cur !== "" && displayWidth(next) > max) {
      out.push(cur);
      const resumed = `${sep.trimStart()}${part}`;
      cur = displayWidth(resumed) <= max ? resumed : part;
    } else {
      cur = next;
    }
  }
  if (cur !== "") out.push(cur);
  return out.flatMap((l) => (displayWidth(l) <= max ? [l] : [truncate(l, max)]));
}

function slimHintLine(room: number): string {
  const richPlain = BANNER_HINT_RICH_PARTS.map(([k, d]) => `${k}${d}`).join("  ·  ");
  if (displayWidth(richPlain) <= room) {
    return BANNER_HINT_RICH_PARTS
      .map(([k, d]) => `${c.bold(c.ink2(k))}${c.muted(d)}`)
      .join(c.faint("  ·  "));
  }
  return c.muted(BANNER_HINT_SHORT);
}

function bannerSlim(opts: BannerOptions): string {
  const width = bannerOuterWidth(opts.columns);
  const home = opts.home ?? homedir();
  const cwdFull = opts.cwd ?? process.cwd();
  const tier = opts.modelTier;
  const lines: string[] = [];
  if (width < BANNER_BOX_MIN_WIDTH) {
    const cwd = shortenHomePath(cwdFull, home, 1024);
    const tierText = tier ? ` [${tier}]` : "";
    lines.push(opts.sessionTag ? `${bannerTitle()} ${c.faint(`· ${opts.sessionTag}`)}` : bannerTitle());
    lines.push(`${c.bold(c.text(opts.model))}${tierText ? ` ${c.tier(tier!, tierText.trim())}` : ""}${c.faint(" · ")}${c.ink2(cwd)}`);
    lines.push(c.muted(BANNER_HINT_SHORT));
  } else {
    const room = width - 4;
    const tierBadge = tier ? `  ${c.tierBadge(tier)}` : "";
    const modelStr = c.bold(c.text(opts.model));
    const sep = c.faint("  ·  ");
    const fixedW = displayWidth(modelStr) + displayWidth(tierBadge) + displayWidth(sep);
    const cwdRoom = Math.max(1, room - fixedW);
    const cwd = shortenHomePath(cwdFull, home, cwdRoom);
    const identity = `${modelStr}${tierBadge}${sep}${c.ink2(cwd)}`;
    const tag = opts.sessionTag ? c.muted(opts.sessionTag) : "";

    lines.push(boxTop(width));
    lines.push(boxRow(width, bannerTitle(), tag, { bg: palette.bgBand }));
    lines.push(boxRow(width, identity, "", { bg: palette.bgBand }));
    lines.push(boxRow(width, slimHintLine(room), "", { bg: palette.bgBand }));
    lines.push(boxBottom(width));
  }
  lines.push(" ");
  return lines.join("\n");
}

/**
 * 启动横幅：与输入框 100% 同宽，大写 NEO v<VERSION>，`< 40` 列退化无框。
 */
export function banner(opts: BannerOptions): string {
  if (!opts.verbose) return bannerSlim(opts);
  const width = bannerOuterWidth(opts.columns);
  const home = opts.home ?? homedir();
  const fields = bannerFields(opts);
  const lines: string[] = [];

  if (width < BANNER_BOX_MIN_WIDTH) {
    lines.push(bannerTitle());
    for (const f of fields) {
      const value = f.label === "cwd" ? shortenHomePath(f.value, home, 1024) : f.value;
      lines.push(`${c.muted(`${f.label} `)}${c.text(value)}`);
    }
    lines.push(c.muted(BANNER_HINT));
    lines.push(c.muted(bannerToolsSummary(opts)));
  } else {
    const room = width - 4;
    const labelWidth = Math.max(...fields.map((f) => displayWidth(f.label)));
    const valueMax = Math.max(0, room - labelWidth - 1);
    const tag = opts.sessionTag ? c.muted(opts.sessionTag) : "";
    lines.push(boxTop(width));
    lines.push(boxRow(width, bannerTitle(), tag, { bg: palette.bgBand }));
    for (const f of fields) {
      const label = c.muted(padEndW(f.label, labelWidth));
      const rawValue = f.label === "cwd"
        ? shortenHomePath(f.value, home, valueMax)
        : truncate(f.value, valueMax);
      lines.push(boxRow(width, `${label} ${c.text(rawValue)}`, "", { bg: palette.bgBand }));
    }
    for (const hint of wrapByWidth(BANNER_HINT, room)) {
      lines.push(boxRow(width, c.muted(hint), "", { bg: palette.bgBand }));
    }
    lines.push(boxRow(width, c.muted(truncate(bannerToolsSummary(opts), room)), "", { bg: palette.bgBand }));
    lines.push(boxBottom(width));
  }
  lines.push(" ");
  return lines.join("\n");
}

/** 从 URL 中提取 host，用于展示。 */
export function hostOf(u: string): string {
  try {
    return new URL(u).host;
  } catch {
    return u;
  }
}

const ANSI_ESCAPE =
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-_]|\x1b/g;

const ZERO_WIDTH = /\p{Mn}|\p{Me}|\p{Cf}/u;

function isEmojiBase(cp: number): boolean {
  return (
    (cp >= 0x1f000 && cp <= 0x1faff) ||
    (cp >= 0x1f1e6 && cp <= 0x1f1ff) ||
    (cp >= 0x1f3fb && cp <= 0x1f3ff)
  );
}

export function charWidth(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  if (cp < 0x20 || cp === 0x7f) return 0;
  if (cp === 0x200b || cp === 0x200d) return 0;
  if (cp >= 0xfe00 && cp <= 0xfe0f) return 0;
  if (cp === 0x20e3) return 0;
  if (ZERO_WIDTH.test(ch)) return 0;
  if (isEmojiBase(cp)) return 2;
  return (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6)
    ? 2
    : 1;
}

const SEGMENTER: { segment(input: string): Iterable<{ segment: string }> } | null =
  typeof Intl !== "undefined" && "Segmenter" in Intl
    ? (new (Intl as unknown as { Segmenter: new (l?: string, o?: { granularity: string }) => { segment(input: string): Iterable<{ segment: string }> } }).Segmenter(undefined, { granularity: "grapheme" }))
    : null;

export function graphemes(s: string): string[] {
  if (SEGMENTER) return Array.from(SEGMENTER.segment(s), (x) => x.segment);
  return Array.from(s);
}

export function graphemeWidth(g: string): number {
  const cps = Array.from(g);
  if (cps.length === 0) return 0;
  if (cps.length === 1) return charWidth(cps[0] as string);
  if (cps.length === 2 && cps.every((ch) => {
    const cp = ch.codePointAt(0) ?? 0;
    return cp >= 0x1f1e6 && cp <= 0x1f1ff;
  })) return 2;
  const hasVs16 = cps.includes("\ufe0f");
  const hasZwj = cps.includes("\u200d");
  const emojiBase = cps.some((ch) => isEmojiBase(ch.codePointAt(0) ?? 0));
  const allZero = cps.every((ch) => charWidth(ch) === 0);
  if (allZero) return 0;
  if (hasVs16 || hasZwj || emojiBase) return 2;
  return charWidth(cps[0] as string);
}

export function displayWidth(s: string): number {
  let w = 0;
  for (const g of graphemes(s.replace(ANSI_ESCAPE, ""))) w += graphemeWidth(g);
  return w;
}

export function padEndW(s: string, width: number): string {
  const pad = width - displayWidth(s);
  return pad > 0 ? s + " ".repeat(pad) : s;
}

export function truncate(s: string, max: number): string {
  if (!Number.isFinite(max) || max <= 0) return "";
  if (displayWidth(s) <= max) return s;
  const budget = max - 1;
  let out = "";
  let w = 0;
  for (const g of graphemes(s.replace(ANSI_ESCAPE, ""))) {
    const cw = graphemeWidth(g);
    if (w + cw > budget) break;
    out += g;
    w += cw;
  }
  return `${out}…`;
}

export function fitPrompt(prompt: string, maxCols: number): string {
  const flat = prompt.replace(/\s+/g, " ").trim();
  return truncate(flat, maxCols);
}

export function listColumns(width?: number): number {
  return typeof width === "number" && Number.isFinite(width) && width > 20 ? Math.floor(width) : 80;
}

export function fitAfterPrefix(prefix: string, text: string, width?: number): string {
  const room = Math.max(4, listColumns(width) - displayWidth(prefix));
  return fitPrompt(text, room);
}
