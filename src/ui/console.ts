/**
 * 控制台输出层。
 * 关键约束：readline 在交互模式下一直接管光标，任何非提示符写入都可能打乱行。
 * 因此所有写入都经由 Console 统一处理：流式输出结束后强制补一个换行，
 * 使 readline 的内部行缓冲回到一致状态。
 *
 * v0.2.3：
 *  - 构造注入 `{ stdoutIsTTY, stdinIsTTY, columns, write }`，让 TTY 分支可在 bun test
 *    里直测（项目踩坑约定：不用 mock.module 全局污染）。
 *  - 流式块记录 kind（D1）：收尾时不再由调用方猜「关的是哪个块」。
 *  - 工具调用历史 + 失败详情（D3）；宽度/resize（D2）；Ctrl+C 提示交回 readline（D5）。
 *  - 动画行只有一个持有者：任何「借行」输出（flashNotice / resize）先走
 *    `yieldAnimationLines()`，避免两个计时器抢同一行。
 */
import { c, displayWidth, padEndW, truncate, glyph } from "./theme.ts";
import {
  dotsText,
  nextDots,
  paintTail,
  toolGlyph,
  toolLineSegments,
  toolLineText,
  type ToolLineStatus,
} from "./toolLine.ts";
import {
  MAX_TOOL_HISTORY,
  compactToolResultRows,
  formatOutputLines,
  type ToolCallRecord,
} from "./toolLog.ts";
import { toolBurstSummary, toolPaneRows } from "./toolPane.ts";

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const MATRIX_FRAMES = ["ﾐ", "ﾋ", "ﾉ", "ﾘ", "ﾔ", "ｶ", "ﾁ", "ﾈ"];

export type StreamKind = "reasoning" | "answer" | "tool-args";

/** 构造注入点：默认走真实 stdout/stdin，测试注入收集器。 */
export interface ConsoleDeps {
  /** stdout 是否 TTY（影响紧凑模式与动画）。默认 process.stdout.isTTY。 */
  stdoutIsTTY?: boolean;
  /** stdin 是否 TTY（只影响审批问句）。默认 process.stdin.isTTY。 */
  stdinIsTTY?: boolean;
  /** 终端列数；默认读 process.stdout.columns。 */
  columns?: () => number;
  /**
   * 输出通道。默认 process.stdout.write。
   * 注意：与 SelectDeps.out 是两套（那个还要 on/off resize 事件）；
   * 这里只需 write，保持函数式最小面。
   */
  write?: (s: string) => void;
  /**
   * TTY 下的底部 live 帧桥（v0.3.0）。有 dock 时所有输出改走 dock：
   * 流式行缓冲、工具行 transient、状态条由 composer 负责；非 TTY 不传。
   */
  dock?: ConsoleDock;
  /**
   * 当前档位（v0.4.2 视觉）：由组合根注入 `() => cfg.modelTier`，
   * 让 spinner/工具行/回答前缀在分类切档后自动换色，不需要每个调用点传参。
   */
  getTier?: () => string;
}

/** Console 用到的 dock 子集（structural，避免 ui → tui 的实体依赖）。 */
export interface ConsoleDock {
  writeStream(text: string): void;
  line(text?: string): void;
  blank(): void;
  tool(text: string): void;
  toolPane(rows: string[]): void;
  clearToolPane(): void;
  spinner(text: string | null): void;
  dropActivity(): void;
  finishActivity(): void;
  failTool(detailLines: string[]): void;
  commitLines(lines: string[]): void;
  notice(text: string, ms: number): void;
  resize(): void;
}

