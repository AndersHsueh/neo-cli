/**
 * bootDiagnostics.ts — 启动期诊断的**通道分流**（issue #18）。
 *
 * 背景：启动 TUI 里塞了太多「诊断」——前置能力探测提示、五项能力「未探测到」、
 * 探测写回结果。它们对排障有用，但每次启动都刷在输入框上方，用户读到的是噪音。
 *
 * 分流规则（本模块是唯一实现，index.ts 只调用，不自己拼文案）：
 *  - 诊断与启动期配置告警 → **日志**：`<NEO_LOG_DIR 或 ~/.neo/logs>/boot/<YYYY-MM-DD>.jsonl`，
 *    一行一条 JSON（与 turnDiagnostics 的 turns/*.jsonl 同根）。boot 目录按同一
 *    30 天保留期清理过期 jsonl；写失败不抛、不回落终端。
 *  - TUI 只保留**结果**：真正写进 settings.json 的字段（「已补进 …」）和
 *    生效的上下文窗口（「模型上下文窗口：…」）—— 这两句是「我替你改了什么」，
 *    属于结果而不是诊断，留在 TUI 有价值。
 *
 * 关键约束：写日志失败绝不影响启动（诊断是增强项），也绝不回落到 TUI。
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { dayKey, pruneOldLogFiles, turnLogRoot } from "./turnDiagnostics.ts";

/** 一条启动诊断。`kind` 是稳定枚举，日志消费方按它过滤。 */
export interface BootDiagnostic {
  /** 前置探测提示（「首次使用 … 将探测模型能力…」/「仍有未声明能力…」）。 */
  kind:
    | "probe-intent"
    | "capability-gap"
    | "probe-writeback"
    | "model-window"
    | "output-limit-learned"
    | "output-probe"
    | "prompt-budget"
    | "config-warning";
  /** 纯文本（不含 ANSI）：日志要能 grep，不能带颜色转义。 */
  message: string;
}

/** 日志根目录：与轮次日志同根（NEO_LOG_DIR 可覆盖，测试/多环境隔离）。 */
export function bootLogRoot(env: NodeJS.ProcessEnv = process.env): string {
  return turnLogRoot(env);
}

/** 当日启动诊断文件（`<root>/boot/<YYYY-MM-DD>.jsonl`）。 */
export function bootLogFile(now: Date = new Date(), root = bootLogRoot()): string {
  return join(root, "boot", `${dayKey(now)}.jsonl`);
}

/**
 * 写一条启动诊断。返回落盘路径；失败返回 null（不抛、不回落 TUI）。
 */
export function logBootDiagnostic(
  d: BootDiagnostic,
  opts: { now?: Date; root?: string } = {},
): string | null {
  const now = opts.now ?? new Date();
  const root = opts.root ?? bootLogRoot();
  const file = bootLogFile(now, root);
  try {
    const dir = join(root, "boot");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const entry = {
      version: 1,
      ts: now.toISOString(),
      kind: d.kind,
      message: withoutAnsi(d.message),
    };
    appendFileSync(file, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
    pruneOldLogFiles(dir);
    return file;
  } catch {
    return null;
  }
}

/** 日志要能 grep：去掉 SGR / OSC，不改其余正文。 */
function withoutAnsi(message: string): string {
  return message
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "");
}

/**
 * 启动期配置告警只写 boot 日志。
 * 没有新告警时也按保留期扫一次 boot 目录，安静启动仍能清掉过期文件。
 * 写失败不抛、不回落终端。
 */
export function logStartupConfigWarnings(
  messages: readonly string[],
  opts: { now?: Date; root?: string } = {},
): void {
  for (const message of messages) {
    if (message === "") continue;
    logBootDiagnostic({ kind: "config-warning", message }, opts);
  }
  pruneOldLogFiles(join(opts.root ?? bootLogRoot(), "boot"));
}

/** 前置探测提示的文案（首次使用 / 仍有未声明能力）。纯函数，便于单测。 */
export function formatProbeIntent(provider: string, model: string, missing: string[]): string {
  return missing.length === 5
    ? `首次使用 ${provider}/${model}：为保障效果，将探测模型能力（上下文窗口 / 输出上限 / 视觉 / 工具 / 推理）并补进 settings.json 的空字段。`
    : `${provider}/${model} 仍有未声明能力（${missing.join("、")}），将探测并只补空字段（已手写的值，含 false，不会被覆盖）。`;
}

/** 写回结果文案（TUI 保留：这是「改了什么」，不是诊断）。 */
export function formatWritebackNotice(written: string[]): string {
  return `已补进 settings.json：${written.join("、")}（手写值不会被覆盖）`;
}

/** 上下文窗口文案（TUI 保留：这是本次生效的窗口）。 */
export function formatWindowNotice(tokens: number, source: string): string {
  return `模型上下文窗口：${tokens.toLocaleString()} tokens（${source}）`;
}

/** 「未探测到」诊断的日志前缀：日志里要能一眼看出这是 gap 而不是写回。 */
export function formatGapLogLine(hint: string): string {
  return `能力缺口：${hint}`;
}

