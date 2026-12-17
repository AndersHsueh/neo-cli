/**
 * ui/themes.ts — 三套现代 TUI 配色主题与持久化（默认：暖炭陶墨 carbon）。
 *
 * 主题列表：
 *  - carbon   （暖炭陶墨 · 默认）：暖炭底色 + 陶土琥珀强调，长时间阅读零视觉疲劳；
 *  - obsidian （曜石微光）：深曜石中性灰 + 克制翡翠微光，延续 NEO 辨识度；
 *  - daylight （日光纸白）：浅色终端适配，暖纸白 + 深林翠绿。
 *
 * 兼容旧 settings.json 里的 `"theme": "matrix"`：自动映射到 `obsidian`，不报错。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { userSettingsPath } from "../config/settingsPath.ts";

export type Rgb = readonly [number, number, number];

export type ThemeName = "carbon" | "obsidian" | "daylight";

export const DEFAULT_THEME: ThemeName = "carbon";

export interface ThemeMeta {
  name: ThemeName;
  label: string;
  enLabel: string;
  description: string;
}

export const THEME_LIST: readonly ThemeMeta[] = [
  {
    name: "carbon",
    label: "暖炭陶墨",
    enLabel: "Carbon Warm",
    description: "暖炭中性底色 · 陶土琥珀强调（默认）",
  },
  {
    name: "obsidian",
    label: "曜石微光",
    enLabel: "Obsidian Emerald",
    description: "深曜石中性灰 · 克制翡翠微光",
  },
  {
    name: "daylight",
    label: "日光纸白",
    enLabel: "Daylight Paper",
    description: "浅色终端适配 · 暖纸白与深林翠",
  },
];

export interface ThemePalette {
  /** 品牌主强调色（旧名 phosphor，保留字段名兼容外部调用与测试）。 */
  phosphor: Rgb;
  /** 中性结构框线与弱化色（旧名 dimGreen）。 */
  dimGreen: Rgb;
  /** 次级文本 / 路径墨色（旧名 midGreen）。 */
  midGreen: Rgb;
  /** 高亮强调墨色（旧名 iceGreen）。 */
  iceGreen: Rgb;
  /** 最弱元信息 / 耗时（旧名 deadGreen）。 */
  deadGreen: Rgb;
  /** 警告 / shell / debug 琥珀色。 */
  amber: Rgb;
  /** 错误 / auto-all 警示红。 */
  red: Rgb;
  /** 信息 / plan / fast / 只读工具青蓝。 */
  cyan: Rgb;
  /** 深度思考 / advisor / auto-edit 鸢尾紫。 */
  magenta: Rgb;
  /** 正文主墨色（深色主题亮中性、浅色主题深墨）。 */
  white: Rgb;
  /** 思考过程 / 弱提示 / 占位灰。 */
  grey: Rgb;
  /** 成功色（独立于品牌色）。 */
  okTeal: Rgb;
  /** 模型档位色：deep 鸢尾紫 / fast 天青 / default 中性次级。 */
  tierDeep: Rgb;
  tierFast: Rgb;
  tierDefault: Rgb;
  /** TrueColor 表面背景块（ANSI 48;2）。 */
  bgBand: Rgb;
  bgSel: Rgb;
  bgBrand: Rgb;
  bgViolet: Rgb;
  bgInfo: Rgb;
  bgWarn: Rgb;
  bgErr: Rgb;
  bgCode: Rgb;
  codeFg: Rgb;
  bgDiffAdd: Rgb;
  diffAddFg: Rgb;
  bgDiffDel: Rgb;
  diffDelFg: Rgb;
  /** 代码围栏语义语法色。 */
  synKw: Rgb;
  synStr: Rgb;
  synNum: Rgb;
  synCom: Rgb;
}

