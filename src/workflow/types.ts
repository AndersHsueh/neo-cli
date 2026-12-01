/** 动态工作流（issue #129）的共享类型与常量。 */

export const WORKFLOW_TOOL_NAME = "run_workflow";

/** 宿主 API 版本。写入保存文件；再跑时不一致就拒绝。 */
export const WORKFLOW_API_VERSION = 1;

/** 同时在飞的子代理上限。超出排队，不拒绝。 */
export const WORKFLOW_IN_FLIGHT_CAP = 5;

export interface WorkflowUsage {
  prompt: number;
  completion: number;
  thinking: number;
}

export function zeroUsage(): WorkflowUsage {
  return { prompt: 0, completion: 0, thinking: 0 };
}

export function addUsage(into: WorkflowUsage, extra: WorkflowUsage): void {
  into.prompt += extra.prompt;
  into.completion += extra.completion;
  into.thinking += extra.thinking;
}

/** spawn 句柄 await 的结果。取消也走这个形状，不往外抛。 */
export interface SpawnResult {
  status: "done" | "error" | "cancelled";
  report: string;
  usage: WorkflowUsage;
}

export interface StageSnapshot {
  name: string;
  running: number;
  waiting: number;
  waitingApproval: number;
  done: number;
  error: number;
  cancelled: number;
  usage: WorkflowUsage;
}

/** queued = 在等在飞名额；waiting_approval = 已进入审批队列（同一时间只有一张确认卡）。 */
export type WorkflowAgentStatus = "queued" | "running" | "waiting_approval" | "done" | "error" | "cancelled";

export interface WorkflowAgentSnapshot {
  id: string;
  status: WorkflowAgentStatus;
  stage: string;
  agent?: string;
}

export interface WorkflowSnapshot {
  id: string;
  status: "running" | "paused" | "done" | "error" | "cancelled";
  origin: string;
  currentStage: string;
  stages: StageSnapshot[];
  agents: WorkflowAgentSnapshot[];
  inFlight: number;
  waiting: number;
  waitingApproval: number;
  cap: number;
  usage: WorkflowUsage;
  elapsedMs: number;
  error?: string;
  sourceChars: number;
}

export interface WorkflowAgentJob {
  id: string;
  prompt: string;
  agent?: string;
  tier?: string;
  isolation?: string;
  signal: AbortSignal;
  approve: (tool: string, detail: string, signal?: AbortSignal) => Promise<boolean>;
}