export class Console {
  private spinnerTimer: Timer | null = null;
  private spinnerText = "";
  private spinnerFrame = 0;
  private spinnerLineActive = false;
  /** 当前打开的流式块类型（null = 无）。 */
  private streamKind: StreamKind | null = null;
  private asker: ((prompt: string, signal?: AbortSignal) => Promise<string>) | null = null;
  /** 紧凑工具行模式（默认；toolcall_info_details=true 时走旧版详情块）。 */
  private readonly toolCompact: boolean;
  private toolLineActive = false;
  private toolLineTimer: Timer | null = null;
  private toolName = "";
  private toolArgs = "";
  private toolDots = 0;
  private toolStatus: ToolLineStatus = "running";
  private toolError = "";
  /** 当前工具开始时间（无队列槽位时的回退）。 */
  private toolStartedAt = 0;
  /**
   * 已开始、尚未 toolResult 的工具实例（FIFO）。
   * 并行段会连续 toolHeader 再按原序 toolResult；名字必须跟实例走，
   * 不能记在唯一的 toolName 上（E0）。
   */
  private liveTools: Array<{ name: string; args: string; startedAt: number }> = [];
  /**
   * 交互 dock 上同一轮工具阶段的滚动区。
   * 完成的调用只进这里，不进 scrollback；回答开始或回合收尾时收成一行摘要。
   */
  private burst: { done: number; failed: number; recent: string[] } | null = null;
  /** 流式写入是否停在行首。推理块收尾用它避免多空一行。 */
  private streamAtBol = true;
  /** 最近工具调用（含完整输出），供 /last 回看。 */
  private toolHistory: ToolCallRecord[] = [];
  /** 提示符重绘回调（由持有 readline 的一方注入；D5）。 */
  private promptRestorer: (() => void) | null = null;
  private flashTimer: Timer | null = null;
  private readonly dock: ConsoleDock | null;

  constructor(
    private readonly useMatrixSpinner = true,
    toolcallInfoDetails = true,
    private readonly deps: ConsoleDeps = {},
  ) {
    // 紧凑模式只在 TTY 生效：非 TTY（管道 / -p / CI）保留逐行详情，避免动画控制符污染日志。
    this.toolCompact = !toolcallInfoDetails && this.stdoutIsTTY();
    this.dock = deps.dock ?? null;
  }

  private stdoutIsTTY(): boolean {
    return this.deps.stdoutIsTTY ?? process.stdout.isTTY === true;
  }

  private stdinIsTTY(): boolean {
    return this.deps.stdinIsTTY ?? process.stdin.isTTY === true;
  }

  /** 当前档位（无注入时按 balanced；只在交互 TTY 会真正着色）。 */
  private currentTier(): string {
    return this.deps.getTier?.() ?? "balanced";
  }

  private write(s: string): void {
    (this.deps.write ?? ((x: string) => process.stdout.write(x)))(s);
  }

  /** 供 StreamFormatter 复用同一输出通道（正文/代码块也走注入点）。 */
  writeRaw(s: string): void {
    if (s.length > 0) this.streamAtBol = s.endsWith("\n");
    if (this.dock) { this.dock.writeStream(s); return; }
    this.write(s);
  }

  /**
   * 终端宽度。某些环境（PTY 未设置 winsize、CI）下 columns 为 0 或 undefined，
   * 直接参与算术会让 truncate 收到负数宽度 —— 必须夹到合理下限。
   * v0.2.3：回落值 100 → 80（80 列是终端最普遍的默认宽度，100 会系统性地算宽 20 列）。
   */
  private cols(): number {
    const n = this.deps.columns ? this.deps.columns() : process.stdout.columns;
    return typeof n === "number" && n > 20 ? n : 80;
  }

  /** 终端宽度，供块级渲染用。非 TTY 与异常宽度下统一回落 80。 */
  get width(): number {
    return this.cols();
  }

  /** 是否处于底部 live 帧模式（TTY）。showStats 据此决定单行摘要还是三行状态栏。 */
  get hasLiveDock(): boolean {
    return this.dock !== null;
  }

  /** 统一缩进，避免各处自己拼前缀。 */
  indent(body: string, prefix = "│ "): string {
    return body
      .split("\n")
      .map((l) => prefix + l)
      .join("\n");
  }

  // ---------- 动画行所有权 ----------

  /**
   * 把动画行（spinner / 紧凑工具行）收尾成完整行，让出当前行给别的输出。
   *
   * 只有这里能收尾动画行 —— flashNotice / resize / 异常输出都走它，
   * 否则两个计时器会用 `\r\x1b[2K` 抢同一行（v0.2.3 simplify 审查的 critical）。
   */
  private yieldAnimationLines(): void {
    this.finishToolLine();
    this.stopSpinnerOnly();
    if (this.flashTimer) {
      clearTimeout(this.flashTimer);
      this.flashTimer = null;
    }
  }

