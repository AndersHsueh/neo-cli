/**
 * issue #162 /advisor（顾问）—— A1–A9 / A11 单测。
 * 全部用临时 HOME / 临时 settings，不碰真实 ~/.neo/settings.json。
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Agent } from "../src/agent.ts";
import type { AgentIO } from "../src/agent/types.ts";
import {
  advisorWeakWarning,
  describeAdvisorBinding,
  ensureAdvisorBinding,
  parseAdvisorToken,
  persistAdvisorSettings,
  resolveAdvisor,
  resolveAdvisorRuntimeSeed,
  ADVISOR_DISABLED,
  ADVISOR_EMPTY,
  ADVISOR_TIMEOUT,
  ADVISOR_UNAVAILABLE,
  DEFAULT_ADVISOR_TIER,
} from "../src/config/advisor.ts";
import type { Config } from "../src/config.ts";
import { handleAdvisorCommand } from "../src/cli/commandAdvisor.ts";
import type { CommandContext } from "../src/cli/commandContext.ts";
import { wireCommands } from "../src/cli/commands.ts";
import { parseArgs } from "../src/cli/args.ts";
import { COMMANDS } from "../src/input/commands.ts";
import { knownSlashCommand } from "../src/input/commands.ts";
import { saveSession } from "../src/session.ts";
import { TOOL_NAMES_EXCLUDED_FOR_SUBAGENT, CONDITIONAL_TOOL_NAMES } from "../src/tools/index.ts";
import { ADVISOR_TOOL_NAME } from "../src/tools/advisor.ts";
import { PLAN_READONLY_TOOLS } from "../src/agent/plan-mode.ts";
import type { Message, StreamResult } from "../src/llm.ts";
import { advisorConsult, trimAdvisorTranscript } from "../src/agent/advisorConsult.ts";

const SANDBOX = mkdtempSync(join(tmpdir(), "neo-advisor-"));
const SESSIONS = join(SANDBOX, "sessions");
mkdirSync(SESSIONS, { recursive: true });
const SETTINGS = join(SANDBOX, ".neo", "settings.json");
mkdirSync(join(SANDBOX, ".neo"), { recursive: true });
writeFileSync(SETTINGS, JSON.stringify({ default_provider: "p1", providers: [] }, null, 2) + "\n");

const OLD_HOME = process.env["HOME"];
const OLD_SESSIONS = process.env["NEO_SESSIONS_DIR"];
process.env["HOME"] = SANDBOX;
process.env["NEO_SESSIONS_DIR"] = SESSIONS;

afterAll(() => {
  if (OLD_HOME === undefined) delete process.env["HOME"];
  else process.env["HOME"] = OLD_HOME;
  if (OLD_SESSIONS === undefined) delete process.env["NEO_SESSIONS_DIR"];
  else process.env["NEO_SESSIONS_DIR"] = OLD_SESSIONS;
  rmSync(SANDBOX, { recursive: true, force: true });
});

wireCommands();

function result(part: Partial<StreamResult>): StreamResult {
  return { content: "", reasoning: "", toolCalls: [], finishReason: "stop", usage: null, raw: null, ...part };
}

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

function spyIO(): { calls: Record<string, string[]>; io: AgentIO } {
  const calls: Record<string, string[]> = {};
  const io = new Proxy({}, {
    get(_t, prop) {
      if (typeof prop !== "string") return undefined;
      const bucket = (calls[prop] ??= []);
      return (...args: unknown[]) => {
        bucket.push(args.filter((a) => typeof a === "string").join(" "));
      };
    },
  }) as unknown as AgentIO;
  return { calls, io };
}

function textOf(m: Message): string {
  return typeof m.content === "string" ? m.content : JSON.stringify(m.content);
}

function commandCtx(agent: Agent, ui: AgentIO, cfg?: Config): CommandContext {
  const c = cfg ?? makeCfg();
  return {
    agent,
    ui: ui as unknown as CommandContext["ui"],
    cfg: c,
    memory: {} as CommandContext["memory"],
    classifier: {} as CommandContext["classifier"],
    meta: { id: "adv-test", path: join(SESSIONS, "adv-test.json"), createdAt: "t", updatedAt: "t", model: "m-default", cwd: SANDBOX, turns: 0 },
    shutdown: () => {},
    selectDeps: {} as CommandContext["selectDeps"],
    mailbox: null,
    checkpoints: null,
  } as unknown as CommandContext;
}

describe("#162 /advisor", () => {
  test("A1 COMMANDS 登记 advisor；knownSlashCommand 识别", () => {
    expect(COMMANDS.some((c) => c.name === "advisor")).toBe(true);
    expect(knownSlashCommand("/advisor")).toBe("advisor");
    expect(knownSlashCommand("/advisor on")).toBe("advisor");
  });

  test("A2 /advisor on|off|tier|provider/model|status；非法参数不崩", async () => {
    const { calls, io } = spyIO();
    const agent = new Agent({ cfg: makeCfg(), console: io, mode: "auto-all", systemPrompt: "sys", chatStream: async () => result({ content: "x" }) });
    const ctx = commandCtx(agent, io);
    await handleAdvisorCommand("bogus-xyz", ctx);
    expect((calls["warn"] ?? []).some((w) => w.includes("未知参数"))).toBe(true);

    await handleAdvisorCommand("on", ctx);
    expect(agent.advisorState.enabled).toBe(true);
    expect(agent.advisorState.tier).toBe(DEFAULT_ADVISOR_TIER);

    await handleAdvisorCommand("fast", ctx);
    expect(agent.advisorState.tier).toBe("fast");
    expect(agent.advisorState.enabled).toBe(true);

    await handleAdvisorCommand("p1/m-custom", ctx);
    expect(agent.advisorState.provider).toBe("p1");
    expect(agent.advisorState.model).toBe("m-custom");

    await handleAdvisorCommand("off", ctx);
    expect(agent.advisorState.enabled).toBe(false);
    expect(agent.advisorState.provider).toBe("p1"); // 绑定保留

    await handleAdvisorCommand("status", ctx);
    expect((calls["kv"] ?? []).length + (calls["line"] ?? []).length).toBeGreaterThan(0);
  });

  test("A3 开启后 toolSpecs 含 advisor；关闭后不含", () => {
    const agent = new Agent({ cfg: makeCfg(), console: spyIO().io, mode: "auto-all", systemPrompt: "sys", chatStream: async () => result({}) });
    expect(agent.toolSpecsFor().some((s) => s.function.name === ADVISOR_TOOL_NAME)).toBe(false);
    agent.setAdvisorState({ enabled: true, tier: "deep_reasoning" });
    expect(agent.toolSpecsFor().some((s) => s.function.name === ADVISOR_TOOL_NAME)).toBe(true);
    agent.setAdvisorState({ enabled: false, tier: "deep_reasoning" });
    expect(agent.toolSpecsFor().some((s) => s.function.name === ADVISOR_TOOL_NAME)).toBe(false);
  });

  test("A4 advisor 请求 tools 为空；不执行其它 ToolImpl", async () => {
    let seenTools: unknown = null;
    const agent = new Agent({
      cfg: makeCfg(), console: spyIO().io, mode: "auto-all", systemPrompt: "sys",
      chatStream: async (_c, _m, tools) => {
        seenTools = tools;
        return result({ content: "建议：先跑测试。" });
      },
    });
    agent.setAdvisorState({ enabled: true, tier: "deep_reasoning" });
    agent.messages.push({ role: "user", content: "请改登录页" });
    const text = await agent.consultAdvisor();
    expect(text).toContain("建议");
    expect(Array.isArray(seenTools)).toBe(true);
    expect((seenTools as unknown[]).length).toBe(0);
  });

  test("A5 咨询成功 → messages 中存在 tool result（经主循环 dispatch 路径）", async () => {
    let turn = 0;
    const agent = new Agent({
      cfg: makeCfg(), console: spyIO().io, mode: "auto-all", systemPrompt: "sys",
      chatStream: async (_c, _m, tools) => {
        turn += 1;
        if (turn === 1) {
          return result({
            content: "",
            toolCalls: [{ id: "c1", type: "function", function: { name: "advisor", arguments: "{}" } }],
            finishReason: "tool_calls",
          });
        }
        // 顾问请求：tools 空
        if ((tools as unknown[]).length === 0) {
          return result({ content: "顾问意见：先写失败测试。" });
        }
        return result({ content: "已按建议继续。" });
      },
    });
    agent.setAdvisorState({ enabled: true, tier: "deep_reasoning" });
    await agent.send("实现登录");
    const all = agent.messages.map(textOf).join("\n");
    expect(all).toContain("顾问意见");
    // session 落盘可见
    const meta = { id: "a5", path: join(SESSIONS, "a5.json"), createdAt: "t", updatedAt: "t", model: "m", cwd: SANDBOX, turns: 1 };
    saveSession(agent.messages, meta);
    const raw = readFileSync(meta.path, "utf8");
    expect(raw).toContain("顾问意见");
  });

  test("A6 失败/超时 → 固定文案，主循环可继续", async () => {
    const agentFail = new Agent({
      cfg: makeCfg(), console: spyIO().io, mode: "auto-all", systemPrompt: "sys",
      chatStream: async () => { throw new Error("connection reset"); },
    });
    agentFail.setAdvisorState({ enabled: true, tier: "deep_reasoning" });
    const t1 = await agentFail.consultAdvisor();
    expect(t1).toBe(ADVISOR_UNAVAILABLE);

    const agentEmpty = new Agent({
      cfg: makeCfg(), console: spyIO().io, mode: "auto-all", systemPrompt: "sys",
      chatStream: async () => result({ content: "   " }),
    });
    agentEmpty.setAdvisorState({ enabled: true, tier: "deep_reasoning" });
    const t2 = await agentEmpty.consultAdvisor();
    expect(t2).toBe(ADVISOR_EMPTY);

    // 超时：极短 timeout
    const r = await advisorConsult({
      messages: [{ role: "user", content: "hi" }],
      mainCfg: makeCfg(),
      advisor: { enabled: true, tier: "deep_reasoning", timeoutMs: 20 },
      timeoutMs: 20,
      streamFn: async () => {
        await new Promise((res) => setTimeout(res, 500));
        return result({ content: "late" });
      },
    });
    expect(r.text).toBe(ADVISOR_TIMEOUT);
    expect(r.ok).toBe(false);
  });

  test("A7 默认 deep_reasoning；弱档软警告", () => {
    expect(ensureAdvisorBinding({ enabled: true }).tier).toBe("deep_reasoning");
    expect(advisorWeakWarning("deep_reasoning", { enabled: true, tier: "fast" })).toContain("弱于主档");
    expect(advisorWeakWarning("fast", { enabled: true, tier: "deep_reasoning" })).toBeNull();
    expect(advisorWeakWarning("default", { enabled: true, provider: "p1", model: "x" })).toBeNull();
  });

  test("A8 --advisor 解析与优先级字段", () => {
    const a1 = parseArgs(["--advisor", "deep"]);
    expect(a1.advisor).toBe("deep");
    const a2 = parseArgs(["--advisor=off"]);
    expect(a2.advisor).toBe("off");
    const a3 = parseArgs(["--advisor=p1/m-x"]);
    expect(a3.advisor).toBe("p1/m-x");
    expect(parseAdvisorToken("deep").kind).toBe("tier");
    expect(parseAdvisorToken("off").kind).toBe("off");
    expect(parseAdvisorToken("p1/m").kind).toBe("explicit");
    // resolveAdvisor from settings
    const cfg = resolveAdvisor({ enabled: true, tier: "balanced" }).config;
    expect(cfg.enabled).toBe(true);
    expect(cfg.tier).toBe("balanced");
  });

  test("§3.5 resume：--advisor 高于 SessionMeta", () => {
    const metaOn = { enabled: true, tier: "deep_reasoning" as const };
    // resume 已有顾问开，本进程 --advisor off → 关
    const off = resolveAdvisorRuntimeSeed({
      cliOverride: true,
      cfgAdvisor: { enabled: false, tier: "deep_reasoning" },
      sessionMeta: metaOn,
    });
    expect(off.enabled).toBe(false);
    // resume 已有 deep，本进程 --advisor fast → 跟 CLI
    const fast = resolveAdvisorRuntimeSeed({
      cliOverride: true,
      cfgAdvisor: { enabled: true, tier: "fast" },
      sessionMeta: metaOn,
    });
    expect(fast.enabled).toBe(true);
    expect(fast.tier).toBe("fast");
    // 无 CLI 覆盖：跟 SessionMeta
    const fromMeta = resolveAdvisorRuntimeSeed({
      cliOverride: false,
      cfgAdvisor: { enabled: false },
      sessionMeta: metaOn,
    });
    expect(fromMeta.enabled).toBe(true);
    expect(fromMeta.tier).toBe("deep_reasoning");
    // 无 CLI、无 meta：跟 settings
    const fromSettings = resolveAdvisorRuntimeSeed({
      cliOverride: false,
      cfgAdvisor: { enabled: true, tier: "balanced" },
      sessionMeta: null,
    });
    expect(fromSettings.tier).toBe("balanced");
  });

  test("§4.3 非法 settings.advisor → 忽略并告警", () => {
    const badObj = resolveAdvisor("not-an-object");
    expect(badObj.config.enabled).toBe(false);
    expect(badObj.warnings.some((w) => w.includes("必须是对象"))).toBe(true);
    const badTier = resolveAdvisor({ enabled: true, tier: "nope" });
    expect(badTier.config.enabled).toBe(true);
    expect(badTier.config.tier).toBeUndefined();
    expect(badTier.warnings.some((w) => w.includes("tier"))).toBe(true);
    const missing = resolveAdvisor(undefined);
    expect(missing.config.enabled).toBe(false);
    expect(missing.warnings).toEqual([]);
    const half = resolveAdvisor({ enabled: true, provider: "p1" });
    expect(half.config.provider).toBeUndefined();
    expect(half.warnings.some((w) => w.includes("成对"))).toBe(true);
  });

  test("A9 子代理工具清单无 advisor", () => {
    expect(TOOL_NAMES_EXCLUDED_FOR_SUBAGENT).toContain("advisor");
    expect(CONDITIONAL_TOOL_NAMES).toContain("advisor");
    expect(PLAN_READONLY_TOOLS).toContain("advisor");
    const sub = new Agent({
      cfg: makeCfg(), console: spyIO().io, mode: "auto-all", systemPrompt: "sys",
      isSubagent: true,
      chatStream: async () => result({}),
    });
    sub.setAdvisorState({ enabled: true, tier: "deep_reasoning" });
    expect(sub.toolSpecsFor().some((s) => s.function.name === ADVISOR_TOOL_NAME)).toBe(false);
  });

  test("未开启时 consultAdvisor 返回固定文案", async () => {
    const agent = new Agent({ cfg: makeCfg(), console: spyIO().io, mode: "auto-all", systemPrompt: "sys", chatStream: async () => result({ content: "x" }) });
    expect(await agent.consultAdvisor()).toBe(ADVISOR_DISABLED);
  });

  test("trimAdvisorTranscript 头尾裁剪", () => {
    const msgs: Message[] = Array.from({ length: 100 }, (_, i) => ({ role: "user", content: "m" + i }));
    const t = trimAdvisorTranscript(msgs, 10);
    expect(t.length).toBeLessThanOrEqual(10);
    expect(textOf(t[0]!)).toContain("m0");
  });

  test("persistAdvisorSettings 只改 advisor 键（临时 HOME）", () => {
    persistAdvisorSettings({ enabled: true, tier: "deep_reasoning" }, SETTINGS);
    const raw = JSON.parse(readFileSync(SETTINGS, "utf8")) as Record<string, unknown>;
    expect(raw["default_provider"]).toBe("p1");
    expect((raw["advisor"] as { enabled: boolean }).enabled).toBe(true);
    expect(describeAdvisorBinding({ enabled: true, tier: "deep_reasoning" })).toBe("deep");
  });
});
