/**
 * settings.json 顶层 advisor 段（issue #162）。
 *
 * 解析失败不致命：忽略该段并返回默认关闭。写回只碰用户级路径（测试注入 HOME）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  isModelTier,
  normalizeTierName,
  type AdvisorConfig,
  type ModelTier,
} from "./types.ts";
import { tierRank } from "../classifier/types.ts";
import { userSettingsPath } from "./settingsPath.ts";

/** v1 默认顾问档：快主 + 强顾。 */
export const DEFAULT_ADVISOR_TIER: ModelTier = "deep_reasoning";

/** 单次咨询默认超时（毫秒）。 */
export const ADVISOR_TIMEOUT_MS = 120_000;

/** 固定失败文案：主模型继续，不回退代答。 */
export const ADVISOR_UNAVAILABLE = "顾问不可用，请自行判断并继续。";
export const ADVISOR_TIMEOUT = "顾问咨询超时，请自行判断并继续。";
export const ADVISOR_EMPTY = "顾问返回了空回答，请自行判断并继续。";
export const ADVISOR_DISABLED = "顾问未开启。";
export const ADVISOR_OVERFLOW = "顾问上下文溢出（裁剪后仍超限），请自行判断并继续。";

export function resolveAdvisor(raw: unknown): AdvisorConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { enabled: false };
  }
  const r = raw as Record<string, unknown>;
  const enabled = r["enabled"] === true;
  const out: AdvisorConfig = { enabled };
  const tierRaw = r["tier"];
  if (typeof tierRaw === "string" && isModelTier(tierRaw)) out.tier = tierRaw;
  const provider = r["provider"];
  if (typeof provider === "string" && provider.trim() !== "") out.provider = provider.trim();
  const model = r["model"];
  if (typeof model === "string" && model.trim() !== "") out.model = model.trim();
  const timeout = r["timeout_ms"] ?? r["timeoutMs"];
  if (typeof timeout === "number" && Number.isFinite(timeout) && timeout >= 1_000) {
    out.timeoutMs = Math.min(600_000, Math.floor(timeout));
  }
  // 显式 provider+model 优先于档位。
  if (out.provider && out.model) {
    delete out.tier;
  }
  return out;
}

/** 开关为 on 但无绑定时，落到默认 deep_reasoning。 */
export function ensureAdvisorBinding(cfg: AdvisorConfig): AdvisorConfig {
  if (!cfg.enabled) return cfg;
  if (cfg.provider && cfg.model) return cfg;
  if (cfg.tier) return cfg;
  return { ...cfg, tier: DEFAULT_ADVISOR_TIER };
}

/** 顾问档弱于主档时的软警告文案；同档/更强/显式 provider-model → null。 */
export function advisorWeakWarning(
  mainTier: ModelTier,
  advisor: AdvisorConfig,
): string | null {
  if (!advisor.enabled) return null;
  if (advisor.provider && advisor.model) return null;
  const at = advisor.tier;
  if (!at) return null;
  if (tierRank(at) < tierRank(mainTier)) {
    return "顾问档弱于主档，补位效果通常较差；竞品要求顾问 ≥ 主模型。";
  }
  return null;
}

/** 展示用绑定描述。 */
export function describeAdvisorBinding(advisor: AdvisorConfig): string {
  if (advisor.provider && advisor.model) return advisor.provider + "/" + advisor.model;
  if (advisor.tier) return advisor.tier === "deep_reasoning" ? "deep" : advisor.tier;
  return "（未绑定）";
}

/**
 * 把顾问默认写回用户级 settings.json（只改 advisor 键，其余原样保留）。
 * 路径默认 userSettingsPath()；测试可传入临时路径。
 */
export function persistAdvisorSettings(
  advisor: AdvisorConfig,
  path: string = userSettingsPath(),
): void {
  let raw: Record<string, unknown> = {};
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        raw = parsed as Record<string, unknown>;
      }
    } catch {
      raw = {};
    }
  }
  const body: Record<string, unknown> = { enabled: advisor.enabled === true };
  if (advisor.provider && advisor.model) {
    body["provider"] = advisor.provider;
    body["model"] = advisor.model;
  } else if (advisor.tier) {
    body["tier"] = advisor.tier;
  }
  if (advisor.timeoutMs !== undefined) body["timeout_ms"] = advisor.timeoutMs;
  raw["advisor"] = body;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(raw, null, 2) + "\n", "utf8");
}

/** 解析 CLI / 斜杠的档位或 provider/model 令牌。 */
export function parseAdvisorToken(
  token: string,
):
  | { kind: "off" }
  | { kind: "on" }
  | { kind: "status" }
  | { kind: "tier"; tier: ModelTier }
  | { kind: "explicit"; provider: string; model: string }
  | { kind: "invalid"; reason: string } {
  const t = token.trim();
  if (t === "") return { kind: "invalid", reason: "空参数" };
  if (t === "off") return { kind: "off" };
  if (t === "on") return { kind: "on" };
  if (t === "status") return { kind: "status" };
  if (t.includes("/")) {
    const slash = t.indexOf("/");
    const provider = t.slice(0, slash).trim();
    const model = t.slice(slash + 1).trim();
    if (!provider || !model) {
      return { kind: "invalid", reason: "provider/model 格式不完整" };
    }
    return { kind: "explicit", provider, model };
  }
  const tier = normalizeTierName(t);
  if (tier) return { kind: "tier", tier };
  return {
    kind: "invalid",
    reason:
      '未知参数 "' +
      t +
      '"。可用：on / off / status / deep|balanced|fast|default|deep_reasoning / <provider>/<model>',
  };
}
