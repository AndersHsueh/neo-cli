/**
 * tui/status.ts — 底部常驻状态行：左右双区拼装 + 宽度降级。
 *
 * 纯函数，无 IO：输入是快照，输出是**可直接写终端的一行**（不折行是硬约束）。
 *
 * 左右双区版式（宽屏中间弹性空格对齐，窄屏退回 ` · ` 紧凑连接）：
 *   左区：`acme-api v1.4.2 · ⎇ main · glm-5.3-flash · balanced · ask [· Concise]`
 *   右区：`✓2/5 · 12k tok·主 · 0:42 · ctx ━━─── 42% [· ⇥ 1 排队]`
 *
 * 说明：
 *  - `projectLabel` 为当前打开项目的名称与版本号（如 `acme-api v1.4.2` 或目录名），
 *    不再重复展示 neo 自身版本号（工具版本号只在顶部 Banner 的 `NEO vX.Y.Z` 显示）；
 *  - 兼容旧调用方仅传 `version` 时，仍展示 `v<version>`。
 *  - 宽度不足时按 priority 从低到高丢字段（style 25 → queue 30 → todos 35 → tokens 40 →
 *    branch 50 → elapsed 60 → mode 80 → project/version 85 → tier 90），`model` 与 `ctx` 保底。
 */
import { clock, fixed1, rounded } from "../ui/format.ts";
import { displayWidth, truncate } from "../ui/theme.ts";
import { displayModeName } from "./permissionMode.ts";

export interface StatusSnapshot {
  /** 当前打开项目的名称与版本（如 `acme-api v1.4.2` 或 `notes`）。优先于旧 `version` 字段。 */
  projectLabel?: string | null;
  /** 兼容旧字段：仅当未提供 `projectLabel` 时显示为 `v<version>`。 */
  version?: string;
  /** 模型名，如 "glm-5.3-flash"。 */
  model: string;
  /** 档位，如 "balanced"。 */
  tier: string;
  /** 权限模式（规范名 ask / auto-edit / auto-all / plan）。 */
  mode?: string;
  /** 交互规划态（issue #14）：true 时 mode 段显示 `planning · 规划中`。 */
  planning?: boolean;
  /** Debug 模式（issue #99）：true 时 mode 段显示 `debugging · 排障中`。 */
  debugging?: boolean;
  /** 当前输出风格专名（issue #73）。Default / 空串不显示。 */
  outputStyle?: string | null;
  /** git 分支；null / 空 = 不显示。 */
  branch?: string | null;
  /** 上下文占用比 0..1（>1 允许，显示时 clamp 并显示 ">100%"）。 */
  ctxUsage: number;
  /** 本轮已跑时长（ms）。 */
  elapsedMs: number;
  /** 是否在 turn 中。 */
  active: boolean;
  /** 累计 prompt+completion token 数。 */
  tokensTotal: number;
  /** 排队消息数；>0 时追加 `⇥ N 排队`。 */
  queueCount?: number;
  /** 待办短摘要（issue #10），如 `✓2/5`。 */
  todosSummary?: string | null;
  /** 终端列数。 */
  width: number;
}

export interface StatusSegment {
  text: string;
  role: "accent" | "dim" | "muted" | "warn" | "text" | "tool" | "tier";
  priority: number;
}

const SEP = " · ";
const BAR_CELLS = 5;
const ELLIPSIS_WIDTH = 1;

type Kind =
  | "project"
  | "version"
  | "branch"
  | "model"
  | "tier"
  | "mode"
  | "style"
  | "todos"
  | "tokens"
  | "elapsed"
  | "ctx"
  | "queue";

interface Built {
  kind: Kind;
  zone: "left" | "right";
  seg: StatusSegment;
}

/** 时长：<1h 用 `m:ss`，>=1h 用 `h:mm:ss`；负值按 0。 */
export function formatElapsed(ms: number): string {
  return clock(ms / 1000);
}

