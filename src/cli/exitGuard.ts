/**
 * issue #141：/exit、/quit、会真正退出的 Ctrl+C、空框 Ctrl+D 共用的未结束清单。
 *
 * 有未结束项时第一次只列出并说明，不退出；再执行一次同一退出动作才放行。
 * 没有则不拦、不提示。Esc 不走这里。
 */
import { activeWorkflowRuntime } from "../workflow/runtime.ts";

export interface ExitGuardSources {
  /** 全部后台任务；只把 status === "running" 算进去。 */
  tasks?: () => readonly { id: string; status: string; kind?: string }[];
  /** 全部 /ps；running 与 timeout 仍活着。 */
  shells?: () => readonly { id: string; status: string }[];
  /** /monitor。非 running 的跳过。 */
  monitors?: () => readonly { id: string; status?: string }[];
  loopLive?: () => boolean;
  driveLive?: () => boolean;
}

export interface UnfinishedExitItem {
  kind: "workflow" | "task" | "ps" | "monitor" | "loop" | "drive";
  line: string;
}

let sources: ExitGuardSources = {};
let exitArmed = false;

export function bindExitGuardSources(next: ExitGuardSources | null): void {
  sources = next ?? {};
}

export function disarmSessionExit(): void {
  exitArmed = false;
}

/** 未结束工作流（running 与 paused）、运行中的 /tasks，以及 cleanup 会停掉且仍活着的 /ps /monitor /loop /drive。 */
export function listUnfinishedExit(): UnfinishedExitItem[] {
  const items: UnfinishedExitItem[] = [];
  for (const run of activeWorkflowRuntime()?.list() ?? []) {
    if (run.status !== "running" && run.status !== "paused") continue;
    const state = run.status === "paused" ? "已暂停" : "运行中";
    items.push({ kind: "workflow", line: `工作流 ${run.id}（${state}）` });
  }
  for (const task of sources.tasks?.() ?? []) {
    if (task.status !== "running") continue;
    items.push({ kind: "task", line: `后台任务 ${task.id}（/tasks，运行中）` });
  }
  for (const shell of sources.shells?.() ?? []) {
    if (shell.status !== "running" && shell.status !== "timeout") continue;
    const state = shell.status === "timeout" ? "超时仍在运行" : "运行中";
    items.push({ kind: "ps", line: `/ps ${shell.id}（${state}）` });
  }
  for (const monitor of sources.monitors?.() ?? []) {
    if (monitor.status && monitor.status !== "running") continue;
    items.push({ kind: "monitor", line: `/monitor ${monitor.id}（运行中）` });
  }
  if (sources.loopLive?.()) items.push({ kind: "loop", line: "/loop（运行中）" });
  if (sources.driveLive?.()) items.push({ kind: "drive", line: "/drive（运行中）" });
  return items;
}

function formatUnfinishedExit(items: UnfinishedExitItem[]): string {
  return [
    "有未结束项。退出进程会停掉它们，且不可恢复（--resume 只会看到已中断）：",
    ...items.map((item) => `· ${item.line}`),
    "再执行一次同一退出动作会退出进程并停掉它们。Esc 不会停止或暂停工作流，也不会退出。",
  ].join("\n");
}

/** 有未结束项时第一次返回 true（已提示）。第二次或没有未结束项时返回 false。 */
export function blockSessionExit(ui: { warn: (message: string) => void }): boolean {
  const items = listUnfinishedExit();
  if (items.length === 0) {
    exitArmed = false;
    return false;
  }
  if (exitArmed) {
    exitArmed = false;
    return false;
  }
  exitArmed = true;
  ui.warn(formatUnfinishedExit(items));
  return true;
}

/** 三条退出路径的同一道门：拦住就返回，放行才调用 shutdown。 */
export function requestProcessExit(
  ui: { warn: (message: string) => void },
  shutdown: () => void,
): void {
  if (blockSessionExit(ui)) return;
  shutdown();
}