  // ---------- 紧凑工具行 ----------

  /** 当前工具行的唯一拼装实现（dock / 非 dock / /last 之外的实时路径共用）。 */
  private toolLineNow(includeDots = true): string {
    const seg = toolLineSegments({
      name: this.toolName,
      args: this.toolArgs,
      width: this.cols(),
      ...(includeDots ? { dots: this.toolDots } : {}),
      status: this.toolStatus,
      errorText: this.toolError,
    });
    return toolLineText(
      seg,
      paintTail(seg, this.toolStatus, this.currentTier()),
      this.currentTier(),
    );
  }

  /**
   * 进行中的活动行。单个工具保持 `⚡ name args …`；
   * 多个在飞时只显示数量，避免活动槽把失败安到最后一个工具名上。
   */
  private activityText(): string {
    if (this.liveTools.length > 1) {
      const tier = this.currentTier();
      const label = `${this.liveTools.length} 个工具进行中 ${dotsText(this.toolDots)}`;
      return ` ${c.tier(tier, "⑂")} ${c.muted(label)}`;
    }
    return this.toolLineNow();
  }

  private burstActive(): boolean {
    return this.toolCompact && this.dock !== null;
  }

  private renderToolPane(): void {
    if (!this.dock || !this.burst) return;
    const running = this.liveTools.length > 0 && this.toolLineActive ? this.activityText() : null;
    this.dock.toolPane(toolPaneRows({
      done: this.burst.done,
      failed: this.burst.failed,
      recent: this.burst.recent,
      running,
    }));
  }

  /** 工具阶段结束：一次调用写回原来的紧凑行；两次及以上收成一行摘要。 */
  private collapseToolBurst(): void {
    if (!this.burst || !this.dock) return;
    const { done, failed, recent } = this.burst;
    this.burst = null;
    if (this.toolLineTimer) { clearInterval(this.toolLineTimer); this.toolLineTimer = null; }
    this.toolLineActive = false;
    this.dock.clearToolPane();
    if (done === 1) this.dock.commitLines(recent);
    else if (done >= 2) this.dock.commitLines([c.muted(toolBurstSummary(done, failed))]);
  }

  private renderToolLine(): void {
    if (this.burstActive() && this.burst) {
      this.renderToolPane();
      return;
    }
    if (!this.toolLineActive) return;
    const text = this.activityText();
    if (this.dock) {
      this.dock.tool(text);
      return;
    }
    this.write(`\r\x1b[2K${text}`);
  }

  private ensureToolTimer(): void {
    if (this.toolLineTimer) return;
    this.toolLineTimer = setInterval(() => {
      if (!this.toolLineActive || this.toolStatus !== "running") return;
      this.toolDots = nextDots(this.toolDots);
      this.renderToolLine();
    }, 350);
    this.toolLineTimer.unref?.();
  }

  /** 清掉当前工具行（下一个工具调用覆盖同一行时用，不留换行）。 */
  private clearToolLine(): void {
    if (!this.toolLineActive) return;
    if (this.dock) {
      if (this.toolLineTimer) { clearInterval(this.toolLineTimer); this.toolLineTimer = null; }
      this.toolLineActive = false;
      if (this.burst) this.renderToolPane();
      else this.dock.dropActivity();
      return;
    }
    if (this.toolLineTimer) {
      clearInterval(this.toolLineTimer);
      this.toolLineTimer = null;
    }
    this.toolLineActive = false;
    this.write("\r\x1b[2K");
  }

  /** 结束当前工具行（保留已显示内容并换行）；其它输出前调用。 */
  private finishToolLine(): void {
    if (!this.toolLineActive) return;
    if (this.dock) {
      if (this.toolLineTimer) { clearInterval(this.toolLineTimer); this.toolLineTimer = null; }
      this.toolLineActive = false;
      this.dock.finishActivity();
      return;
    }
    if (this.toolLineTimer) {
      clearInterval(this.toolLineTimer);
      this.toolLineTimer = null;
    }
    this.toolLineActive = false;
    this.write("\n");
  }

