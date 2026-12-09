/**
 * tests/manual-provider-153.test.ts — 对应 #153。
 *
 * 手动 /provider（或 CLI --provider）之后，自动分类与 /tier 可以改档位，
 * 但不能把会话拉回 model_routes 里的另一个供应商。
 * 没有手动指定时，档位路由表仍决定供应商。
 * /tier 查询在路由表与当前模型不一致时，不再把路由表标成「生效路由」。
 *
 * 运行：bun test tests/manual-provider-153.test.ts
 */
import { describe, expect, test, afterAll } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Agent } from "../src/agent.ts";
import type { Classifier } from "../src/classifier/index.ts";
import { applyTier, switchProvider, type Config, type ModelTier, type ProviderConfig } from "../src/config.ts";
import type { StreamResult } from "../src/llm.ts";
import { captureConsole } from "./helpers.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = join(REPO, "src", "index.ts");
const made: string[] = [];

function provider(
  name: string,
  models: Record<ModelTier, string>,
  extra: Partial<ProviderConfig> = {},
): ProviderConfig {
  return {
    name,
    type: "openai",
    baseUrl: `http://${name}.invalid/v1`,
    apiKey: `sk-${name}`,
    models: { ...models },
    maxTokens: name === "unsloth-local" ? 4096 : 8192,
    temperature: 0.2,
    contextWindow: 8192,
    ...extra,
  };
}

const MINIMAX_MODELS: Record<ModelTier, string> = {
  default: "MiniMax-default",
  deep_reasoning: "MiniMax-M4",
  balanced: "MiniMax-balanced",
  fast: "MiniMax-fast",
};

const UNSLOTH_MODELS: Record<ModelTier, string> = {
  default: "gemma-default",
  deep_reasoning: "gemma-deep",
  balanced: "gemma-balanced",
  fast: "gemma-fast",
};

/** 路由表全部指向 minimax；当前可以停在任意一家。 */
function twoProviders(over: Partial<Config> = {}): Config {
  const minimax = provider("minimax", MINIMAX_MODELS);
  const local = provider("unsloth-local", UNSLOTH_MODELS);
  const route = (model: string | null) => ({ provider: "minimax", model, fallbackAllowed: true });
  return {
    providerName: "minimax",
    providerType: "openai",
    apiKey: minimax.apiKey,
    baseUrl: minimax.baseUrl,
    modelTier: "balanced",
    model: "MiniMax-balanced",
    providers: [minimax, local],
    routes: {
      default: route(null),
      deep_reasoning: route("MiniMax-M4"),
      balanced: route("MiniMax-balanced"),
      fast: route(null),
    },
    manualProvider: null,
    classifierModel: "cls",
    classifierProvider: "minimax",
    legacyFormat: false,
    maxTokensWarnings: [],
    maxTokens: 8192,
    temperature: 0.2,
    contextWindow: 8192,
    contextWindowSource: "config",
    globalDefaults: { maxTokens: 8192, temperature: 0.6, contextWindow: 200_000 },
    compactThreshold: 0.8,
    maxToolIterations: 8,
    cwd: join(tmpdir(), "neo-153"),
    settingsPath: null,
    ...over,
  } as Config;
}

