/**
 * issue #103：常驻进程入口（`neo automation-daemon`）。
 *
 * 职责：写 PID、装载 tasks、按 tick 触发到期任务、落盘运行结果。
 * 执行动作：在任务 cwd 下 `bun run <neo>/src/index.ts -p <提示>`。
 *   - 不传 -y：后台不静默批准写操作；如需自动批准，由用户提示里自行说明。
 *   - spawn 输出收集到尾部，运行结束写进 runs 历史。
 * 独立进程：交互会话关闭后仍存活；机器重启后用 launchd/systemd 拉起（见 PRD）。
 */
import { mkdirSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";

import { automationsEnabled } from "./config.ts";
import { AutomationDaemon, isPidAlive, readPid, writePid } from "./daemon.ts";
import { defaultAutomationsDir } from "./store.ts";
import type { Automation } from "./types.ts";

export interface SpawnFn {
  (opts: { cwd: string; args: string[] }): Promise<{ exitCode: number | null; output: string }>;
}

/** 真实执行器：用 Bun.spawn 跑一轮 neo -p。抽成函数便于单测注入。 */
export const spawnOneshot: SpawnFn = async ({ cwd, args }) => {
  const proc = Bun.spawn(args, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env },
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  return { exitCode: code, output: `${out}\n${err}`.trim() };
};

export function neoEntryPath(): string {
  // daemon 由 `bun run src/index.ts` 启动，import.meta.dir 指向 src/automation。
  return resolve(import.meta.dir, "..", "index.ts");
}

export function buildArgs(prompt: string): string[] {
  return [process.execPath, "run", neoEntryPath(), "-p", prompt];
}

/**
 * 启动常驻进程；幂等。返回 true = 本进程已成为常驻 daemon（调用方应永久驻留），
 * false = 开关关闭或已有实例（调用方应正常退出，不要 hung）。
 */
export async function runDaemon(opts: {
  dir?: string;
  spawn?: SpawnFn;
  log?: (line: string) => void;
} = {}): Promise<boolean> {
  // 评审项 3：daemon 自己读总开关。即使被手动拉起，配置关掉后也不工作。
  if (!automationsEnabled()) {
    opts.log?.("本地定时任务已被配置关闭（settings.json automations: false），daemon 不启动。");
    return false;
  }
  const dir = opts.dir ?? defaultAutomationsDir();
  mkdirSync(dir, { recursive: true });
  const pid = readPid(dir);
  if (pid && isPidAlive(pid.pid) && pid.pid !== process.pid) {
    opts.log?.(`daemon 已在运行（pid ${pid.pid}）`);
    return false;
  }
  writePid(dir, process.pid, Date.now());
  const cleanup = () => {
    const cur = readPid(dir);
    if (cur?.pid === process.pid) {
      try {
        unlinkSync(`${dir}/daemon.pid`);
      } catch {
        /* noop */
      }
    }
  };
  process.on("exit", cleanup);
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(0);
  });
  process.on("SIGINT", () => {
    cleanup();
    process.exit(0);
  });

  const spawn = opts.spawn ?? spawnOneshot;
  const daemon = new AutomationDaemon({
    dir,
    log: opts.log,
    execute: async (a: Automation) => {
      const r = await spawn({ cwd: a.cwd, args: buildArgs(a.prompt) });
      return { exitCode: r.exitCode, output: r.output, error: r.output.slice(-500) };
    },
  });
  opts.log?.(`daemon 已启动（pid ${process.pid}，目录 ${dir}）`);
  daemon.start();
  return true;
}
