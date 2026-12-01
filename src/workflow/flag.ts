/**
 * workflow/flag.ts — 动态工作流实验开关（issue #129）。
 *
 * 照 tools/codeMode.ts / team/flag.ts 的三级判定：
 *   NEO_EXPERIMENTAL_WORKFLOWS=0 强制关 > =1 强制开 >
 *   用户级 ~/.neo/settings.json 的 experimental.workflows === true。
 * 工作区 / 启动目录的 settings.json 写 true 不算。
 * 实现不得写入 ~/.neo/settings.json。
 */
import { resolve } from "node:path";

import type { Config } from "../config/types.ts";
import { userSettingsPath } from "../config/settingsPath.ts";

export const WORKFLOWS_ENV = "NEO_EXPERIMENTAL_WORKFLOWS";

export const WORKFLOWS_OFF_HINT =
  "工作流未开启：在用户级 ~/.neo/settings.json 设置 experimental.workflows=true，或设 NEO_EXPERIMENTAL_WORKFLOWS=1（=0 强制关闭；工作区或启动目录的 settings 写 true 不算）。默认关闭。";

export function workflowsEnabled(cfg: Config): boolean {
  const env = (process.env[WORKFLOWS_ENV] ?? "").trim();
  if (env === "0") return false;
  if (env === "1") return true;
  if (cfg.experimental?.workflows !== true) return false;
  const loaded = cfg.settingsPath;
  if (loaded === null || loaded === undefined || loaded === "") return false;
  return resolve(loaded) === resolve(userSettingsPath());
}

/**
 * 本轮是否暴露启动工具：开关开 + 交互 TTY + 不是子代理 + 不是规划态。
 * 对齐 codeModeExposed，不对齐 agentTeamsExposed（后者不排除 planning）。
 */
export function workflowsExposed(
  cfg: Config,
  opts: { nonInteractive: boolean; isSubagent: boolean; planning: boolean },
): boolean {
  if (!workflowsEnabled(cfg)) return false;
  if (opts.nonInteractive) return false;
  if (opts.isSubagent) return false;
  if (opts.planning) return false;
  return true;
}

/** 提示词用的「已开启」判据（交互 TUI；规划态由 toolSpecsFor 再滤）。 */
export function workflowsVisibleForPrompt(cfg: Config, nonInteractive: boolean): boolean {
  return workflowsExposed(cfg, { nonInteractive, isSubagent: false, planning: false });
}

/** 打开成功时打一行，说明管到哪、怎么关。 */
export function workflowsEnableLine(): string {
  const env = (process.env[WORKFLOWS_ENV] ?? "").trim();
  if (env === "1") {
    return "工作流已开启（NEO_EXPERIMENTAL_WORKFLOWS=1，仅交互会话）。/workflows 查看、暂停、继续、停止或保存；关掉请设 NEO_EXPERIMENTAL_WORKFLOWS=0。";
  }
  return "工作流已开启（用户级 ~/.neo/settings.json 的 experimental.workflows=true，仅交互会话）。/workflows 查看、暂停、继续、停止或保存；关掉请改回 false 或设 NEO_EXPERIMENTAL_WORKFLOWS=0。";
}
