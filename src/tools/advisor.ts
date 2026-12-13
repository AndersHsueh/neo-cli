/**
 * advisor 工具（issue #162）：零参数，主模型在关键节点调用。
 * 实际咨询由宿主 Agent.consultAdvisor 完成；本工具只做门面。
 */
import { ADVISOR_DISABLED } from "../config/advisor.ts";
import { ToolError, type ToolImpl } from "./types.ts";

export const ADVISOR_TOOL_NAME = "advisor";

export const advisorTool: ToolImpl = {
  sensitive: false,
  kind: "neither",
  parallelizable: false,
  spec: {
    type: "function",
    function: {
      name: ADVISOR_TOOL_NAME,
      description:
        "向独立顾问模型咨询：把当前完整对话（含工具结果）交给顾问，获取只读审阅建议。" +
        "适合动手前确认方案、反复失败/卡住、换方向前、宣称完成前。" +
        "顾问不改文件、不跑命令；建议以本工具结果返回。无参数。",
      parameters: {
        type: "object",
        properties: {},
        required: [],
      },
    },
  },
  async execute(_args, ctx) {
    const host = ctx.host as { consultAdvisor?: () => Promise<string> } | undefined;
    if (!host || typeof host.consultAdvisor !== "function") {
      return ADVISOR_DISABLED;
    }
    try {
      ctx.onNotice?.("咨询顾问…");
      return await host.consultAdvisor();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new ToolError(msg || ADVISOR_DISABLED);
    }
  },
};
