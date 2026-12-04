/**
 * issue #103：/automation 命令的实现（与命令系统解耦，便于单测）。
 *
 * 评审项 3：总开关从 settings.json 直接读（daemon 同样读），关掉后命令与 daemon 都不工作。
 * 评审项 2：拉起 daemon 前先查 PID；已在跑就不再 spawn，避免孤儿进程。
 */
import { resolve } from "node:path";
import type { Config } from "../config.ts";
import type { Console } from "../ui/console.ts";
import { c } from "../ui/theme.ts";

import { automationsEnabled, SETTINGS_PATH_ENV } from "./config.ts";
import {
  AUTOMATION_USAGE,
  firstRunAt,
  formatAutomationList,
  formatAutomationRuns,
  parseAutomationCommand,
} from "./command.ts";
import { isPidAlive, readPid } from "./daemon.ts";
import { parseSchedule } from "./schedule.ts";
import {
  addAutomation,
  defaultAutomationsDir,
  loadState,
  removeAutomation,
  setEnabled,
} from "./store.ts";

export type LaunchResult =
  | { ok: true; pid: number; started: boolean }
  | { ok: false; error: string };

/**
 * 后台拉起常驻进程：detached + unref，交互会话退出后继续存活。
 * 幂等：PID 文件里的进程还活着就直接复用，绝不重复 spawn（评审项 2）。
 */
export function launchDaemon(dir: string, settingsPath?: string | null): LaunchResult {
  const existing = readPid(dir);
  if (existing && isPidAlive(existing.pid)) {
    return { ok: true, pid: existing.pid, started: false };
  }
  const entry = resolve(import.meta.dir, "..", "index.ts");
  const child = Bun.spawn([process.execPath, "run", entry, "automation-daemon"], {
    cwd: resolve(import.meta.dir, "..", ".."),
    env: {
      ...process.env,
      NEO_AUTOMATIONS_DIR: dir,
      ...(settingsPath ? { [SETTINGS_PATH_ENV]: settingsPath } : {}),
    },
    stdout: "ignore",
    stderr: "ignore",
    detached: true,
  });
  child.unref();
  return { ok: true, pid: child.pid, started: true };
}

export function stopDaemon(dir: string): boolean {
  const pid = readPid(dir);
  if (!pid || !isPidAlive(pid.pid)) return false;
  try {
    process.kill(pid.pid, "SIGTERM");
    return true;
  } catch {
    return false;
  }
}

export function daemonStatusLine(dir: string): string {
  const pid = readPid(dir);
  if (!pid) return "常驻进程：未启动";
  return isPidAlive(pid.pid)
    ? `常驻进程：运行中（pid ${pid.pid}）`
    : `常驻进程：已停止（残留 pid ${pid.pid}）`;
}

function daemonLine(r: LaunchResult): string {
  if (!r.ok) return c.warn(`  常驻进程未拉起：${r.error}`);
  return c.dim(
    r.started
      ? `  常驻进程已拉起（pid ${r.pid}）；会话关闭后仍会执行。`
      : `  常驻进程已在运行（pid ${r.pid}），复用现有进程。`,
  );
}

export async function handleAutomation(arg: string, ui: Console, cfg: Config): Promise<void> {
  // 与 daemon 同一个判定源：settings.json 顶层 "automations": false。
  if (!automationsEnabled()) {
    ui.warn("本地定时任务已在配置中关闭（settings.json 的 \"automations\": false）；daemon 也不会工作。");
    return;
  }
  const dir = defaultAutomationsDir();
  const parsed = parseAutomationCommand(arg);
  if (parsed.kind === "error") {
    ui.warn(parsed.message);
    return;
  }
  if (parsed.kind === "help") {
    ui.line(AUTOMATION_USAGE);
    return;
  }
  if (parsed.kind === "list") {
    for (const line of formatAutomationList(loadState(dir), Date.now(), ui.width)) ui.line(line);
    ui.line(c.dim("  关闭交互会话后任务仍在；机器重启需由 launchd/systemd 拉起（见文档）。"));
    return;
  }
  if (parsed.kind === "add") {
    const sched = parseSchedule({
      ...(parsed.every ? { every: parsed.every } : {}),
      ...(parsed.cron ? { cron: parsed.cron } : {}),
    });
    if ("error" in sched) {
      ui.warn(sched.error);
      return;
    }
    const now = Date.now();
    const next = firstRunAt(sched.schedule, now);
    if (next === null) {
      ui.warn("cron 表达式在可预见的未来没有匹配，任务未创建。");
      return;
    }
    const cwd = parsed.cwd ? resolve(parsed.cwd) : cfg.cwd;
    const { automation } = addAutomation(dir, {
      name: parsed.name,
      schedule: sched.schedule,
      prompt: parsed.prompt,
      cwd,
      now,
      nextRunAt: next,
    });
    ui.success(`已创建任务 ${automation.id}（${automation.name}），下次触发 ${new Date(next).toLocaleString()}`);
    ui.line(daemonLine(launchDaemon(dir, cfg.settingsPath)));
    return;
  }
  if (parsed.kind === "set") {
    const ok = setEnabled(dir, parsed.id, parsed.action === "resume");
    ui[ok === null ? "warn" : "success"](
      ok === null ? `找不到任务 ${parsed.id}` : `任务 ${parsed.id} 已${parsed.action === "resume" ? "恢复" : "暂停"}`,
    );
    return;
  }
  if (parsed.kind === "remove") {
    const ok = removeAutomation(dir, parsed.id);
    ui[ok ? "success" : "warn"](ok ? `任务 ${parsed.id} 已删除` : `找不到任务 ${parsed.id}`);
    return;
  }
  if (parsed.kind === "runs") {
    const runs = loadState(dir).runs.filter((r) => !parsed.id || r.automationId === parsed.id);
    for (const line of formatAutomationRuns(runs, ui.width)) ui.line(line);
    return;
  }
  // daemon
  if (parsed.action === "status") {
    ui.line(daemonStatusLine(dir));
    return;
  }
  if (parsed.action === "start") {
    const launched = launchDaemon(dir, cfg.settingsPath);
    ui[launched.ok ? "success" : "warn"](
      launched.ok
        ? launched.started
          ? `常驻进程已启动（pid ${launched.pid}）`
          : `常驻进程已在运行（pid ${launched.pid}），未重复拉起`
        : `启动失败：${launched.error}`,
    );
    return;
  }
  const stopped = stopDaemon(dir);
  ui[stopped ? "success" : "warn"](
    stopped ? "常驻进程已停止" : "没有正在运行的常驻进程",
  );
}