  /** 记录一次工具调用（/last 回看的数据源）。 */
  private pushToolCall(rec: ToolCallRecord): void {
    this.toolHistory.push(rec);
    if (this.toolHistory.length > MAX_TOOL_HISTORY) {
      this.toolHistory.splice(0, this.toolHistory.length - MAX_TOOL_HISTORY);
    }
  }

  /** 最近的工具调用，最新在前。/last 用它（内部夹取范围，调用方不必再判）。 */
  recentToolCalls(n = MAX_TOOL_HISTORY): ToolCallRecord[] {
    const k = Math.max(1, Math.min(MAX_TOOL_HISTORY, Math.trunc(n) || 1));
    return this.toolHistory.slice(-k).reverse();
  }

  // ---------- 基础写入 ----------

  line(s = ""): void {
    this.collapseToolBurst();
    if (this.dock) { this.stopSpinner(); this.dock.line(s); return; }
    this.stopSpinner();
    this.write(s + "\n");
  }

  blank(): void {
    this.collapseToolBurst();
    if (this.dock) { this.stopSpinner(); this.dock.blank(); return; }
    this.line("");
  }

  // ---------- Spinner ----------

  startSpinner(text: string): void {
    this.stopSpinner();
    // 非 TTY（管道 / 重定向）下动画只会产生垃圾字符，直接跳过
    if (!this.stdoutIsTTY()) return;
    this.spinnerText = text;
    this.spinnerLineActive = false;
    this.spinnerTimer = setInterval(() => {
      const frames = this.useMatrixSpinner ? MATRIX_FRAMES : FRAMES;
      const f = frames[this.spinnerFrame++ % frames.length] ?? "⠋";
      const tier = this.currentTier();
      if (this.dock) {
        this.dock.spinner(` ${c.tier(tier, "⚡")} ${c.tier(tier, f)} ${c.dim(this.spinnerText)}`);
        return;
      }
      const clear = this.spinnerLineActive ? "\r\x1b[2K" : "";
      this.spinnerLineActive = true;
      this.write(
        clear + ` ${c.tier(tier, "⚡")} ${c.tier(tier, f)} ${c.dim(this.spinnerText)}`,
      );
    }, 90);
    this.spinnerTimer.unref?.();
  }

  updateSpinner(text: string): void {
    this.spinnerText = text;
  }

  stopSpinner(finalLine?: string): void {
    // 还有未收尾的工具：活动行只是进行中快照。先丢掉，结果卡片再落历史，
    // 避免审批问句把半截 running 行和最终卡片各写一遍，或挂错名字。
    if (this.liveTools.length > 0 && this.toolLineActive) {
      this.clearToolLine();
      this.stopSpinnerOnly(finalLine);
      return;
    }
    if (this.dock) {
      // dock 里工具行/spinner 都归一个活动行：finishActivity 会按 persist 决定提交/丢弃。
      if (this.spinnerTimer) {
        clearInterval(this.spinnerTimer);
        this.spinnerTimer = null;
      }
      if (this.toolLineTimer) {
        clearInterval(this.toolLineTimer);
        this.toolLineTimer = null;
      }
      this.toolLineActive = false;
      this.spinnerLineActive = false;
      this.dock.finishActivity();
      if (finalLine) this.dock.line(finalLine);
      return;
    }
    // 任何 spinner 停止都意味着要让出输出行：紧凑工具行先收尾（换行保留）。
    this.finishToolLine();
    this.stopSpinnerOnly(finalLine);
  }

  /** 只停 spinner，不动紧凑工具行（工具行原地更新时用）。 */
  private stopSpinnerOnly(finalLine?: string): void {
    if (this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
    }
    if (this.spinnerLineActive) {
      this.write("\r\x1b[2K");
      this.spinnerLineActive = false;
    }
    if (this.dock) {
      if (finalLine) this.dock.line(finalLine);
      return;
    }
    if (finalLine) this.write(finalLine + "\n");
  }

  // ---------- 流式输出 ----------

