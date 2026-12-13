/**
 * issue #162：/tools 与启动 banner 的 advisor 可见性 —— 与模型 toolSpecsFor 同口径。
 * 运行时顾问状态（agent.advisorState）开启且非子代理才列出；规划态同样按此判断。
 * 全部用临时 HOME。
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Agent } from "../src/agent.ts";
import type { AgentIO } from "../src/agent/types.ts";
import type { Config } from "../src/config.ts";
import { dispatchCommand } from "../src/cli/commands.ts";
import type { CommandContext } from "../src/cli/commandContext.ts";
import { wireCommands } from "../src/cli/commands.ts";
import { visibleToolNamesForSession } from "../src/cli/visibleTools.ts";
import type { StreamResult } from "../src/llm.ts";

const SANDBOX = mkdtempSync(join(tmpdir(), "neo-advisor-vis-"));
mkdirSync(join(SANDBOX, ".neo"), { recursive: true });
const SETTINGS = join(SANDBOX, ".neo", "settings.json");
writeFileSync(SETTINGS, JSON.stringify({ default_provider: "p1", providers: [] }, null, 2) + "\n");
const OLD_HOME = process.env["HOME"];
process.env["HOME"] = SANDBOX;
afterAll(() => {
  if (OLD_HOME === undefined) delete process.env["HOME"];
  else process.env["HOME"] = OLD_HOME;
  rmSync(SANDBOX, { recursive: true, force: true });
});
wireCommands();

function makeCfg(): Config {
  const provider = {
    name: "p1", type: "openai" as const, baseUrl: "http://localhost:0", apiKey: "k",
    models: { default: "m-default", deep_reasoning: "m-deep", balanced: "m-bal", fast: "m-fast" },
    maxTokens: 100, temperature: 0.3, contextWindow: 100_000,
  };
  return {
    providerName: "p1", providerType: "openai", apiKey: "k", baseUrl: "http://localhost:0",
    modelTier: "default", model: "m-default", providers: [provider],
    routes: {
      default: { provider: "p1", model: null, fallbackAllowed: true },
      deep_reasoning: { provider: "p1", model: null, fallbackAllowed: true },
      balanced: { provider: "p1", model: null, fallbackAllowed: true },
      fast: { provider: "p1", model: null, fallbackAllowed: true },
    },
    classifierModel: "x", classifierProvider: "p1", legacyFormat: false,
    maxTokens: 100, temperature: 0.3, contextWindow: 100_000,
    globalDefaults: { maxTokens: 100, temperature: 0.3, contextWindow: 100_000 },
    compactThreshold: 0.8, maxToolIterations: 80, toolOutputLimit: 30_000,
    theme: "matrix", showReasoning: false, cwd: SANDBOX, settingsPath: SETTINGS,
    skillsStore: join(SANDBOX, "skills"),
    advisor: { enabled: false },
    memory: {
      enabled: false, userLevelDir: join(SANDBOX, "mem"), userWikiDir: join(SANDBOX, "wiki"),
      journalDir: join(SANDBOX, "journal"),
      autoRecall: { enabled: false, maxTokens: 900, projectPages: 2, userPages: 1 },
      autoCapture: {
        enabled: false, mode: "off" as const, modelTier: "fast", maxOpsPerTurn: 2,
        maxPagesPerSession: 8, minConfidence: 0.65, minInferredConfidence: 0.75,
        journalRetentionDays: 7, flushTimeoutMs: 3000,
      },
      quiet: true,
    },
  } as Config;
}

function spyIO(): { lines: string[]; io: AgentIO } {
  const lines: string[] = [];
  const io = new Proxy({}, {
    get(_t, prop) {
      if (typeof prop !== "string") return undefined;
      return (...args: unknown[]) => {
        lines.push(args.filter((a) => typeof a === "string").join(" "));
      };
    },
  }) as unknown as AgentIO;
  return { lines, io };
}

function makeAgent(opts: { subagent?: boolean } = {}): Agent {
  return new Agent({
    cfg: makeCfg(), console: spyIO().io, mode: "auto-all", systemPrompt: "sys",
    ...(opts.subagent ? { isSubagent: true } : {}),
    chatStream: async () => ({ content: "", reasoning: "", toolCalls: [], finishReason: "stop", usage: null, raw: null }) as StreamResult,
  });
}

function ctxOf(agent: Agent, ui: AgentIO, cfg: Config): CommandContext {
  return {
    agent, ui: ui as unknown as CommandContext["ui"], cfg,
    memory: {} as CommandContext["memory"],
    classifier: {} as CommandContext["classifier"],
    meta: { id: "adv-vis", model: "m-default", cwd: SANDBOX },
    shutdown: () => {},
    selectDeps: {} as CommandContext["selectDeps"],
    mailbox: null, checkpoints: null,
  } as unknown as CommandContext;
}

/** /tools 输出里是否有单独一行 "advisor"。 */
async function toolsListsAdvisor(agent: Agent, cfg: Config = agent.opt.cfg): Promise<boolean> {
  const spy = spyIO();
  await dispatchCommand("/tools", ctxOf(agent, spy.io, cfg));
  return spy.lines.some((l) => l.trim().endsWith(" advisor") || l.trim() === "advisor");
}

