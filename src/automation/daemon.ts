/**
 * issue #103：常驻调度器与 PID 文件管理。
 *
 * 调度器用注入的 now / execute / timers，单测不真等时钟、不真起进程。
 * 真实执行由 daemonMain.ts 注入（spawn `neo -p`，不传 -y，走既有审批）。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { finishRun, loadState, recordRun, saveState } from "./store.ts";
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
  private timer: unknown = null;
  private readonly inflight = new Set<string>();

  constructor(private readonly deps: DaemonDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.pollMs = deps.pollMs ?? 1_000;
    this.log = deps.log ?? (() => {});
    this.timers =
      deps.timers ??
      {
        set: (fn, ms) => setTimeout(fn, ms),
        clear: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
      };
  }

  start(): void {
    if (this.timer !== null) return;
    const loop = async () => {
      this.timer = null;
      try {
        await this.tick();
      } catch (e) {
        this.log(`daemon tick 异常：${(e as Error).message}`);
      }
      if (this.timer === null) this.schedule();
    };
    this.schedule(loop);
  }

  stop(): void {
    if (this.timer !== null) {
      this.timers.clear(this.timer);
      this.timer = null;
    }
  }

  private schedule(fn?: () => void): void {
    const loop = fn ?? (() => void this.tick().then(() => this.schedule()));
    this.timer = this.timers.set(loop, this.pollMs);
  }

  /**
   * 跑一拍：对每个到期且启用的任务发起一次执行，记录结果，推进下次时间。
   * 返回本拍发起的任务数。同一任务在执行中不会重复触发。
   */
  async tick(at = this.now()): Promise<number> {
    const state = loadState(this.deps.dir);
    let fired = 0;
    for (const a of state.automations) {
      if (!a.enabled || a.nextRunAt > at || this.inflight.has(a.id)) continue;
      fired += 1;
      void this.run(a, at);
    }
    // 推进所有到期任务的下次时间（即使正在执行），避免重启后补跑一串。
    for (const a of state.automations) {
      if (a.enabled && a.nextRunAt <= at) {
        a.nextRunAt = nextRunAfter(a.schedule, a.nextRunAt, at) ?? a.nextRunAt + 86_400_000;
      }
    }
    saveState(this.deps.dir, state);
    return fired;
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