  beginStream(kind: StreamKind): void {
    this.collapseToolBurst();
    this.stopSpinner();
    if (this.streamKind) return;
    this.streamKind = kind;
    switch (kind) {
      case "reasoning":
        this.writeRaw(c.think("✦ "));
        break;
      case "answer":
        this.writeRaw(c.tier(this.currentTier(), "● "));
        break;
      case "tool-args":
        this.writeRaw(c.tool("│ "));
        break;
    }
  }

  writeStream(text: string, kind: StreamKind): void {
    if (!this.streamKind) return;
    const painted = kind === "reasoning" ? c.italic(c.muted(text)) : c.text(text);
    this.writeRaw(painted);
  }

  /**
   * 结束流式块。
   * `newline=false` 用于正文：换行由 StreamFormatter 自己收尾，避免双空行。
   * kind 省略时按 beginStream 记录的块类型收尾（推理块补 `└─`）。
   */
  endStream(_kind?: StreamKind, newline = true): void {
    if (!this.streamKind) return;
    const recorded = this.streamKind;
    this.streamKind = null;
    // 推理块：弱头 ✦，不再补 └─ 框。已在行首就不再多空一行，好接 ●。
    if (recorded === "reasoning") {
      if (!this.streamAtBol) this.writeRaw("\n");
      return;
    }
    if (newline) this.writeRaw("\n");
  }

  /** 无输出时也要收尾：按当前打开的块类型关闭，避免「关了 answer、reasoning 的 └─ 丢了」。 */
  ensureStreamClosed(): void {
    if (this.streamKind) this.endStream(this.streamKind);
    this.collapseToolBurst();
  }

  private stopStreamingRaw(): void {
    this.ensureStreamClosed();
  }

  // ---------- 尺寸变化 ----------

  /**
   * SIGWINCH / resize 处理（D2）。
   *
   * append-only 已输出的历史行无法回溯，能做的只有：**不再用 `\r\x1b[2K` 覆盖
   * 一个坐标已经失效的行**。做法是把动画行定格成完整行、从新行第 0 列重画；
   * 计时器**保留**（否则长任务里 resize 一次，动画就永久消失，看起来像卡死）。
   */
  handleResize(): void {
    if (!this.stdoutIsTTY()) return;
    if (this.dock) {
      this.dock.resize();
      if (this.burst) this.renderToolPane();
      return;
    }
    if (this.toolLineActive) {
      this.write("\n"); // 旧行定格
      this.renderToolLine(); // 新行第 0 列，安全重画；toolLineTimer 继续跑
    } else if (this.spinnerLineActive) {
      this.write("\n");
      this.spinnerLineActive = false; // 下一帧自然从新行开始
    }
    if (this.flashTimer) {
      clearTimeout(this.flashTimer);
      this.flashTimer = null;
    }
    this.promptRestorer?.();
  }

  // ---------- 结构化区块 ----------

  /** 大标题块，例如工具调用。紧凑模式下进行中只占活动行，结束时另落历史。 */
  toolHeader(name: string, argsPreview: string): void {
    const startedAt = Date.now();
    if (!this.toolCompact) {
      this.liveTools.push({ name, args: argsPreview, startedAt });
      this.stopSpinner();
      const w = this.cols();
      const head = ` ${toolGlyph(name, this.currentTier()).painted} ${c.bold(c.text(name))}`;
      const room = w - displayWidth(name) - 6;
      const tail = room > 12 ? c.muted(truncate(argsPreview, room)) : "";
      this.line(head + (tail ? " " + tail : ""));
      this.toolStartedAt = startedAt;
      this.toolName = name;
      this.toolArgs = argsPreview;
      return;
    }

    // 滚动区模式下，进行中的调用留在 live 帧；非 dock 仍覆盖同一条活动行。
    if (this.burstActive()) {
      if (!this.burst) this.burst = { done: 0, failed: 0, recent: [] };
      this.stopSpinnerOnly();
    } else {
      this.clearToolLine();
      this.stopSpinnerOnly();
    }
    this.liveTools.push({ name, args: argsPreview, startedAt });
    this.toolName = name;
    this.toolArgs = argsPreview;
    this.toolDots = 0;
    this.toolStatus = "running";
    this.toolError = "";
    this.toolStartedAt = startedAt;
    this.toolLineActive = true;
    this.renderToolLine();
    this.ensureToolTimer();
  }

