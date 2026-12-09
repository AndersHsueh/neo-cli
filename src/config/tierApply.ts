/**
 * 把已选中的 provider 写进运行时配置，以及「手动指定供应商之后」的切档。
 *
 * 从 config.ts 拆出：档位路由和手动锁定是两套规则，混在加载函数里会把文件撑过行数上限。
 */
import { isImplemented, windowSourceFor, type Config, type ModelTier, type ProviderConfig } from "./types.ts";

/** 把已选中的 provider 写进运行时字段。applyTier 与 switchProvider 共用，避免三处赋值漂移。 */
export function bindResolvedProvider(
  cfg: Config,
  provider: ProviderConfig,
  tier: ModelTier,
  model: string,
): void {
  cfg.modelTier = tier;
  cfg.providerName = provider.name;
  cfg.providerType = provider.type;
  cfg.apiKey = provider.apiKey;
  cfg.baseUrl = provider.baseUrl;
  cfg.model = model;
  cfg.maxTokens = provider.maxTokens ?? cfg.globalDefaults.maxTokens;
  cfg.temperature = provider.temperature ?? cfg.globalDefaults.temperature;
  cfg.contextWindow = provider.contextWindow ?? cfg.globalDefaults.contextWindow;
  cfg.configuredContextWindow = cfg.contextWindow;
  cfg.contextWindowSource = windowSourceFor(cfg, provider.contextWindow);
  cfg.configuredContextWindowExplicit = cfg.contextWindowSource === "config";
}

/**
 * 用户已经手动指定供应商时，只改档位和该供应商自己的模型。
 *
 * 新档位有模型名就用它。没有（空字符串或缺失）则档位照改，模型保持当前值：
 * 换回路由表的另一家供应商会推翻用户刚做的选择；把模型清成空字符串则下一次请求必然失败。
 * 加载配置时缺档会回落到 default_model_name，所以这条只覆盖显式留空的档位。
 */
export function applyManualProviderTier(
  cfg: Config,
  tier: ModelTier,
): { ok: true; degraded: boolean; note?: string } | { ok: false; error: string } {
  const name = cfg.manualProvider ?? "";
  const target = cfg.providers.find((p) => p.name === name);
  if (!target) {
    return { ok: false, error: `手动指定的 provider "${name}" 不在 providers 列表中。` };
  }
  if (!isImplemented(target.type)) {
    return {
      ok: false,
      error:
        `手动指定的 provider "${target.name}" 声明为 ${target.type} 协议，但请求层尚未接入。` +
        `档位未改变，仍在使用 ${cfg.providerName}。`,
    };
  }
  const nextModel = target.models[tier];
  const hasModel = typeof nextModel === "string" && nextModel.length > 0;
  const model = hasModel ? nextModel : cfg.model;
  bindResolvedProvider(cfg, target, tier, model);
  if (!hasModel) {
    return {
      ok: true,
      degraded: false,
      note:
        `供应商 ${target.name} 没有配置 ${tier} 档模型，档位已改为 ${tier}，模型仍是 ${model || "（空）"}。`,
    };
  }
  return { ok: true, degraded: false };
}