/** token 数：一位小数档 / 整数档交替推进到 P。 */
export function formatTokens(n: number): string {
  const v = Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
  if (v < 1_000) return String(v);
  if (v < 10_000) return `${fixed1(v / 1_000)}k`;
  if (v < 1_000_000) {
    const k = rounded(v / 1_000);
    return k >= 1_000 ? `${(v / 1_000_000).toFixed(1)}M` : `${k}k`;
  }
  if (v < 10_000_000) return `${fixed1(v / 1_000_000)}M`;
  if (v < 1_000_000_000) {
    const m = rounded(v / 1_000_000);
    return m >= 1_000 ? `${(v / 1_000_000_000).toFixed(1)}G` : `${m}M`;
  }
  if (v < 10_000_000_000) return `${fixed1(v / 1_000_000_000)}G`;
  if (v < 1_000_000_000_000) {
    const g = rounded(v / 1_000_000_000);
    return g >= 1_000 ? `${(v / 1_000_000_000_000).toFixed(1)}T` : `${g}G`;
  }
  if (v < 10_000_000_000_000) return `${fixed1(v / 1_000_000_000_000)}T`;
  if (v < 1_000_000_000_000_000) {
    const t = rounded(v / 1_000_000_000_000);
    return t >= 1_000 ? `${(v / 1_000_000_000_000_000).toFixed(1)}P` : `${t}T`;
  }
  if (v < 10_000_000_000_000_000) return `${fixed1(v / 1_000_000_000_000_000)}P`;
  return `${Math.round(v / 1_000_000_000_000_000)}P`;
}

/** 进度条：ratio clamp 到 0..1 后按格数四舍五入。默认 5 格、━ 填充 / ─ 空白。 */
export function progressBar(ratio: number, cells = BAR_CELLS): string {
  const total = Number.isFinite(cells) ? Math.max(0, Math.floor(cells)) : 0;
  const r = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0;
  const filled = Math.round(r * total);
  return "━".repeat(filled) + "─".repeat(total - filled);
}

function ctxPercent(ratio: number): string {
  if (ratio > 1) return ">100%";
  const r = Math.min(1, Math.max(0, ratio));
  return `${Math.round(r * 100)}%`;
}

function build(s: StatusSnapshot): Built[] {
  const out: Built[] = [];
  const add = (
    kind: Kind,
    zone: "left" | "right",
    text: string,
    role: StatusSegment["role"],
    priority: number,
  ): void => {
    out.push({ kind, zone, seg: { text, role, priority } });
  };

  // ---- 左区：项目与环境 + 模型与模式 ----
  const proj = (s.projectLabel ?? "").trim();
  if (proj !== "") {
    add("project", "left", proj, "muted", 85);
  } else if (typeof s.version === "string" && s.version.trim() !== "") {
    add("version", "left", `v${s.version.trim()}`, "muted", 85);
  }

  if (s.branch !== undefined && s.branch !== null && s.branch.trim() !== "") {
    add("branch", "left", `⎇ ${s.branch}`, "muted", 50);
  }

  add("model", "left", s.model, "accent", 100);
  add("tier", "left", s.tier, "tier", 90);

  if (s.planning === true) {
    add("mode", "left", "planning · 规划中", "warn", 80);
  } else if (s.debugging === true) {
    add("mode", "left", "debugging · 排障中", "warn", 80);
  } else if (s.mode !== undefined && s.mode !== "") {
    add("mode", "left", displayModeName(s.mode), "text", 80);
  }

  const styleName = (s.outputStyle ?? "").trim();
  if (styleName !== "" && styleName !== "Default") {
    add("style", "left", styleName, "muted", 25);
  }

  // ---- 右区：进度、用量、耗时、上下文、排队 ----
  const todos = s.todosSummary ?? "";
  if (todos.trim() !== "") add("todos", "right", todos, "muted", 35);

  add("tokens", "right", `${formatTokens(s.tokensTotal)} tok·主`, "muted", 40);
  add("elapsed", "right", formatElapsed(s.elapsedMs), s.active ? "text" : "muted", 60);

  const ratio = Number.isFinite(s.ctxUsage) ? s.ctxUsage : 0;
  add(
    "ctx",
    "right",
    `ctx ${progressBar(ratio)} ${ctxPercent(ratio)}`,
    ratio >= 0.85 ? "warn" : "dim",
    70,
  );

  const queue = s.queueCount ?? 0;
  if (queue > 0) add("queue", "right", `⇥ ${queue} 排队`, "warn", 30);

  return out;
}

