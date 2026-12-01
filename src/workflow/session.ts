/**
 * 交互会话接上工作流运行时。-p / 非 TTY 不接。
 * 关掉开关时不拆掉已经在跑的表（界面不能假装它不存在）。
 */
import type { Agent } from "../agent.ts";
import type { Message } from "../llm.ts";
import { workflowsEnableLine, workflowsEnabled, workflowsExposed } from "./flag.ts";
import { launchWorkflowAgent } from "./launch.ts";
import { activeWorkflowRuntime, bindWorkflowRuntime, WorkflowRuntime, workflowRunningCount } from "./runtime.ts";

export function installSessionWorkflows(opts: {
  agent: Agent;
  interactive: boolean;
  ui: { info: (message: string) => void };
  saveTranscript?: (jobId: string, messages: Message[]) => void;
}): void {
  if (!opts.interactive || !workflowsEnabled(opts.agent.config)) {
    if (workflowRunningCount() === 0) bindWorkflowRuntime(null);
    return;
  }
  const save = opts.saveTranscript;
  const io = opts.agent.io;
  const originalConfirm = io.confirm.bind(io);
  const rt = new WorkflowRuntime({
    confirm: originalConfirm,
    runAgent: (job) => launchWorkflowAgent(opts.agent, job, save ? (msgs) => save(job.id, msgs) : undefined),
  });
  bindWorkflowRuntime(rt);
  // 主会话、后台 task、斜杠确认都进同一条队列。叶子是原来的 confirm，避免再入死锁。
  io.confirm = (question: string, signal?: AbortSignal) => rt.confirmShared(question, signal);
  announceWorkflowIfExposed(opts.agent, opts.ui);
}

/** 规划态不打确认行。暴露变为真（例如离开规划）时再打，且只打一次。 */
export function announceWorkflowIfExposed(agent: Agent, ui: { info: (message: string) => void }): void {
  const rt = activeWorkflowRuntime();
  if (!rt || rt.enableAnnounced) return;
  const exposed = workflowsExposed(agent.config, {
    nonInteractive: agent.opt.nonInteractive === true,
    isSubagent: agent.opt.isSubagent === true,
    planning: agent.planning,
  });
  if (!exposed) return;
  rt.enableAnnounced = true;
  ui.info(workflowsEnableLine());
}
