/**
 * 交互式 Debug 模式（issue #99）。
 *
 * 与规划态（plan-mode.ts）同构：会话态由 Agent 持有，每轮请求前注入一段
 * 临时 system 消息，请求后自动摘除；不写会话级系统提示，避免与
 * noteModelChange 的正则改写互相踩。
 *
 * 但两者有一处本质不同，不要照抄：
 *  - 规划态**借用只读闸门**（effectivePermissionMode 恒为 plan），写盘/执行
 *    工具从清单里摘掉，靠结构性手段阻止「先改了再说」。
 *  - Debug 态**不借用只读闸门**：第 1 阶段要写可逆埋点、要跑复现命令，写与
 *    执行必须可用。它的约束靠「阶段提示 + 可见阶段 + 用户驱动的状态迁移」
 *    实现 —— 模型被明确禁止在拿到运行时证据前提交修复。
 *
 * 三段流程对应 issue 的验收：
 *  hypothesize → 多个根因假设 + 带标记的可逆埋点 + 复现步骤（不许改正式逻辑）
 *  diagnose    → 用埋点输出定位根因、排它验证、做小范围修复（此时还不清理）
 *  cleanup     → 按标记删除本次埋点、保留正式修复、验证（用户确认后退出）
 *
 * 纯逻辑模块：不 import agent 循环、不碰 IO。Agent 与 CLI 各自调用。
 */

/** Debug 流程阶段。done 是终态：离开模式，会话态本身不再存在。 */
export type DebugPhase = "hypothesize" | "diagnose" | "cleanup" | "done";

/** 权限模式字面量，与 agent/types.ts 的 PermissionMode 保持同口径（此处不 import 以免成环）。 */
export type DebugBaseMode = "ask" | "auto-edit" | "auto-all" | "plan";

/**
 * 埋点标记。所有本次调试写入的诊断代码都要带它，清理阶段按它反查 ——
 * 没有唯一标记，「删掉埋点」就只能靠模型回忆，极易留下调试代码。
 */
export const DEBUG_MARKER = "NEO-DEBUG";

export interface DebugSnapshot {
  phase: DebugPhase;
  /** 进入模式时的一句话问题；空串表示用户还没写。 */
  problem: string;
  /** 用户确认复现的次数（含验证复现）。 */
  reproductions: number;
  /** 进入前的权限模式；退出时不改它（Debug 态不借用只读闸门），仅用于展示。 */
  baseMode: DebugBaseMode;
}

export const DEBUG_PHASE_LABEL: Record<DebugPhase, string> = {
  hypothesize: "假设与埋点",
  diagnose: "证据与定点修复",
  cleanup: "清理与验证",
  done: "已结束",
};

/**
 * Debug 会话状态机。
 *
 * 只有四个状态，迁移全部由用户命令驱动（/debug reproduce · /debug clean ·
 * /debug done），模型不能自行推进 —— 取证节奏必须握在用户手里。
 */
export class DebugSession {
  private phaseValue: DebugPhase = "hypothesize";
  private reproductionsValue = 0;

  constructor(
    readonly problem: string,
    readonly base: DebugBaseMode,
  ) {}

  get active(): boolean {
    return this.phaseValue !== "done";
  }

  get phase(): DebugPhase {
    return this.phaseValue;
  }

  get reproductions(): number {
    return this.reproductionsValue;
  }

  snapshot(): DebugSnapshot {
    return {
      phase: this.phaseValue,
      problem: this.problem,
      reproductions: this.reproductionsValue,
      baseMode: this.base,
    };
  }

  /**
   * 用户带着复现结果回来 → 进入取证/修复阶段。
   * 从 hypothesize（首次复现）或 cleanup（验证复现）都允许；重复调用只加计数。
   */
  reproduce(): void {
    if (this.phaseValue === "diagnose" || this.phaseValue === "done") return;
    this.phaseValue = "diagnose";
    this.reproductionsValue += 1;
  }

  /** 用户确认修复后开始清理埋点。还未进入取证阶段时不允许跳过取证。 */
  cleanup(): void {
    if (this.phaseValue === "hypothesize" || this.phaseValue === "done") return;
    this.phaseValue = "cleanup";
  }

  /** 结束模式。 */
  finish(): void {
    this.phaseValue = "done";
  }
}

/* ------------------------------------------------------------------ */
/* 提示词                                                              */
/* ------------------------------------------------------------------ */

/**
 * 每轮请求前注入的 Debug 阶段约束（请求后由循环自动摘除）。
 *
 * 之所以逐阶段给不同的提示，而不是一段通用说明：竞品工作流的关键不是
 * 「有个 Debug 名字」，而是**顺序** —— 没拿证据前不许改正式逻辑，
 * 改完不许把埋点一起留下。阶段提示把这两条钉在每一轮模型请求上。
 */
