/**
 * issue #156：/clear（agent.reset()）回到普通会话。
 *
 * 契约（Leo 定）：/clear 后取消规划态、结束 Debug（debugSession / debugEntryMsg 置空）、
 * 清掉 touchedPaths / loadedRules / loadedNestedAgents 与 capabilityStreak / consecutiveFailures，
 * 保留 usage 累计（/cost 需要）。
 *
 * 运行：bun test tests/clear-reset-156.test.ts
 */
import { describe, expect, test, afterAll } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { Agent } from "../src/agent.ts";
import { dispatchCommand, wireCommands } from "../src/cli/commands.ts";
import type { CommandContext } from "../src/cli/commands.ts";
import type { Config } from "../src/config.ts";
import type { AgentIO } from "../src/agent.ts";
import { captureConsole } from "./helpers.ts";

const SANDBOX = join(tmpdir(), `neo-clear156-test-${Date.now()}`);
mkdirSync(SANDBOX, { recursive: true });
afterAll(() => rmSync(SANDBOX, { recursive: true, force: true }));

function makeCfg(): Config {
  return {
    providerName: "p1",
    providerType: "openai",
    apiKey: "k",
    baseUrl: "http://localhost:0",
    modelTier: "default",
    model: "m-default",
    providers: [],
    routes: {},
    classifierModel: "x",
    classifierProvider: "p1",
    legacyFormat: false,
    maxTokens: 100,
    temperature: 0.3,
    contextWindow: 100_000,
    globalDefaults: { maxTokens: 100, temperature: 0.3, contextWindow: 100_000 },
    compactThreshold: 0.8,
    maxToolIterations: 80,
    toolOutputLimit: 30_000,
    theme: "matrix",
    showReasoning: false,
    cwd: SANDBOX,
    settingsPath: null,
    skillsStore: join(SANDBOX, "skills"),
    memory: {
      enabled: false,
      userLevelDir: join(SANDBOX, "mem"),
      userWikiDir: join(SANDBOX, "wiki"),
      journalDir: join(SANDBOX, "journal"),
      autoRecall: { enabled: false, maxTokens: 900, projectPages: 2, userPages: 1 },
      autoCapture: {
        enabled: false,
        mode: "off" as const,
        modelTier: "fast",
        maxOpsPerTurn: 2,
        maxPagesPerSession: 8,
        minConfidence: 0.65,
        minInferredConfidence: 0.75,
        journalRetentionDays: 7,
        flushTimeoutMs: 3000,
      },
      quiet: true,
    },
  } as unknown as Config;
}

function silentIO(): AgentIO {
  return {
    line(): void {},
    blank(): void {},
    info(): void {},
    warn(): void {},
    error(): void {},
    toolHeader(): void {},
    toolResult(): void {},
    indent(body: string, prefix = "│ "): string {
      return body
        .split("\n")
        .map((l) => prefix + l)
        .join("\n");
    },
    startSpinner(): void {},
    updateSpinner(): void {},
    stopSpinner(): void {},
    beginStream(): void {},
    writeStream(): void {},
    endStream(): void {},
    ensureStreamClosed(): void {},
    async confirm(): Promise<boolean> {
      return true;
    },
    width: 100,
  };
}

function makeCmdCtx(agent: Agent, ui: ReturnType<typeof captureConsole>["ui"]): CommandContext {
  return {
    agent,
    ui,
    cfg: makeCfg(),
    memory: {} as CommandContext["memory"],
    classifier: {} as CommandContext["classifier"],
    meta: { id: "s1", model: "m-default", cwd: SANDBOX } as CommandContext["meta"],
    shutdown: () => {},
    selectDeps: {} as CommandContext["selectDeps"],
    mailbox: null,
    checkpoints: null,
  };
}

function makeAgent(mode: "ask" | "auto-edit" | "auto-all" | "plan" = "auto-edit"): Agent {
  return new Agent({
    cfg: makeCfg(),
    console: silentIO(),
    mode,
    systemPrompt: "sys",
    toolPathsOf: (_name, args) => {
      const p = (JSON.parse(args) as { path?: string }).path;
      return p ? [p] : [];
    },
  });
}

function textOf(m: { content: unknown }): string {
  return typeof m.content === "string" ? m.content : JSON.stringify(m.content);
}

