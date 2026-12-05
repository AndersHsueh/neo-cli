/**
 * issue #103：常驻调度器与 PID 文件管理。
 *
 * 调度器用注入的 now / execute / timers，单测不真等时钟、不真起进程。
 * 真实执行由 daemonMain.ts 注入（spawn `neo -p`，不传 -y，走既有审批）。
 *
 * 评审项 3：每拍检查总开关，关掉后 daemon 不触发任务并自行停止。
 * stop() 是终态：拍中途把 timer 清掉也不能再续排，只有再次 start() 才会跑。
 * 评审项 4：到期推进与结果落盘全部走 mutateState（同一把跨进程锁）。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { automationsEnabled } from "./config.ts";
import { finishRun, mutateState, recordRun } from "./store.ts";
import { nextRunAfter } from "./schedule.ts";
import { MAX_OUTPUT_CHARS, type Automation, type AutomationRun } from "./types.ts";

export interface RunOutcome {
  exitCode: number | null;
  output: string;
  error?: string;
}

export interface DaemonDeps {
  dir: string;
  now?: () => number;
  execute: (a: Automation) => Promise<RunOutcome>;
  /** 检查间隔；默认 1000ms。 */
  pollMs?: number;
  /** 总开关；默认每拍读 settings.json（关掉即时生效）。 */
  enabled?: () => boolean;
  timers?: { set: (fn: () => void, ms: number) => unknown; clear: (t: unknown) => void };
  log?: (line: string) => void;
}

export function pidPath(dir: string): string {
  return join(dir, "daemon.pid");
}

export interface PidFile {
  pid: number;
  startedAt: number;
}

export function writePid(dir: string, pid: number, startedAt: number): void {
  writeFileSync(pidPath(dir), `${JSON.stringify({ pid, startedAt })}\n`, "utf8");
}

export function readPid(dir: string): PidFile | null {
  const p = pidPath(dir);
  if (!existsSync(p)) return null;
  try {
    const raw = JSON.parse(readFileSync(p, "utf8"));
    return typeof raw?.pid === "number" && raw.pid > 0 ? { pid: raw.pid, startedAt: raw.startedAt ?? 0 } : null;
  } catch {
    return null;
  }
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export class AutomationDaemon {
  private readonly now: () => number;
  private readonly timers: NonNullable<DaemonDeps["timers"]>;
  private readonly log: (line: string) => void;
  private readonly pollMs: number;
  private readonly enabled: () => boolean;
  private timer: unknown = null;
  /**
   * 与 timer 分开。timer===null 只表示「当前没有句柄」
   * （未排，或这一拍正在跑），不能再表示「已经停了」。
   */
  private stopped = true;
  /** tick() 还没返回。这时 timer 已经是 null，start()/stop() 不能靠它判断。 */
  private inTick = false;
  private readonly inflight = new Set<string>();

  constructor(private readonly deps: DaemonDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.pollMs = deps.pollMs ?? 1_000;
    this.log = deps.log ?? (() => {});
    this.enabled = deps.enabled ?? (() => automationsEnabled());
    this.timers =
      deps.timers ??
      {
        set: (fn, ms) => setTimeout(fn, ms),
        clear: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
      };
  }

  start(): void {
    if (!this.stopped && (this.timer !== null || this.inTick)) return;
    this.stopped = false;
    // 拍还在跑：等这一拍结束再排，避免和 onTimer 各排一次。
    if (this.inTick || this.timer !== null) return;
    this.arm();
  }

  /** 终态。进行中的这一拍可以跑完，但不得再 schedule。再次 start() 才会恢复。 */
  stop(): void {
    this.stopped = true;
    if (this.timer !== null) {
      this.timers.clear(this.timer);
      this.timer = null;
    }
  }

  private arm(): void {
    if (this.stopped || this.timer !== null) return;
    this.timer = this.timers.set(() => {
      this.timer = null;
      void this.onTimer();
    }, this.pollMs);
  }

  private async onTimer(): Promise<void> {
    if (this.stopped) return;
    this.inTick = true;
    try {
      await this.tick();
    } catch (e) {
      this.log(`daemon tick 异常：${(e as Error).message}`);
    } finally {
      this.inTick = false;
    }
    if (this.stopped) return;
    this.arm();
  }

  /**
   * 跑一拍：对每个到期且启用的任务发起一次执行，记录结果，推进下次时间。
   * 返回本拍发起的任务数。同一任务在执行中不会重复触发。
   */
  async tick(at = this.now()): Promise<number> {
    if (!this.enabled()) {
      this.log("本地定时任务已被配置关闭，daemon 停止工作。");
      this.stop();
      return 0;
    }
    // 到期判定 + 推进下次时间在同一把锁里完成；执行放在锁外，不阻塞 CLI 的增删改。
    const due = mutateState(this.deps.dir, (state) => {
      const picked: Automation[] = [];
      for (const a of state.automations) {
        if (!a.enabled || a.nextRunAt > at || this.inflight.has(a.id)) continue;
        picked.push(a);
        a.nextRunAt = nextRunAfter(a.schedule, a.nextRunAt, at) ?? a.nextRunAt + 86_400_000;
      }
      return picked;
    });
    for (const a of due) void this.run(a, at);
    return due.length;
  }

  private async run(a: Automation, at: number): Promise<void> {
    this.inflight.add(a.id);
    const run: AutomationRun = {
      id: `${a.id}-${at}`,
      automationId: a.id,
      startedAt: at,
      finishedAt: null,
      status: "running",
      exitCode: null,
      output: "",
      error: "",
    };
    recordRun(this.deps.dir, run);
    try {
      const outcome = await this.deps.execute(a);
      run.finishedAt = this.now();
      run.exitCode = outcome.exitCode;
      run.output = outcome.output.slice(-MAX_OUTPUT_CHARS);
      run.status = outcome.exitCode === 0 ? "ok" : "error";
      run.error = outcome.exitCode === 0 ? "" : outcome.error || `退出码 ${outcome.exitCode}`;
      this.log(`${a.name} ${run.status === "ok" ? "成功" : "失败"} exit=${outcome.exitCode}`);
    } catch (e) {
      run.finishedAt = this.now();
      run.status = "error";
      run.error = (e as Error).message;
      this.log(`${a.name} 执行异常：${run.error}`);
    } finally {
      finishRun(this.deps.dir, run);
      this.inflight.delete(a.id);
    }
  }
}
