/**
 * 生成 CI 运行时用的 settings.json。
 *
 * 背景：neo 的 -p 在没有任何 settings.json 时直接 exit 2（bootstrap.ts:277-280），
 * 即使 NEO_API_KEY 等环境变量齐全也不行 —— providers 数组只能来自文件。
 *
 * 安全口径（Boris 复审 #72 R1）：**settings.json 绝不写进 GITHUB_WORKSPACE**。
 *  - 文件写到调用方给的目录（github-action.ts 用 $RUNNER_TEMP/neo-github-action-config，
 *    在 workspace 之外）；neo 用 `cwd=<该目录>` + `-C <workspace>` 启动：
 *    loadConfig 按 process.cwd() 找到本文件，agent 的工作根仍是目标仓库。
 *  - 因此 -y 下 agent 在 workspace 里读不到任何含密钥的配置。
 *  - 文件权限 0600。
 *
 * 为什么 api_key 写真实值而不是占位符：classifier/llm.ts:71-73 与
 * config.ts:893/912/970（applyTier / switchProvider）直接读 providers[].apiKey，
 * 占位符会让这些路径把假 key 发给网关。config.ts 顶在 1000 行守卫上不能改，
 * 所以改用「真实 key 写在 workspace 之外的配置文件」这个不碰核心的方案。
 *
 * 纯函数 `buildSettingsObject()` 返回对象；`writeSettings()` 负责落盘（0600）。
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

/** 生成最小可用的配置对象。api_key 用真实值（文件本身在 workspace 之外）。 */
export function buildSettingsObject(env: SettingsEnv): Record<string, unknown> {
  const provider = env.NEO_PROVIDER || "github";
  const model = env.NEO_MODEL || "default";
  const baseUrl = env.NEO_BASE_URL || "https://api.openai.com/v1";
  const apiKey = env.NEO_API_KEY || "";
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
 * 写 settings.json 到指定目录，权限 0600。
 * 调用方必须传 workspace 之外的目录（见 github-action.ts）。
 * 返回写入路径与内容（内容含密钥，调用方不得打印）。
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