describe("#153 手动供应商与档位", () => {
  test("#153 未手动指定供应商时，applyTier 仍按路由表换供应商", () => {
    const cfg = twoProviders();
    const sw = switchProvider(cfg, "unsloth-local");
    expect(sw.ok).toBe(true);
    expect(cfg.manualProvider ?? null).toBeNull();
    expect(cfg.providerName).toBe("unsloth-local");
    expect(cfg.model).toBe("gemma-balanced");

    const r = applyTier(cfg, "deep_reasoning");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.degraded).toBe(false);
    expect(cfg.modelTier).toBe("deep_reasoning");
    expect(cfg.providerName).toBe("minimax");
    expect(cfg.model).toBe("MiniMax-M4");
    expect(cfg.baseUrl).toBe("http://minimax.invalid/v1");
  });

  test("#153 手动指定供应商后，applyTier 升档不换供应商，并改用该供应商的新档模型", () => {
    const cfg = twoProviders();
    const sw = switchProvider(cfg, "unsloth-local", { manual: true });
    expect(sw.ok).toBe(true);
    expect(cfg.manualProvider).toBe("unsloth-local");
    expect(cfg.model).toBe("gemma-balanced");

    const r = applyTier(cfg, "deep_reasoning");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.degraded).toBe(false);
    expect(cfg.modelTier).toBe("deep_reasoning");
    expect(cfg.providerName).toBe("unsloth-local");
    expect(cfg.model).toBe("gemma-deep");
    expect(cfg.baseUrl).toBe("http://unsloth-local.invalid/v1");
    expect(cfg.apiKey).toBe("sk-unsloth-local");
    expect(cfg.maxTokens).toBe(4096);
  });

  test("#153 手动供应商在新档位没有模型时，保持该供应商与当前模型，并说明原因", () => {
    const cfg = twoProviders();
    const local = cfg.providers.find((p) => p.name === "unsloth-local");
    expect(local).toBeDefined();
    local!.models.deep_reasoning = "";
    switchProvider(cfg, "unsloth-local", { manual: true });
    const kept = cfg.model;

    const r = applyTier(cfg, "deep_reasoning");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(cfg.providerName).toBe("unsloth-local");
    expect(cfg.modelTier).toBe("deep_reasoning");
    expect(cfg.model).toBe(kept);
    expect(cfg.model).toBe("gemma-balanced");
    expect(r.note ?? "").toContain("unsloth-local");
    expect(r.note ?? "").toContain("deep_reasoning");
    expect(cfg.providerName).not.toBe("minimax");
  });

  test("#153 手动指定供应商后，自动分类升档不换供应商", async () => {
    const cfg = twoProviders();
    switchProvider(cfg, "unsloth-local", { manual: true });
    const seen: Array<{ provider: string; model: string }> = [];
    const classifier = {
      classify: async () => ({ tier: "deep_reasoning" as const, reason: "需要更深推理", source: "rule" }),
    } as unknown as Classifier;
    const agent = new Agent({
      cfg,
      console: captureConsole().ui,
      mode: "auto-all",
      systemPrompt: "sys",
      chatStream: async (requestCfg: Config): Promise<StreamResult> => {
        seen.push({ provider: requestCfg.providerName, model: requestCfg.model });
        return {
          content: "ok",
          reasoning: "",
          toolCalls: [],
          finishReason: "stop",
          usage: null,
          raw: null,
        } as StreamResult;
      },
      classifier,
    });

    const stats = await agent.send("请深入分析这段架构");
    expect(stats.hadError).toBe(false);
    expect(stats.tierSwitch?.from).toBe("balanced");
    expect(stats.tierSwitch?.to).toBe("deep_reasoning");
    expect(seen).toEqual([{ provider: "unsloth-local", model: "gemma-deep" }]);
    expect(cfg.providerName).toBe("unsloth-local");
    expect(cfg.model).toBe("gemma-deep");
    expect(cfg.providerName).toBe("unsloth-local");
    expect(cfg.model).toBe("gemma-deep");
  });

  test("#153 没有手动指定时，自动分类升档仍按路由表换供应商", async () => {
    const cfg = twoProviders();
    switchProvider(cfg, "unsloth-local");
    const seen: string[] = [];
    const classifier = {
      classify: async () => ({ tier: "deep_reasoning" as const, reason: "需要更深推理", source: "rule" }),
    } as unknown as Classifier;
    const agent = new Agent({
      cfg,
      console: captureConsole().ui,
      mode: "auto-all",
      systemPrompt: "sys",
      chatStream: async (requestCfg: Config): Promise<StreamResult> => {
        seen.push(`${requestCfg.providerName}/${requestCfg.model}`);
        return {
          content: "ok",
          reasoning: "",
          toolCalls: [],
          finishReason: "stop",
          usage: null,
          raw: null,
        } as StreamResult;
      },
      classifier,
    });

    await agent.send("请深入分析这段架构");
    expect(seen[0]).toBe("minimax/MiniMax-M4");
    expect(cfg.providerName).toBe("minimax");
  });
});

