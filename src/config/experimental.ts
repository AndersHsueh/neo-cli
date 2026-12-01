/**
 * settings.json 顶层 `experimental` 段的解析。
 *
 * 只把布尔读出来。开不开工作流 / Code Mode / Agent Teams 不在这里决定
 * （见各 flag.ts：env 强制关 > env 强制开 > 仅用户级 settings 为 true）。
 */
import type { ExperimentalConfig } from "./types.ts";

export function resolveExperimental(raw: unknown): ExperimentalConfig {
  const exp = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    codeMode: exp["code_mode"] === true,
    agentTeams: exp["agent_teams"] === true,
    workflows: exp["workflows"] === true,
  };
}
