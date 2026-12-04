/**
 * /workflows 列表与输入框下方摘要。只渲染快照，不写运行时。
 */
import { WORKFLOW_IN_FLIGHT_CAP, type WorkflowSnapshot, type WorkflowUsage } from "./types.ts";

function tokens(u: WorkflowUsage): string {
  return `prompt ${u.prompt} / completion ${u.completion} / thinking ${u.thinking}`;
}

function statusWord(status: WorkflowSnapshot["status"]): string {
  switch (status) {
    case "running":
      return "运行中";
    case "paused":
      return "已暂停";
    case "done":
      return "已完成";
    case "error":
      return "失败";
    case "cancelled":
      return "已取消";
  }
}

export interface WorkflowFooterKey {
  id: string;
  action: "pause" | "resume";
  label: string;
}

/**
 * 页脚 Alt+P 只在按下去一定能暂停或继续时给出。
 * 多个未结束、开关关掉、已经结束：返回 null，调用方不要画灰键。
 */
export function visibleWorkflowFooterKey(
  enabled: boolean,
  runs: readonly WorkflowSnapshot[],
): WorkflowFooterKey | null {
  if (!enabled) return null;
  const running = runs.filter((r) => r.status === "running");
  const paused = runs.filter((r) => r.status === "paused");
  if (running.length === 1 && paused.length === 0) {
    return { id: running[0]!.id, action: "pause", label: "Alt+P 暂停" };
  }
  if (paused.length === 1 && running.length === 0) {
    return { id: paused[0]!.id, action: "resume", label: "Alt+P 继续" };
  }
  return null;
}

/** 永远先列表。等待名额不是失败。controls 为真才写出暂停/继续入口。 */
export function formatWorkflowLines(
  runs: readonly WorkflowSnapshot[],
  opts?: { controls?: boolean },
): string[] {
  if (runs.length === 0) {
    return [
      "没有工作流。让模型用 run_workflow 提交编排脚本；成功后用 /workflows save <id> <name> 存到 ~/.neo/workflows/（无参）。",
    ];
  }
  const lines: string[] = [`工作流（在飞上限 ${WORKFLOW_IN_FLIGHT_CAP}）`];
  for (const run of runs) {
    const stage = run.currentStage ? `阶段 ${run.currentStage}` : "尚未分阶段";
    const waitNote = run.waitingApproval > 0 ? ` · ${run.waitingApproval} 个等待审批` : "";
    const secs = Math.max(0, Math.round(run.elapsedMs / 1000));
    lines.push(
      `  ${run.id}  ${statusWord(run.status)}  ${run.origin}  ${stage}  在飞 ${run.inFlight} / 等待 ${run.waiting} / 上限 ${run.cap}  ${tokens(run.usage)}  ${secs}s${waitNote}`,
    );
    if (run.error) lines.push(`      失败：${run.error}`);
    if (run.stages.length === 0) {
      lines.push("      （还没有阶段）");
    }
    for (const s of run.stages) {
      lines.push(
        `      阶段 ${s.name}：在飞 ${s.running} · 等待 ${s.waiting} · 等待审批 ${s.waitingApproval} · 完成 ${s.done} · 失败 ${s.error} · 已取消 ${s.cancelled} · ${tokens(s.usage)}`,
      );
    }
  }
  if (opts?.controls) {
    lines.push("  /workflows pause [id] 暂停（不再派新的子代理，在飞的会跑完） · /workflows resume [id] 继续");
  }
  lines.push("  /workflows stop [id] 停止整个运行 · /workflows save <id> <name> 只保存已成功的运行");
  lines.push("  /undo 会把多个代理的写混在一起（检查点不按代理拆）。");
  return lines;
}

/** 输入框下方一行。没有未结束的 run 时返回 null（不画）。暂停也算未结束。 */
export function formatStatusText(runs: readonly WorkflowSnapshot[]): string | null {
  const active = runs.filter((r) => r.status === "running" || r.status === "paused");
  if (active.length === 0) return null;
  const run = active[0]!;
  const stage = run.currentStage ? `阶段 ${run.currentStage}` : "尚未分阶段";
  const approval = run.waitingApproval > 0 ? ` · ${run.waitingApproval} 个等待审批` : "";
  const more = active.length > 1 ? ` · 另有 ${active.length - 1} 个未结束` : "";
  const paused = run.status === "paused" ? "已暂停 · " : "";
  return (
    `工作流 ${run.id} · ${paused}${stage} · 在飞 ${run.inFlight} / 等待 ${run.waiting} / 上限 ${run.cap}` +
    ` · 本 run ${tokens(run.usage)}${approval}${more} · /workflows 查看或停止`
  );
}