export const THEME_PALETTES: Record<ThemeName, ThemePalette> = {
  carbon: {
    phosphor: [232, 146, 107],
    dimGreen: [69, 60, 55],
    midGreen: [174, 164, 154],
    iceGreen: [245, 224, 212],
    deadGreen: [91, 84, 78],
    amber: [242, 201, 76],
    red: [235, 87, 87],
    cyan: [104, 181, 232],
    magenta: [194, 155, 240],
    white: [240, 235, 229],
    grey: [125, 116, 108],
    okTeal: [111, 207, 151],
    tierDeep: [194, 155, 240],
    tierFast: [104, 181, 232],
    tierDefault: [174, 164, 154],
    bgBand: [30, 26, 24],
    bgSel: [42, 36, 32],
    bgBrand: [54, 34, 25],
    bgViolet: [42, 33, 56],
    bgInfo: [24, 42, 56],
    bgWarn: [51, 43, 20],
    bgErr: [56, 27, 27],
    bgCode: [38, 33, 30],
    codeFg: [245, 186, 158],
    bgDiffAdd: [25, 46, 34],
    diffAddFg: [139, 224, 174],
    bgDiffDel: [51, 27, 27],
    diffDelFg: [242, 139, 139],
    synKw: [232, 146, 107],
    synStr: [158, 213, 162],
    synNum: [242, 201, 76],
    synCom: [125, 116, 108],
  },
  obsidian: {
    phosphor: [46, 229, 157],
    dimGreen: [51, 65, 85],
    midGreen: [148, 163, 184],
    iceGreen: [186, 247, 222],
    deadGreen: [71, 85, 105],
    amber: [251, 191, 36],
    red: [248, 113, 113],
    cyan: [56, 189, 248],
    magenta: [167, 139, 250],
    white: [230, 237, 243],
    grey: [100, 116, 139],
    okTeal: [52, 211, 153],
    tierDeep: [167, 139, 250],
    tierFast: [56, 189, 248],
    tierDefault: [148, 163, 184],
    bgBand: [21, 28, 38],
    bgSel: [28, 38, 54],
    bgBrand: [18, 51, 41],
    bgViolet: [37, 30, 59],
    bgInfo: [18, 43, 59],
    bgWarn: [51, 40, 18],
    bgErr: [54, 26, 30],
    bgCode: [26, 35, 48],
    codeFg: [165, 243, 252],
    bgDiffAdd: [18, 45, 36],
    diffAddFg: [110, 231, 183],
    bgDiffDel: [48, 24, 28],
    diffDelFg: [252, 165, 165],
    synKw: [125, 211, 252],
    synStr: [196, 181, 253],
    synNum: [252, 211, 77],
    synCom: [100, 116, 139],
  },
  daylight: {
    phosphor: [13, 130, 93],
    dimGreen: [189, 182, 168],
    midGreen: [80, 91, 105],
    iceGreen: [17, 74, 58],
    deadGreen: [154, 163, 176],
    amber: [180, 110, 5],
    red: [196, 54, 54],
    cyan: [11, 111, 179],
    magenta: [107, 69, 194],
    white: [30, 35, 42],
    grey: [122, 133, 148],
    okTeal: [14, 130, 90],
    tierDeep: [107, 69, 194],
    tierFast: [11, 111, 179],
    tierDefault: [80, 91, 105],
    bgBand: [239, 236, 228],
    bgSel: [228, 224, 214],
    bgBrand: [216, 239, 230],
    bgViolet: [232, 225, 247],
    bgInfo: [220, 235, 246],
    bgWarn: [245, 233, 206],
    bgErr: [246, 222, 222],
    bgCode: [234, 230, 221],
    codeFg: [11, 106, 76],
    bgDiffAdd: [222, 240, 232],
    diffAddFg: [11, 106, 74],
    bgDiffDel: [246, 224, 224],
    diffDelFg: [173, 40, 40],
    synKw: [11, 111, 179],
    synStr: [107, 69, 194],
    synNum: [180, 110, 5],
    synCom: [122, 133, 148],
  },
};

const ALIASES: Record<string, ThemeName> = {
  carbon: "carbon",
  warm: "carbon",
  "carbon-warm": "carbon",
  "暖炭陶墨": "carbon",
  "暖炭": "carbon",
  obsidian: "obsidian",
  emerald: "obsidian",
  matrix: "obsidian",
  "曜石微光": "obsidian",
  "曜石": "obsidian",
  daylight: "daylight",
  light: "daylight",
  paper: "daylight",
  "日光纸白": "daylight",
  "纸白": "daylight",
};

/** 规范化主题名（支持中英文与旧配置 matrix 别名）；不认识返回 null。 */
export function normalizeThemeName(raw: string | undefined | null): ThemeName | null {
  if (typeof raw !== "string") return null;
  const key = raw.trim().toLowerCase();
  if (!key) return null;
  return ALIASES[key] ?? null;
}

export function themeMeta(name: ThemeName): ThemeMeta {
  return THEME_LIST.find((t) => t.name === name) ?? THEME_LIST[0]!;
}

/**
 * 把选定主题写回 settings.json（只更新 theme 键，其余原样保留）。
 *
 * issue #167：调用方传入启动时实际载入的那份 settings.json（cfg.settingsPath），
 * 一份 settings.json 都不存在时才落到用户级 ~/.neo/settings.json。
 * 目标文件已存在但 JSON 解析失败、或解析结果不是纯对象（null / 数组 / 基础类型）时，
 * 抛错且不覆盖原文件，由调用方告警。
 */
export function persistThemeSetting(
  theme: ThemeName,
  path: string = userSettingsPath(),
): void {
  let raw: Record<string, unknown> = {};
  if (existsSync(path)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    } catch (e) {
      throw new Error(
        path + " 不是合法 JSON（" + (e instanceof Error ? e.message : String(e)) + "），未覆盖原文件",
      );
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(path + " 的顶层不是 JSON 对象，未覆盖原文件");
    }
    raw = parsed as Record<string, unknown>;
  }
  raw["theme"] = theme;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(raw, null, 2) + "\n", "utf8");
}
