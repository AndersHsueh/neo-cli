/**
 * team/flag.ts — Agent Teams 实验开关（issue #92）。
 *
 * 照抄 tools/codeMode.ts 的三级判定：
 *   NEO_EXPERIMENTAL_AGENT_TEAMS=0 强制关 > =1 强制开 >
 *   用户级 ~/.neo/settings.json 的 experimental.agent_teams === true。
 * 工作区 / 启动目录的 settings.json 写 true 不算 —— 克隆来的仓库不能替用户开队友。
 */
import { resolve } from "node:path";

import type { Config } from "../config/types.ts";
import { userSettingsPath } from "../config/settingsPath.ts";

export const AGENT_TEAMS_ENV = "NEO_EXPERIMENTAL_AGENT_TEAMS";

export function agentTeamsEnabled(cfg: Config): boolean {
  const env = (process.env[AGENT_TEAMS_ENV] ?? "").trim();
  if (env === "0") return false;
  if (env === "1") return true;
  if (cfg.experimental?.agentTeams !== true) return false;
  const loaded = cfg.settingsPath;
  if (loaded === null || loaded === undefined || loaded === "") return false;
  return resolve(loaded) === resolve(userSettingsPath());
}

/**
 * 交互会话才暴露 team 工具/命令：-p（即使 -y）、ACP、子代理都不参与。
 */
export function agentTeamsExposed(cfg: Config, opts: { nonInteractive: boolean; isSubagent: boolean }): boolean {
  if (!agentTeamsEnabled(cfg)) return false;
  if (opts.nonInteractive) return false;
  if (opts.isSubagent) return false;
  return true;
}
