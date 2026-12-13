/**
 * /tools 与启动 banner 共用的可见工具名（issue #162）。
 *
 * 规划态用 toolNames，否则 mainToolNames；run_js / run_workflow 按暴露条件补回或滤掉；
 * advisor 是条件工具：只有运行时顾问开启（agent.advisorState，与 toolSpecsFor 同口径）
 * 且不是子代理时才列出，规划态同样按此判断。
 */
import type { Agent } from "../agent.ts";
import type { Config } from "../config.ts";
import { mainToolNames, toolNames } from "../tools/index.ts";
import { ADVISOR_TOOL_NAME } from "../tools/advisor.ts";
import { CODE_MODE_TOOL_NAME, codeModeExposed } from "../tools/codeMode.ts";
import { workflowsExposed } from "../workflow/flag.ts";
import { WORKFLOW_TOOL_NAME } from "../workflow/types.ts";

export function visibleToolNamesForSession(agent: Agent, cfg: Config): string[] {
  const baseNames = agent.planning ? toolNames(cfg) : mainToolNames(cfg);
  const expose = {
    nonInteractive: agent.opt.nonInteractive === true,
    isSubagent: agent.opt.isSubagent === true,
    planning: agent.planning,
  };
  const codeModeOn = codeModeExposed(cfg, expose);
  const workflowsOn = workflowsExposed(cfg, expose);
  let names = codeModeOn
    ? (baseNames.includes(CODE_MODE_TOOL_NAME) ? baseNames : [...baseNames, CODE_MODE_TOOL_NAME])
    : baseNames.filter((n) => n !== CODE_MODE_TOOL_NAME);
  names = workflowsOn
    ? (names.includes(WORKFLOW_TOOL_NAME) ? names : [...names, WORKFLOW_TOOL_NAME])
    : names.filter((n) => n !== WORKFLOW_TOOL_NAME);
  const advisorOn = agent.advisorState.enabled === true && agent.opt.isSubagent !== true;
  names = advisorOn
    ? (names.includes(ADVISOR_TOOL_NAME) ? names : [...names, ADVISOR_TOOL_NAME])
    : names.filter((n) => n !== ADVISOR_TOOL_NAME);
  return names;
}
