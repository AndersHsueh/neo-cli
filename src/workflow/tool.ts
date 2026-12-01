/**
 * run_workflow：提交一段 JS 编排脚本，立刻返回运行 id。
 * 审批与 run_js 同桶（decidePermission）；问的是能不能提交这段脚本。
 */
import { ToolError, gateTool, notExecuted, type ToolCtx, type ToolImpl } from "../tools/types.ts";
import { workflowsExposed } from "./flag.ts";
import { activeWorkflowRuntime } from "./runtime.ts";
import { workflowScript } from "./scriptContext.ts";
import { WORKFLOW_TOOL_NAME } from "./types.ts";

export function workflowPromptSection(): string {
  return (
    "- run_workflow（实验性动态工作流）：提交一段 JavaScript 编排脚本，立刻返回运行 id，脚本在主回合之外跑，主会话可以继续输入。" +
    "脚本里只有 host 与 console，没有 tools。`host.spawn({ prompt, agent?, tier?, isolation? })` 立刻返回句柄，`await` 得到 `{ status, report, usage }`；" +
    "`host.stage(name)` 标阶段；用 `return` 交回整次运行的摘要。spawn 走现有子代理，权限、审批和 hooks 不另开旁路。" +
    "适用于全库排查、大迁移、交叉核验；不要把小任务写成工作流。不接受 TypeScript。在飞上限 5，超出的排队而不是失败。用 /workflows 查看、暂停或停止。"
  );
}

function exposedNow(ctx: ToolCtx): boolean {
  const host = ctx.host as
    | { planning?: boolean; opt?: { nonInteractive?: boolean; isSubagent?: boolean } }
    | undefined;
  return workflowsExposed(ctx.cfg, {
    nonInteractive: ctx.nonInteractive === true || host?.opt?.nonInteractive === true,
    isSubagent: ctx.isSubagent === true || host?.opt?.isSubagent === true,
    planning: host?.planning === true,
  });
}

export const runWorkflowTool: ToolImpl = {
  sensitive: true,
  kind: "capability",
  parallelizable: false,
  spec: {
    type: "function",
    function: {
      name: WORKFLOW_TOOL_NAME,
      description:
        "提交一段 JavaScript 编排脚本并立刻返回运行 id（不等脚本跑完，主会话可以继续）。" +
        "脚本只能用 host.spawn({ prompt, agent?, tier?, isolation? })、host.stage(name) 和 return；没有 tools。" +
        "await spawn 得到 { status, report, usage }。适用于全库排查、大迁移、交叉核验，不要用于小任务。" +
        "只接受 JavaScript。不在开跑前提供阶段计划或预计代理数。",
      parameters: {
        type: "object",
        properties: {
          code: {
            type: "string",
            description:
              "JavaScript 函数体。示例：`host.stage(\"audit\"); const a = await host.spawn({ prompt: \"列出 src 里的风险\" }); return a.report;`",
          },
        },
        required: ["code"],
      },
    },
  },
  async execute(args, ctx) {
    if (workflowScript.getStore()) {
      throw new ToolError("工作流脚本不能再启动工作流");
    }
    if (!exposedNow(ctx)) {
      throw new ToolError("工作流未开启，或当前入口不暴露 run_workflow（仅交互 TTY、非规划态、非子代理）。");
    }
    const code = String(args["code"] ?? "");
    if (code.trim() === "") throw new ToolError("code 为空");
    const detail =
      "工作流：是否允许主代理提交这段编排脚本（不是 run_js；脚本将在后台按阶段派子代理。" +
      "开跑前没有阶段计划，也没有预计代理数）\n" +
      code;
    const denied = await gateTool(ctx, WORKFLOW_TOOL_NAME, args, detail);
    if (denied !== null) notExecuted(denied);
    const rt = activeWorkflowRuntime();
    if (!rt) throw new ToolError("当前会话没有工作流运行时");
    const started = rt.start({ source: code, origin: "run_workflow" });
    return (
      `工作流已启动（id=${started.id}）。主会话可以继续输入。` +
      "用 /workflows 查看进度，/workflows pause 暂停，/workflows stop 停止。结束时才会把 return 值注入本会话。"
    );
  },
};