/**
 * 「系统提示词放不下预算」的文案（issue #20 收尾）。
 *
 * **归类：TUI 保留 + 写日志**，与本模块其余诊断不同 —— 它不是「网关缺了什么字段」
 * 这类无当下动作的诊断，而是**当前配置的直接后果**：系统提示词塞不进预算，
 * 模型的可用上下文被提示词吃掉一大块。用户当下就能补救：换窗口更大的模型。
 * 不建议在 settings 手写 context_window（issue #104）：models_api 会盖掉手写窗口，
 * 这条建议对本触发场景无效。
 *
 * 纯函数（便于单测）；不含 ANSI。
 */
export function formatOverBudgetNotice(sel: {
  window: number | null;
  source: string | undefined;
  estimatedSystemTokens: number | null;
  budget: number;
}): string {
  const win =
    sel.window !== null
      ? `${sel.window.toLocaleString()} tokens（${sel.source ?? "来源未知"}）`
      : "窗口未知";
  const cost =
    sel.estimatedSystemTokens !== null ? sel.estimatedSystemTokens.toLocaleString() : "?";
  return (
    `系统提示词放不下预算：上下文窗口 ${win}，系统提示词估计 ${cost} > 预算 ${sel.budget.toLocaleString()}。` +
    `可换用窗口更大的模型。`
  );
}

/**
 * 「放不下预算」提示的一次性闸门：同一 provider|model|窗口只放行一次，窗口变了算新事实。
 *
 * 为什么必须有：PromptManager 在 rename、切档、追加项目记忆、工具注册后重建等场景下都会
 * 重新渲染并回调，没有闸门会把同一件事反复说好几遍。
 */
export function makeOverBudgetGate(): (key: {
  provider: string;
  model: string;
  window: number | null;
}) => boolean {
  const seen = new Set<string>();
  return ({ provider, model, window }) => {
    const k = `${provider}|${model}|${window ?? "unknown"}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  };
}

/**
 * 把「放不下预算」选档结果变成一次性提示的决策函数（index.ts 的接线只剩传 sink）。
 *
 * 规则：
 *  - fits=true 一句不说；
 *  - 同 provider|model|窗口只说一次（闸门）；
 *  - 说的时候一定写日志；
 *  - 非交互（-p / 管道）不写 TUI，避免污染 stdout（--output-format json 时 stdout 只留一行 JSON）；
 *  - 启动块尚未输出时先排队，由启动块统一排序（issue #18），之后的直接给 TUI。
 */
export function makeOverBudgetReporter(deps: {
  interactive: boolean;
  /** 取当前 provider/model（模型会在会话中切换，不能在构造时固定）。 */
  current: () => { provider: string; model: string };
  log: (message: string) => void;
  /** 启动块已输出后，直接给用户看的通道。 */
  warn: (message: string) => void;
  /** 启动块是否已输出。 */
  bootBlockPrinted: () => boolean;
}): {
  report: (sel: {
    fits: boolean;
    window: number | null;
    source: string | undefined;
    estimatedSystemTokens: number | null;
    budget: number;
  }) => void;
  /** 启动块排序时取走排队中的提示（取走即清空）。 */
  takePending: () => string | null;
} {
  const gate = makeOverBudgetGate();
  let pending: string | null = null;
  return {
    report(sel) {
      if (sel.fits) return;
      const { provider, model } = deps.current();
      if (!gate({ provider, model, window: sel.window })) return;
      const msg = formatOverBudgetNotice(sel);
      deps.log(msg);
      if (!deps.interactive) return;
      if (!deps.bootBlockPrinted()) {
        pending = msg;
        return;
      }
      deps.warn(msg);
    },
    takePending() {
      const m = pending;
      pending = null;
      return m;
    },
  };
}

/* ------------------------------------------------------------------ */
/* 启动输出顺序（issue #18）                                            */
/* ------------------------------------------------------------------ */

/** 启动时 banner 之后的固定输出块：shell 状态行 / 项目记忆提示 / shell 解析告警。 */
export interface BootLines {
  /** 真实 shell 状态行（`  shell /bin/bash（bash，登录 shell）`）。 */
  shell: string;
  /** 项目记忆提示；没有项目记忆文件时为 null（不输出）。 */
  memory: string | null;
  /** shell 解析告警（可能为空）。 */
  warnings: string[];
}

/**
 * 启动块的行顺序（唯一实现，index.ts 只负责按序输出）。
 *
 * 顺序：**shell 状态行 → 项目记忆提示 → shell 告警**。
 * 为什么告警排在记忆之后：记忆提示必须紧邻真实 shell 状态行的下一行（用户先看清
 * 「在哪跑、用什么 shell」，再看到「带了哪份项目记忆」）；告警插在中间会打断这个
 * 紧邻关系（#18 独立验收 MUST FIX 1）。告警仍然可见，只是不占紧邻位。
 */
export function bootLines(b: BootLines): Array<{ kind: "shell" | "memory" | "warning"; text: string }> {
  const out: Array<{ kind: "shell" | "memory" | "warning"; text: string }> = [
    { kind: "shell", text: b.shell },
  ];
  if (b.memory) out.push({ kind: "memory", text: b.memory });
  for (const w of b.warnings) out.push({ kind: "warning", text: w });
  return out;
}