describe("#156 agent.reset() 回到普通会话", () => {
  test("#156 C1 enterDebug → reset：debugging=false，debugSession/debugEntryMsg 置空，入口消息不残留", () => {
    const agent = makeAgent();
    agent.enterDebug("x");
    expect(agent.debugging).toBe(true);
    agent.reset();
    expect(agent.debugging).toBe(false);
    expect(agent.debugSession).toBeNull();
    expect(agent.debugEntryMsg).toBeNull();
    expect(agent.messages.length).toBe(1);
    expect(agent.messages[0]?.role).toBe("system");
    expect(textOf(agent.messages[0]!)).toBe("sys");
  });

  test("#156 C2 enterPlan → reset：planning=false，权限模式回到进入前，effectiveMode 不再是 plan", () => {
    const agent = makeAgent("auto-edit");
    agent.enterPlan();
    expect(agent.planning).toBe(true);
    expect(agent.effectiveMode).toBe("plan");
    agent.reset();
    expect(agent.planning).toBe(false);
    expect(agent.planSession).toBeNull();
    expect(agent.mode).toBe("auto-edit");
    expect(agent.effectiveMode).toBe("auto-edit");
  });

  test("#156 C3 noteToolPaths → reset：touchedPaths 为空", () => {
    const agent = makeAgent();
    agent.noteToolPaths("read_file", '{"path":"src/x.ts"}');
    expect(agent.touchedPaths.size).toBe(1);
    agent.reset();
    expect(agent.touchedPaths.size).toBe(0);
  });

  test("#156 C4 reset 清 loadedRules / loadedNestedAgents / capabilityStreak / consecutiveFailures，保留 usage 累计", () => {
    const agent = makeAgent();
    agent.loadedRules = [{} as (typeof agent.loadedRules)[number]];
    agent.loadedNestedAgents = [{ path: "sub/AGENTS.md", text: "嵌套指令" }];
    agent.capabilityStreak = 5;
    agent.consecutiveFailures = 3;
    agent.recordUsage({ prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } as Parameters<Agent["recordUsage"]>[0]);
    const before = {
      prompt: agent.totalPrompt,
      completion: agent.totalCompletion,
      buckets: agent.usageByModel(),
    };
    expect(before.prompt).toBe(100);
    agent.reset();
    expect(agent.loadedRules).toEqual([]);
    expect(agent.loadedNestedAgents).toEqual([]);
    expect(agent.capabilityStreak).toBe(0);
    expect(agent.consecutiveFailures).toBe(0);
    expect(agent.totalPrompt).toBe(before.prompt);
    expect(agent.totalCompletion).toBe(before.completion);
    expect(agent.usageByModel()).toEqual(before.buckets);
  });

  test("#156 C5 未进入 Debug/规划态时 reset 不改显式权限模式（/mode plan 只读闸门不受影响）", () => {
    const agent = makeAgent("plan");
    agent.reset();
    expect(agent.mode).toBe("plan");
    expect(agent.planning).toBe(false);
    expect(agent.debugging).toBe(false);
  });
});

describe("#156 /clear 命令路径", () => {
  wireCommands();

  test("#156 C6 /plan → /clear：回到普通会话，下一轮不再被只读闸门收窄", async () => {
    const agent = makeAgent("auto-edit");
    const cap = captureConsole();
    await dispatchCommand("/plan", makeCmdCtx(agent, cap.ui));
    expect(agent.effectiveMode).toBe("plan");
    await dispatchCommand("/clear", makeCmdCtx(agent, cap.ui));
    expect(agent.planning).toBe(false);
    expect(agent.effectiveMode).toBe("auto-edit");
    expect(cap.out()).toContain("上下文已清空");
  });

  test("#156 C7 /debug → /clear：debugging=false，历史只剩 system", async () => {
    const agent = makeAgent("auto-edit");
    const cap = captureConsole();
    await dispatchCommand("/debug 登录偶发 500", makeCmdCtx(agent, cap.ui));
    expect(agent.debugging).toBe(true);
    await dispatchCommand("/clear", makeCmdCtx(agent, cap.ui));
    expect(agent.debugging).toBe(false);
    expect(agent.debugEntryMsg).toBeNull();
    expect(agent.messages.map((m) => m.role)).toEqual(["system"]);
  });
});
