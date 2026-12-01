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
    case "done":
      return "已完成";
    case "error":
      return "失败";
    case "cancelled":
      return "已取消";
  }
}

/** 永远先列表。等待名额不是失败。 */
export function formatWorkflowLines(runs: readonly WorkflowSnapshot[]): string[] {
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
  lines.push("  /workflows stop [id] 停止整个运行 · /workflows save <id> <name> 只保存已成功的运行");
  lines.push("  /undo 会把多个代理的写混在一起（检查点不按代理拆）。");
  return lines;
}

/** 输入框下方一行。没有未结束的 run 时返回 null（不画）。 */
export function formatStatusText(runs: readonly WorkflowSnapshot[]): string | null {
  const active = runs.filter((r) => r.status === "running");
  if (active.length === 0) return null;
  const run = active[0]!;
  const stage = run.currentStage ? `阶段 ${run.currentStage}` : "尚未分阶段";
  const approval = run.waitingApproval > 0 ? ` · ${run.waitingApproval} 个等待审批` : "";
  const more = active.length > 1 ? ` · 另有 ${active.length - 1} 个未结束` : "";
  return (
    `工作流 ${run.id} · ${stage} · 在飞 ${run.inFlight} / 等待 ${run.waiting} / 上限 ${run.cap}` +
    ` · 本 run ${tokens(run.usage)}${approval}${more} · /workflows 查看或停止`
  );
}
