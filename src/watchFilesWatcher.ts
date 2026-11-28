/**
 * issue #58：编辑器内 AI 注释触发的运行时（文件监视 + 回合接线）。
 *
 * 纯逻辑在 `src/watchFiles.ts`。这里管轮询 / 去抖 / 触发 / 回合后移除注释。
 * 用 mtime 轮询而不是 fs.watch 递归：macOS / Linux / Windows 行为一致，且单测
 * 可用假时钟 + 假 fs 完全确定地驱动（踩坑：一切「当前电脑能用」都要可移植）。
 */
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { listSearchFiles } from "./tools/fileList.ts";
import {
  buildWatchPrompt,
  decideTrigger,
  parseAiComments,
  stripAiComments,
  type AiAnnotation,
  type WatchFileSnapshot,
} from "./watchFiles.ts";

export interface WatchTimers {
  set: (fn: () => void, ms: number) => unknown;
  clear: (t: unknown) => void;
}

export interface WatchFilesDeps {
  cwd: string;
  /** 轮询间隔，默认 1000ms。 */
  pollMs?: number;
  /** 拖尾去抖：每次检测到变更都重新计时，最后变更后安静这么久才触发，默认 600ms。 */
  debounceMs?: number;
  now?: () => number;
  timers?: WatchTimers;
  /** 枚举仓库文件（默认 gitignore 语义 + 跳过 node_modules）。 */
  scan?: () => Promise<string[]>;
  read?: (abs: string) => string;
  write?: (abs: string, content: string) => void;
  stat?: (abs: string) => number | null;
  /** 有可触发注释时回调；prompt 已汇总好，调用方排进主循环。 */
  onTrigger?: (prompt: string, files: readonly WatchFileSnapshot[], trigger: "edit" | "ask") => void;
  onNotice?: (line: string) => void;
  /** 主循环忙时暂缓触发，等 onTurnEnd 再试。 */
  isBusy?: () => boolean;
  /** plan 只读态：不触发新轮、不写盘移除注释（#58 复审 #4）。 */
  isReadOnly?: () => boolean;
}

const BINARY_SKIP = /\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|tar|woff2?|ttf|eot|mp[34]|wav|mov|mp4|bin|exe|so|dylib|o|a)$/i;

const defaultTimers: WatchTimers = {
  set: (fn, ms) => {
    const t = setTimeout(fn, ms);
    (t as { unref?: () => void }).unref?.();
    return t;
  },
  clear: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
};

interface FileState {
  mtime: number;
  annotations: AiAnnotation[];
  lines: string[];
}

/**
 * 监视器：轮询仓库文件的 mtime；变化的文件重新解析 AI 注释；
 * 去抖后把多文件注释汇总成一轮；回合结束后移除被处理过的注释。
 */
export class WatchFilesWatcher {
  private readonly cwd: string;
  private readonly pollMs: number;
  private readonly debounceMs: number;
  private readonly now: () => number;
  private readonly timers: WatchTimers;
  private readonly deps: WatchFilesDeps;
  private readonly files = new Map<string, FileState>();
  private pollTimer: unknown = null;
  private debounceTimer: unknown = null;
  private stripQueue = new Set<string>();
  private running = false;
  private scanning = false;

  constructor(deps: WatchFilesDeps) {
    this.deps = deps;
    this.cwd = deps.cwd;
    this.pollMs = deps.pollMs ?? 1_000;
    this.debounceMs = deps.debounceMs ?? 600;
    this.now = deps.now ?? (() => Date.now());
    this.timers = deps.timers ?? defaultTimers;
  }

  isRunning(): boolean {
    return this.running;
  }

  status(): string {
    if (!this.running) return "文件监视未开启（/watch start 或 neo --watch-files）";
    const pending = [...this.files.values()].filter((f) => f.annotations.length > 0).length;
    return `文件监视运行中：轮询 ${this.pollMs}ms · 去抖 ${this.debounceMs}ms · 待处理注释 ${pending} 个文件`;
  }

