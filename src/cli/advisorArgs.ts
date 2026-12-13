/**
 * CLI --advisor 启动覆盖（issue #162）。从 bootstrap 拆出，避免撑破行数上限。
 */
import {
  ensureAdvisorBinding,
  parseAdvisorToken,
} from "../config/advisor.ts";
import type { Config } from "../config.ts";
import { c } from "../ui/theme.ts";

/** 解析并写入 cfg.advisor。成功返回 null；失败返回已着色的错误文案。 */
export function applyAdvisorCliArg(cfg: Config, rawArg: string): string | null {
  const raw = rawArg.trim();
  if (raw === "") {
    return c.err("✖ --advisor 需要一个值：off | <档位> | <provider>/<model>");
  }
  const parsed = parseAdvisorToken(raw);
  if (parsed.kind === "invalid") {
    return c.err("✖ --advisor " + parsed.reason);
  }
  if (parsed.kind === "status") {
    return c.err("✖ --advisor 不接受 status（请在会话内用 /advisor status）");
  }
  if (parsed.kind === "off") {
    cfg.advisor = ensureAdvisorBinding({ ...(cfg.advisor ?? {}), enabled: false });
  } else if (parsed.kind === "on") {
    cfg.advisor = ensureAdvisorBinding({ ...(cfg.advisor ?? {}), enabled: true });
  } else if (parsed.kind === "tier") {
    cfg.advisor = { enabled: true, tier: parsed.tier };
  } else {
    cfg.advisor = { enabled: true, provider: parsed.provider, model: parsed.model };
  }
  return null;
}
