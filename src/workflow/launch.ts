/**
 * 把一次 spawn 交给现有 runSubagent。
 * 不走 BackgroundTasks，不占用 bg-N，不把用量记进主代理 /cost。
 */
import type { Agent } from "../agent.ts";
import type { Message } from "../llm.ts";
import { runSubagent } from "../tools/task.ts";
import type { ToolCtx } from "../tools/types.ts";
import { zeroUsage, type SpawnResult, type WorkflowAgentJob } from "./types.ts";

function stripUsageFooter(text: string): string {
  const mark = "\n\n— 子代理用量:";
  const i = text.lastIndexOf(mark);
  return i === -1 ? text.trim() : text.slice(0, i).trim();
}

export async function launchWorkflowAgent(
  main: Agent,
  job: WorkflowAgentJob,
  onMessages?: (messages: Message[]) => void,
): Promise<SpawnResult> {
  const usage = zeroUsage();
  const ctx: ToolCtx = {
    cfg: main.config,
    approve: job.approve,
    signal: job.signal,
    ...(main.opt.checkpoint ? { checkpoint: main.opt.checkpoint } : {}),
  };
  try {
    const text = await runSubagent(
      main,
      job.prompt,
      job.tier,
      ctx,
      undefined,
      onMessages ? { onMessages } : undefined,
      {
        jobId: job.id,
        agentName: job.agent,
        isolation: job.isolation,
        approve: job.approve,
        failOnError: true,
        onUsage: (u) => {
          usage.prompt = u.prompt;
          usage.completion = u.completion;
          usage.thinking = u.thinking;
        },
      },
      job.agent,
    );
    if (job.signal.aborted) return { status: "cancelled", report: "", usage };
    return { status: "done", report: stripUsageFooter(text), usage };
  } catch (e) {
    if (job.signal.aborted || (e as Error)?.name === "AbortError") {
      return { status: "cancelled", report: "", usage };
    }
    const message = (e as Error)?.message ?? String(e);
    if (message === "子代理被取消") return { status: "cancelled", report: "", usage };
    return { status: "error", report: message, usage };
  }
}