  /**
   * 工具结果块。
   *
   * 详情模式：缩进 + 限高打印正文。
   * 紧凑模式：按工具实例把结果写入历史。写/执行类是短卡片；只读成功也留一行。
   * 成功不刷全文。失败仍补摘要和 `/last`。下一工具不能擦掉已经落下的行。
   *
   * maxLines 只在详情模式生效。
   */
  toolResult(body: string, maxLines = 18, ok = true): void {
    const slot = this.liveTools.shift();
    const name = slot?.name || this.toolName || "tool";
    const args = slot?.args ?? this.toolArgs;
    const startedAt = slot?.startedAt ?? this.toolStartedAt;
    const record: ToolCallRecord = {
      name,
      args,
      ok,
      ms: startedAt > 0 ? Date.now() - startedAt : 0,
      output: body,
      at: Date.now(),
    };
    this.pushToolCall(record);

    if (!this.toolCompact) {
      this.stopSpinner();
      const rows = formatOutputLines(body, { maxLines, width: this.cols(), margin: "│ " });
      if (this.dock) {
        this.dock.commitLines(rows);
        return;
      }
      for (const l of rows) this.line(l);
      return;
    }

    const rows = compactToolResultRows({
      name,
      args,
      output: body,
      ok,
      width: this.cols(),
      tier: this.currentTier(),
    });
    this.commitCompactResult(rows, ok);
  }

  /** 把紧凑结果写进历史，并按剩余在飞工具重画活动行。 */
  private commitCompactResult(rows: string[], ok: boolean): void {
    const more = this.liveTools.length > 0;
    if (!more) {
      if (this.toolLineTimer) { clearInterval(this.toolLineTimer); this.toolLineTimer = null; }
      this.toolLineActive = false;
      this.toolStatus = "ok";
    } else {
      const head = this.liveTools[0]!;
      this.toolName = head.name;
      this.toolArgs = head.args;
      this.toolStatus = "running";
      this.toolError = "";
      this.toolLineActive = true;
      this.ensureToolTimer();
    }
    if (this.dock && this.burstActive()) {
      if (!this.burst) this.burst = { done: 0, failed: 0, recent: [] };
      this.burst.done += 1;
      if (!ok) this.burst.failed += 1;
      this.burst.recent.push(...rows);
      // 单次调用结束时要原样写回这些行，所以只在已经超过一次之后才裁滚动缓冲。
      if (this.burst.done >= 2 && this.burst.recent.length > 32) {
        this.burst.recent.splice(0, this.burst.recent.length - 32);
      }
      this.renderToolPane();
      return;
    }
    if (this.dock) {
      // 活动槽不是结果的归属。先丢掉，再按本实例的名字提交。
      this.dock.dropActivity();
      this.dock.commitLines(rows);
      if (more) this.renderToolLine();
      return;
    }
    this.write("\r\x1b[2K");
    for (const l of rows) this.write(l + "\n");
    if (more) this.renderToolLine();
  }

  /** 键值对，例如 usage 统计。 */
  kv(key: string, value: string): void {
    this.line(`${c.dim(key.padEnd(10))} ${value}`);
  }

  error(msg: string): void {
    this.stopSpinner();
    this.line(`${c.err("✖ ")} ${c.err(msg)}`);
  }

  warn(msg: string): void {
    this.stopStreamingRaw();
    this.line(`${c.warn("! ")} ${c.warn(msg)}`);
  }

  info(msg: string): void {
    this.stopStreamingRaw();
    this.line(`${c.dim("· ")} ${c.muted(msg)}`);
  }

  success(msg: string): void {
    this.line(`${c.ok("✔ ")} ${c.ok(msg)}`);
  }

  /** 状态栏（token / 停止原因 / 耗时）。 */
  statusBar(fields: Array<[string, string]>): void {
    this.stopSpinner();
    const parts = fields.map(([k, v]) => `${c.dim(k)} ${c.muted(v)}`);
    const line = parts.join(c.dim(" │ "));
    this.line("");
    this.line(c.dim("─".repeat(Math.max(10, Math.min(this.cols(), displayWidth(line) + 2)))));
    this.line(line);
  }