function modelHasAdvisor(agent: Agent): boolean {
  return agent.toolSpecsFor().some((s) => s.function.name === "advisor");
}

/** banner 计数用的同一名单（MCP 未装入部分在此场景为空）。 */
function bannerCount(agent: Agent): number {
  return visibleToolNamesForSession(agent, agent.opt.cfg).length;
}

describe("#162 /tools 与 banner 的 advisor 可见性", () => {
  test("非规划：顾问开启时 /tools 列出 advisor，计数 +1；模型清单也有", async () => {
    const agent = makeAgent();
    const before = bannerCount(agent);
    expect(await toolsListsAdvisor(agent)).toBe(false);
    agent.setAdvisorState({ enabled: true, tier: "deep_reasoning" });
    expect(await toolsListsAdvisor(agent)).toBe(true);
    expect(bannerCount(agent)).toBe(before + 1);
    expect(visibleToolNamesForSession(agent, agent.opt.cfg)).toContain("advisor");
    expect(modelHasAdvisor(agent)).toBe(true);
  });

  test("非规划：顾问关闭时 /tools 与名单都不出现 advisor", async () => {
    const agent = makeAgent();
    agent.setAdvisorState({ enabled: true, tier: "deep_reasoning" });
    agent.setAdvisorState({ enabled: false });
    expect(await toolsListsAdvisor(agent)).toBe(false);
    expect(visibleToolNamesForSession(agent, agent.opt.cfg)).not.toContain("advisor");
    expect(modelHasAdvisor(agent)).toBe(false);
  });

  test("规划态：顾问关闭时不因 toolNames 列出 advisor", async () => {
    const agent = makeAgent();
    agent.enterPlan();
    expect(agent.planning).toBe(true);
    expect(await toolsListsAdvisor(agent)).toBe(false);
    expect(visibleToolNamesForSession(agent, agent.opt.cfg)).not.toContain("advisor");
    expect(modelHasAdvisor(agent)).toBe(false);
  });

  test("规划态：顾问开启时 /tools 列出 advisor，计数 +1", async () => {
    const off = makeAgent();
    off.enterPlan();
    const before = bannerCount(off);
    const agent = makeAgent();
    agent.enterPlan();
    agent.setAdvisorState({ enabled: true, tier: "deep_reasoning" });
    expect(agent.planning).toBe(true);
    expect(await toolsListsAdvisor(agent)).toBe(true);
    expect(bannerCount(agent)).toBe(before + 1);
    expect(modelHasAdvisor(agent)).toBe(true);
  });

  test("以运行时 agent.advisorState 为准，不看可能过期的 cfg.advisor", async () => {
    const agent = makeAgent();
    agent.setAdvisorState({ enabled: true, tier: "deep_reasoning" });
    const staleCfg = { ...agent.opt.cfg, advisor: { enabled: false } } as Config;
    expect(await toolsListsAdvisor(agent, staleCfg)).toBe(true);
    agent.setAdvisorState({ enabled: false });
    const staleOn = { ...agent.opt.cfg, advisor: { enabled: true } } as Config;
    expect(await toolsListsAdvisor(agent, staleOn)).toBe(false);
  });

  test("子代理不列出 advisor", () => {
    const sub = makeAgent({ subagent: true });
    sub.setAdvisorState({ enabled: true, tier: "deep_reasoning" });
    expect(visibleToolNamesForSession(sub, sub.opt.cfg)).not.toContain("advisor");
    expect(modelHasAdvisor(sub)).toBe(false);
  });
});