export function debugModeMessage(s: DebugSnapshot): string {
  const head = [
    "## 当前处于 Debug 模式（交互式 Debug）",
    "",
    `排查目标：${s.problem.trim() || "（用户尚未写明问题，先问清现象、复现条件与期望行为）"}`,
    `当前阶段：${s.phase} · ${DEBUG_PHASE_LABEL[s.phase]}（第 ${s.reproductions} 次复现）`,
    "",
    `埋点约定：本模式新增的每一行诊断代码都要带 \`${DEBUG_MARKER}\` 标记` +
      `（例如在注释里写 \`${DEBUG_MARKER}: 临时探针\`）。`,
    "标记是收尾时清理的唯一依据；没打标记的埋点会被当成正式代码留下。",
  ];

  switch (s.phase) {
    case "hypothesize":
      head.push(
        "",
        "### 阶段 1：假设与埋点 —— 先取证，**不要修**",
        "1. 先读相关文件，列出**至少 2 个**互相排斥的根因假设；每个假设写清「若成立，应该观察到什么」。",
        `2. 只添加**可逆**埋点（日志/计数/快照），全部带 ${DEBUG_MARKER} 标记；不要改正式逻辑，不要顺手重构。`,
        "3. 给用户一组**可照做的复现步骤**：每条写清做什么、看哪份输出、期望看到什么。",
        "4. 把假设、埋点位置、复现步骤用文字列给用户，然后停下来等他们回来 —— 本阶段绝不提交修复。",
        "能自己查证的事实先查；真正需要人拍板的分叉用 ask_user 问，一次一个。",
        "用户复现后回来时，他们会输入 /debug reproduce；不要自己宣布「已修复」。",
      );
      break;
    case "diagnose":
      head.push(
        "",
        "### 阶段 2：用运行时证据定点修复",
        "1. 先读埋点输出与用户给出的运行时证据，逐条对照阶段 1 的假设：哪些被支持、哪些被排除，说明依据。",
        "2. 只锁定**一个**根因；证据不足就明说还缺什么，让用户再复现一次，不要猜着改。",
        "3. 针对根因做**最小范围**修复：只改必要的几行，不顺手翻新无关代码。",
        `4. 此时**暂不清理埋点** —— 先让修复后的代码带着 ${DEBUG_MARKER} 探针跑一遍复现，确认问题消失。`,
        "5. 告诉用户证据指向哪个根因、改了什么、让他们再跑一遍复现；确认后输入 /debug clean。",
      );
      break;
    case "cleanup":
      head.push(
        "",
        "### 阶段 3：清理埋点并验证",
        `1. 搜出本次所有带 ${DEBUG_MARKER} 的行，只删这些临时探针，**保留正式修复**。`,
        "2. 删完再 grep 一次确认没有残留；孤立的探针文件若为空就一并删除。",
        "3. 跑一遍复现或相关测试确认清理没有把修复一起弄坏。",
        "4. 向用户列出：删了哪些埋点、保留了哪些修复、验证结果。完成后输入 /debug done 退出。",
        "若用户中途退出且没走本阶段，必须在回复里明确说明埋点是否还在、如何清理，不能当作没事。",
      );
      break;
    case "done":
      return head.join("\n");
  }
  return head.join("\n");
}

/** 开始实施式的「进入 Debug」提示：进入模式后随首轮用户问题一起钉进历史。 */
export function debugEntryMessage(s: DebugSnapshot): string {
  return [
    "## 已进入 Debug 模式",
    "",
    s.problem.trim() ? `排查目标：${s.problem.trim()}` : "排查目标：（待用户补充现象与复现条件）",
    "按「多个根因假设 → 可逆埋点 → 用户复现 → 运行时证据定点修 → 清理埋点」推进。",
    "阶段 1 严禁提交修复；取证节奏由用户驱动，不要自行跳到下一步。",
  ].join("\n");
}

/** 把状态渲染成给用户在 `/debug`（无参）看的一屏摘要。 */
export function renderDebug(s: DebugSnapshot): string {
  const lines = [
    `Debug 模式：${DEBUG_PHASE_LABEL[s.phase]}（${s.phase}）`,
    s.problem.trim() ? `目标：${s.problem.trim()}` : "目标：（未写明）",
    `已复现：${s.reproductions} 次`,
    "",
  ];
  switch (s.phase) {
    case "hypothesize":
      lines.push(
        "下一步：列出至少 2 个根因假设 + 加带标记的可逆埋点 + 给用户复现步骤。",
        "复现完成后输入 /debug reproduce。",
      );
      break;
    case "diagnose":
      lines.push(
        "下一步：用埋点输出定位唯一根因，做最小范围修复（先别清埋点）。",
        "验证修复后输入 /debug clean。",
      );
      break;
    case "cleanup":
      lines.push(
        `下一步：删除全部 ${DEBUG_MARKER} 埋点，保留正式修复并验证。`,
        "完成后输入 /debug done。",
      );
      break;
    case "done":
      lines.push("已退出 Debug 模式。");
      break;
  }
  lines.push("", "随时可退出：/debug cancel（会说明埋点如何处理）。");
  return lines.join("\n");
}

/** `/debug cancel` 的埋点处置说明 —— 中途退出绝不能静默留下调试代码。 */
export function debugCancelNotice(s: DebugSnapshot): string[] {
  const lines = [
    `已退出 Debug 模式（原权限模式 ${s.baseMode} 不变；本模式从不借用只读闸门）。`,
    `若本次写过带 ${DEBUG_MARKER} 的埋点，它们没有被自动删除：`,
    `  · 想保留现场：用 grep 搜 ${DEBUG_MARKER} 自行定位，或用 /undo 撤销最近的写盘；`,
    "  · 想继续排查：重新 /debug 后可输入 /debug clean，让模型按标记清理。",
    "不会假装已经清理干净 —— 是否删除由你决定。",
  ];
  return lines;
}