  /** 让出一行给外部（readline）使用。 */
  flush(): void {
    if (this.dock) { this.stopSpinner(); return; }
    this.yieldAnimationLines();
  }

  /**
   * 底部闪现一条提示（如 Ctrl+C 双击确认），ms 后自动清除。
   *
   * v0.2.3 修法：**不自己画提示符**。先收尾动画行（否则 350ms 的工具行计时器
   * 下一拍就把 readline 刚重画的提示符擦掉），再写提示 + 换行，然后调用注入的
   * `promptRestorer` 让 readline 重绘（保留用户已敲到一半的行缓冲）。
   */
  flashNotice(text: string, ms: number): void {
    if (!this.stdoutIsTTY()) return;
    if (this.dock) { this.dock.notice(text, ms); return; }
    this.yieldAnimationLines();
    this.write(`\r\x1b[2K${c.warn(text)}\n`);
    this.promptRestorer?.();
    this.flashTimer = setTimeout(() => {
      this.flashTimer = null;
      this.write("\r\x1b[2K");
      this.promptRestorer?.();
    }, ms);
    this.flashTimer.unref?.();
  }

  /**
   * 注册提示符重绘函数。必须由持有 readline 的一方向注入
   * （与 `setAsker` 同源理由：Console 不直接摸 readline）。
   */
  setPromptRestorer(fn: (() => void) | null): void {
    this.promptRestorer = fn;
  }

  // ---------- 审批交互 ----------

  /**
   * 询问用户是否批准一次敏感操作。
   *
   * 实现要点：**必须复用 readline 自己的问句机制**。
   * 若另起一个 raw-mode stdin 监听，readline 仍会同时消费并回显同一个字符，
   * 结果是输入内容被打印两遍、且可能与提示符错位。
   *
   * 非 TTY（管道 / CI / -p 重定向）下无法交互，一律拒绝并说明原因 ——
   * 挂起等待输入比直接失败糟糕得多。脚本里要放行请用 -y。
   */
  async confirm(question: string, signal?: AbortSignal): Promise<boolean> {
    this.stopSpinner();
    if (signal?.aborted) throw abortError();
    if (!this.stdinIsTTY()) {
      this.line(
        `${c.warn("✖ 非交互模式")} ${c.dim("无法征求批准")} ${c.warn(question)}\n` +
          `  ${c.dim("已拒绝。脚本场景请显式加 -y（全部放行）或 --edit（仅放行写文件）。")}`,
      );
      return false;
    }
    const asker = this.asker;
    if (!asker) {
      this.line(`${c.warn("✖ 当前环境无法征求批准")} ${c.warn(question)} ${c.dim("已拒绝。")}`);
      return false;
    }

    this.blank();
    const prompt = `${c.warn("?")} ${c.warn(question)} ${c.dim("[y/N]")} `;
    try {
      const answer = await new Promise<string>((resolve, reject) => {
        const onAbort = (): void => {
          reject(abortError());
        };
        if (signal) signal.addEventListener("abort", onAbort, { once: true });
        void Promise.resolve(asker(prompt, signal)).then(
          (a) => {
            signal?.removeEventListener("abort", onAbort);
            resolve(a);
          },
          (err) => {
            signal?.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      });
      this.blank();
      return /^(y|yes|是|好|ok|allow)$/i.test(answer.trim());
    } catch (err) {
      this.blank();
      throw err;
    }
  }

  /**
   * 注册问句函数。必须由持有 readline 的一方向注入，
   * 这样输入只被 readline 消费一次。
   * 可选的 AbortSignal 由 confirm 透传，供 TUI / readline 取消进行中的问句。
   */
  setAsker(fn: ((prompt: string, signal?: AbortSignal) => Promise<string>) | null): void {
    this.asker = fn;
  }
}

function abortError(): DOMException {
  return new DOMException("The operation was aborted.", "AbortError");
}

// ---------- 单行读取 ----------

export { padEndW, glyph };