function makeProject(): string {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "neo-153-cmd-")));
  mkdirSync(join(cwd, "fakehome"), { recursive: true });
  writeFileSync(
    join(cwd, "settings.json"),
    JSON.stringify({
      default_provider: "minimax",
      default_model_tier: "balanced",
      providers: [
        {
          provider_name: "minimax",
          provider_type: "anthropic",
          base_url: "http://127.0.0.1:9/anthropic",
          api_key: "sk-minimax",
          default_model_name: "MiniMax-default",
          deep_reasoning_model_name: "MiniMax-M4",
          balanced_model_name: "MiniMax-balanced",
          fast_model_name: "MiniMax-fast",
        },
        {
          provider_name: "unsloth-local",
          provider_type: "openai",
          base_url: "http://127.0.0.1:9/v1",
          api_key: "sk-local",
          default_model_name: "gemma-default",
          deep_reasoning_model_name: "gemma-deep",
          balanced_model_name: "gemma-balanced",
          fast_model_name: "gemma-fast",
        },
      ],
      model_routes: {
        default: { provider: "minimax" },
        deep_reasoning: { provider: "minimax", model: "MiniMax-M4" },
        balanced: { provider: "minimax", model: "MiniMax-balanced" },
        fast: { provider: "minimax" },
      },
    }),
    "utf8",
  );
  made.push(cwd);
  return cwd;
}

function runNeo(cwd: string, cmds: string[], args: string[] = []): string {
  const env = { ...process.env };
  for (const key of [
    "NEO_PROVIDER",
    "NEO_MODEL",
    "NEO_TIER",
    "NEO_BASE_URL",
    "NEO_API_KEY",
    "NEO_CLASSIFIER_PROVIDER",
    "NEO_CLASSIFIER_MODEL",
  ]) {
    delete env[key];
  }
  return execFileSync(process.execPath, [ENTRY, ...args], {
    cwd,
    input: `${cmds.join("\n")}\n/exit\n`,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      ...env,
      NO_COLOR: "1",
      HOME: join(cwd, "fakehome"),
      USERPROFILE: join(cwd, "fakehome"),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
}

afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

describe("#153 /tier 与 /provider 命令", () => {
  test("#153 没有手动指定供应商时，/tier 仍按路由表切到 minimax，查询仍写生效路由", () => {
    const cwd = makeProject();
    const out = runNeo(cwd, ["/tier deep", "/tier"]);
    expect(out).toContain("档位 → deep (deep_reasoning)（minimax / MiniMax-M4）");
    expect(out).toContain("生效路由");
    expect(out).toContain("minimax / MiniMax-M4");
  });

  test("#153 手动 /provider 之后，/tier 选档位不换供应商", () => {
    const cwd = makeProject();
    const out = runNeo(cwd, ["/provider unsloth-local", "/tier deep", "/provider"]);
    expect(out).toContain("provider → unsloth-local");
    expect(out).toContain("档位 → deep (deep_reasoning)（unsloth-local / gemma-deep）");
    expect(out).not.toContain("档位 → deep (deep_reasoning)（minimax");
    expect(out).toContain("● unsloth-local");
    expect(out).not.toContain("● minimax");
  });

  test("#153 手动 /provider 之后，/tier 查询不再把路由表标成生效路由", () => {
    const cwd = makeProject();
    const out = runNeo(cwd, ["/provider unsloth-local", "/tier"]);
    expect(out).toContain("当前模型");
    expect(out).toContain("unsloth-local / gemma-balanced");
    expect(out).toContain("路由表");
    expect(out).toContain("minimax / MiniMax-balanced");
    expect(out).not.toContain("生效路由");
    expect(out).toContain("已手动指定供应商");
  });

  test("#153 CLI --provider 之后，/tier 不换供应商", () => {
    const cwd = makeProject();
    const out = runNeo(cwd, ["/tier deep", "/provider"], ["-P", "unsloth-local"]);
    expect(out).toContain("档位 → deep (deep_reasoning)（unsloth-local / gemma-deep）");
    expect(out).not.toContain("档位 → deep (deep_reasoning)（minimax");
    expect(out).toContain("● unsloth-local");
    expect(out).not.toContain("● minimax");
  });
});