/** 字段列表（供测试/调用方检查各段角色与优先级）。 */
export function statusSegments(s: StatusSnapshot): StatusSegment[] {
  return build(s).map((b) => b.seg);
}

function isProtected(kind: Kind): boolean {
  return kind === "model" || kind === "ctx";
}

function clampToMinimum(built: Built[], limit: number): Built[] {
  const model = built.find((b) => b.kind === "model");
  const ctx = built.find((b) => b.kind === "ctx");
  if (!model || !ctx) return built.slice();

  const ctxBudget = Math.max(0, limit - SEP.length);
  const ctxText =
    displayWidth(ctx.seg.text) <= ctxBudget ? ctx.seg.text : truncate(ctx.seg.text, ctxBudget);
  if (ctxText === "") return [];

  const modelBudget = Math.max(0, limit - SEP.length - displayWidth(ctxText));
  if (modelBudget < ELLIPSIS_WIDTH) {
    return [{ ...ctx, seg: { ...ctx.seg, text: ctxText } }];
  }
  const modelText =
    displayWidth(model.seg.text) <= modelBudget
      ? model.seg.text
      : truncate(model.seg.text, modelBudget);

  return [
    { ...model, seg: { ...model.seg, text: modelText } },
    { ...ctx, seg: { ...ctx.seg, text: ctxText } },
  ];
}

function plainJoin(items: Built[]): string {
  return items.map((b) => b.seg.text).join(SEP);
}

/**
 * 渲染成严格不超 width 列的左右双区单行状态栏。
 */
export function renderStatus(
  s: StatusSnapshot,
  paint: (role: StatusSegment["role"], text: string) => string = (_role, text) => text,
): string {
  const built = build(s);
  const limit = Number.isFinite(s.width) ? Math.max(0, Math.floor(s.width)) : 0;

  const minWidthOf = (items: Built[]): number => {
    const left = items.filter((b) => b.zone === "left");
    const right = items.filter((b) => b.zone === "right");
    const lw = displayWidth(plainJoin(left));
    const rw = displayWidth(plainJoin(right));
    if (left.length > 0 && right.length > 0) return lw + SEP.length + rw;
    return lw + rw;
  };

  let keep = built.slice();
  while (minWidthOf(keep) > limit) {
    let dropAt = -1;
    let lowest = Number.POSITIVE_INFINITY;
    for (let i = 0; i < keep.length; i++) {
      const item = keep[i];
      if (!item || isProtected(item.kind)) continue;
      if (item.seg.priority <= lowest) {
        lowest = item.seg.priority;
        dropAt = i;
      }
    }
    if (dropAt === -1) break;
    keep.splice(dropAt, 1);
  }

  if (minWidthOf(keep) > limit) keep = clampToMinimum(built, limit);

  const left = keep.filter((b) => b.zone === "left");
  const right = keep.filter((b) => b.zone === "right");
  const paintedLeft = left.map((b) => paint(b.seg.role, b.seg.text)).join(SEP);
  const paintedRight = right.map((b) => paint(b.seg.role, b.seg.text)).join(SEP);

  if (left.length === 0) return paintedRight;
  if (right.length === 0) return paintedLeft;

  const lw = displayWidth(plainJoin(left));
  const rw = displayWidth(plainJoin(right));
  const gap = limit - lw - rw;
  if (gap >= 2) {
    return `${paintedLeft}${" ".repeat(gap)}${paintedRight}`;
  }
  return `${paintedLeft}${SEP}${paintedRight}`;
}
