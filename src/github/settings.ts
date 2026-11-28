/**
 * 从环境变量生成 CI 运行时用的 settings.json。
 *
 * 背景：neo 的 -p 在没有任何 settings.json 时直接 exit 2（bootstrap.ts:277-280），
 * 即使 NEO_API_KEY 等环境变量齐全也不行 —— providers 数组只能来自文件。
 * 所以 Action 必须在 runner 上写一份最小配置。
 *
 * 纯函数 `buildSettings()` 返回对象；`writeSettings()` 负责落盘（0600）。
 */
import { mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { join, resolve } from "node:path";

export interface SettingsEnv {
  NEO_API_KEY?: string;
  NEO_BASE_URL?: string;
  NEO_MODEL?: string;
  NEO_PROVIDER?: string;
  NEO_TIER?: string;
  NEO_CLASSIFIER_MODEL?: string;
}

export interface BuiltSettings {
  path: string;
  content: string;
}

/** 生成最小可用的配置对象。provider 名缺省 "github"，与 NEO_PROVIDER 对齐。 */
export function buildSettingsObject(env: SettingsEnv): Record<string, unknown> {
  const provider = env.NEO_PROVIDER || "github";
  const model = env.NEO_MODEL || "default";
  const baseUrl = env.NEO_BASE_URL || "https://api.openai.com/v1";
  const apiKey = env.NEO_API_KEY || "sk-unset";
  const fast = env.NEO_CLASSIFIER_MODEL || model;
  return {
    default_provider: provider,
    default_model_tier: env.NEO_TIER || "default",
    classifier_provider: provider,
    classifier_model_name: fast,
    providers: [
      {
        provider_name: provider,
        api_type: ["openai"],
        base_url: baseUrl,
        api_key: apiKey,
        default_model_name: model,
        deep_reasoning_model_name: model,
        balanced_model_name: model,
        fast_model_name: fast,
        max_tokens: 8192,
        context_window: 200000,
        tools: true,
      },
    ],
    model_routes: {
      default: { provider, model },
      balanced: { provider, model },
      fast: { provider, model: fast },
      deep_reasoning: { provider, model },
    },
  };
}

/**
 * 写 settings.json 到指定目录（默认 cwd），权限 0600。
 * 返回写入路径与内容（内容用于日志校验，不打印密钥）。
 */
export function writeSettings(dir: string, env: SettingsEnv): BuiltSettings {
  const target = resolve(dir);
  mkdirSync(target, { recursive: true });
  const path = join(target, "settings.json");
  const content = JSON.stringify(buildSettingsObject(env), null, 2) + "\n";
  writeFileSync(path, content, { encoding: "utf8", mode: 0o600 });
  chmodSync(path, 0o600);
  return { path, content };
}
