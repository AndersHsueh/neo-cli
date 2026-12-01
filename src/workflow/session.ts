/**
 * 交互会话接上工作流运行时。-p / 非 TTY 不接。
 * 关掉开关时不拆掉已经在跑的表（界面不能假装它不存在）。
 */
import type { Agent } from "../agent.ts";
import type { Message } from "../llm.ts";
import { workflowsEnableLine, workflowsEnabled, workflowsExposed } from "./flag.ts";
import { launchWorkflowAgent } from "./launch.ts";
import { bindWorkflowRuntime, WorkflowRuntime, workflowRunningCount } from "./runtime.ts";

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
  const rt = new WorkflowRuntime({
    confirm: (question, signal) => opts.agent.io.confirm(question, signal),
    runAgent: (job) => launchWorkflowAgent(opts.agent, job, save ? (msgs) => save(job.id, msgs) : undefined),
  });
  bindWorkflowRuntime(rt);
  const exposed = workflowsExposed(opts.agent.config, {
    nonInteractive: opts.agent.opt.nonInteractive === true,
    isSubagent: opts.agent.opt.isSubagent === true,
    planning: opts.agent.planning,
  });
  if (exposed) opts.ui.info(workflowsEnableLine());
}