  /** 建立基线：读一遍当前文件并记录 mtime，但**不**触发已有注释。 */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    await this.poll(true);
    this.pollTimer = this.timers.set(() => void this.tick(), this.pollMs);
  }

  /** 停止：清掉两个定时器与全部状态，无残留监听。 */
  stop(): void {
    this.running = false;
    this.clearPoll();
    this.clearDebounce();
    this.files.clear();
    this.stripQueue.clear();
  }

  /** 回合结束：先移除上一轮处理过的注释，再看看有没有新注释可触发。 */
  async onTurnEnd(): Promise<void> {
    if (!this.running) return;
    await this.flushStrip();
    this.tryFlush();
  }

  private clearPoll(): void {
    if (this.pollTimer !== null) {
      this.timers.clear(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private clearDebounce(): void {
    if (this.debounceTimer !== null) {
      this.timers.clear(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  private async tick(): Promise<void> {
    if (!this.running) return;
    try {
      await this.poll(false);
    } catch {
      /* 单轮扫描失败不影响下一轮 */
    }
    if (this.running) this.pollTimer = this.timers.set(() => void this.tick(), this.pollMs);
  }

  private scanFiles(): Promise<string[]> {
    if (this.deps.scan) return this.deps.scan();
    return listSearchFiles(this.cwd).then((r) => r.files.map((f) => f.rel));
  }

  private read(abs: string): string {
    return this.deps.read ? this.deps.read(abs) : readFileSync(abs, "utf8");
  }

  private write(abs: string, content: string): void {
    if (this.deps.write) this.deps.write(abs, content);
    else writeFileSync(abs, content, "utf8");
  }

  private stat(abs: string): number | null {
    if (this.deps.stat) return this.deps.stat(abs);
    try {
      return statSync(abs).mtimeMs;
    } catch {
      return null;
    }
  }

  private async poll(prime: boolean): Promise<void> {
    if (this.scanning) return;
    this.scanning = true;
    try {
      const rels = await this.scanFiles();
      const seen = new Set<string>();
      let changed = 0;
      for (const rel of rels) {
        if (BINARY_SKIP.test(rel)) continue;
        const abs = resolve(this.cwd, rel);
        const mtime = this.stat(abs);
        if (mtime === null) continue;
        seen.add(rel);
        const prev = this.files.get(rel);
        if (prev && prev.mtime === mtime) continue;
        let content: string;
        try {
          content = this.read(abs);
        } catch {
          continue;
        }
        const annotations = parseAiComments(rel, content);
        this.files.set(rel, { mtime, annotations, lines: content.split("\n") });
        if (!prime) changed += 1;
      }
      // 删掉已不在仓库里的文件记录。
      for (const rel of [...this.files.keys()]) if (!seen.has(rel)) this.files.delete(rel);
      if (changed > 0 && !prime) this.scheduleFlush();
    } finally {
      this.scanning = false;
    }
  }

  /**
   * 拖尾去抖：每次检测到变更都撤销旧计时器重新计时，
   * 只有「最后一次变更后安静 debounceMs」才真正触发。
   * 注意 plan 只读态下不排计时器，避免退出只读后又冒出一轮。
   */
  private scheduleFlush(): void {
    if (!this.running) return;
    if (this.deps.isReadOnly?.() === true) return;
    this.clearDebounce();
    this.debounceTimer = this.timers.set(() => {
      this.debounceTimer = null;
      this.tryFlush();
    }, this.debounceMs);
  }

  /** 去抖到期 / 回合结束：把所有带注释的文件汇总成一轮。 */
  private tryFlush(): void {
    if (!this.running) return;
    // plan 只读态：不触发新轮、也不移除注释（写盘）。
    if (this.deps.isReadOnly?.() === true) return;
    if (this.deps.isBusy?.() === true) return;
    const annotated = [...this.files.entries()].filter(([, f]) => f.annotations.length > 0);
    if (annotated.length === 0) return;
    const trigger = decideTrigger(annotated.flatMap(([, f]) => f.annotations));
    if (trigger === null) return; // 只有 AI 标记：继续攒着，等 AI! / AI?

    const snapshots: WatchFileSnapshot[] = annotated.map(([rel, f]) => ({
      path: rel,
      lines: f.lines,
      annotations: f.annotations,
    }));
    const prompt = buildWatchPrompt(snapshots, trigger);
    // 触发后这些文件进入移除队列；prompt 里的行号是触发瞬间的快照。
    for (const [rel] of annotated) this.stripQueue.add(rel);
    this.deps.onTrigger?.(prompt, snapshots, trigger);
    this.deps.onNotice?.(
      `AI 注释触发（${trigger === "edit" ? "改码" : "提问"}）：${snapshots.length} 个文件`,
    );
  }

  /** 回合结束后重新读盘、重新解析、移除注释（模型可能已改过这些文件）。 */

  private async flushStrip(): Promise<void> {
    if (this.stripQueue.size === 0) return;
    // plan 只读态：保留队列，不写盘移除注释（退出只读后由 onTurnEnd 再处理）。
    if (this.deps.isReadOnly?.() === true) return;
    const queue = [...this.stripQueue];
    this.stripQueue.clear();
    for (const rel of queue) {
      const abs = resolve(this.cwd, rel);
      let content: string;
      try {
        content = this.read(abs);
      } catch {
        continue;
      }
      const stripped = stripAiComments(content);
      if (stripped.removed === 0) continue;
      this.write(abs, stripped.content);
      this.files.set(rel, {
        mtime: this.stat(abs) ?? this.now(),
        annotations: [],
        lines: stripped.content.split("\n"),
      });
      this.deps.onNotice?.(`已移除 ${rel} 的 ${stripped.removed} 行 AI 注释`);
    }
  }
}
