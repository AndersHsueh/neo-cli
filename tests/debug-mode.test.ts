/**
 * debug-mode.test.ts — 交互式 Debug 模式（issue #99）。
 *
 * 覆盖：
 *  a. DebugSession 状态机：hypothesize → diagnose → cleanup → done；不借只读闸门。
 *  b. 阶段提示词：三个阶段的硬约束（先假设埋点、后定点修、再清理）都在。
 *  c. /debug 命令路径：进入 / reproduce / clean / done / cancel（走真实分发）。
 *  d. 每轮注入：debugModeMessage 进临时 system 消息，退出后消失。
 *  e. 状态行 debugging 段与命令表登记。
 *
 * 运行：bun test tests/debug-mode.test.ts
 */
import { describe, expect, test, afterAll } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  DebugSession,
  DEBUG_MARKER,
  debugModeMessage,
  debugCancelNotice,
  debugEntryMessage,
  renderDebug,
  type DebugSnapshot,
} from "../src/agent/debug-mode.ts";
import { Agent } from "../src/agent.ts";
import { budgetMessage } from "../src/agent/loopSupport.ts";
import { decidePermission } from "../src/agent/policy.ts";
import { COMMANDS } from "../src/input/commands.ts";
import { dispatchCommand, wireCommands } from "../src/cli/commands.ts";
import type { CommandContext } from "../src/cli/commands.ts";
import type { Config } from "../src/config.ts";
import type { AgentIO } from "../src/agent.ts";
import { statusSegments } from "../src/tui/status.ts";
import { captureConsole } from "./helpers.ts";

const SANDBOX = join(tmpdir(), `neo-debug-test-${Date.now()}`);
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
      return body.split("\n").map((l) => prefix + l).join("\n");
    },
    startSpinner(): void {},
    updateSpinner(): void {},
    stopSpinner(): void {},
    beginStream(): void {},
    writeStream(): void {},
    endStream(): void {},
    ensureStreamClosed(): void {},
    async confirm(): Promise<boolean> { return true; },
    width: 100,
  };
}

function makeAgent(mode: "ask" | "auto-edit" | "auto-all" | "plan" = "auto-edit"): Agent {
  return new Agent({ cfg: makeCfg(), console: silentIO(), mode, systemPrompt: "sys" });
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

/* ------------------------------------------------------------------ */
/* a. 状态机                                                            */
/* ------------------------------------------------------------------ */

describe("a. DebugSession 状态机", () => {
  test("进入：hypothesize、0 次复现、active", () => {
    const s = new DebugSession("竞态导致重复写入", "auto-edit");
    expect(s.active).toBe(true);
    expect(s.phase).toBe("hypothesize");
    expect(s.reproductions).toBe(0);
    expect(s.snapshot().problem).toBe("竞态导致重复写入");
  });

  test("reproduce → diagnose，计数 +1", () => {
    const s = new DebugSession("x", "ask");
    s.reproduce();
    expect(s.phase).toBe("diagnose");
    expect(s.reproductions).toBe(1);
    s.reproduce(); // diagnose 阶段再次复现只加计数，不改阶段
    expect(s.phase).toBe("diagnose");
    expect(s.reproductions).toBe(1);
  });

  test("cleanup 前必须先取证（hypothesize 不能跳到 cleanup）", () => {
    const s = new DebugSession("x", "ask");
    s.cleanup();
    expect(s.phase).toBe("hypothesize");
  });

  test("完整闭环：hypothesize → diagnose → cleanup → done", () => {
    const s = new DebugSession("x", "ask");
    s.reproduce();
    s.cleanup();
    expect(s.phase).toBe("cleanup");
    s.finish();
    expect(s.phase).toBe("done");
    expect(s.active).toBe(false);
    s.reproduce(); // 终态不可逆
    expect(s.phase).toBe("done");
  });

  test("snapshot 是快照，不随后续变更而变", () => {
    const s = new DebugSession("x", "ask");
    const snap = s.snapshot();
    s.reproduce();
    expect(snap.phase).toBe("hypothesize");
    expect(snap.reproductions).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* b. 阶段提示词                                                        */
/* ------------------------------------------------------------------ */

describe("b. 阶段提示词钉死流程顺序", () => {
  const snap = (phase: DebugSnapshot["phase"]): DebugSnapshot => ({
    phase, problem: "偶发超时", reproductions: phase === "hypothesize" ? 0 : 1, baseMode: "auto-edit",
  });

  test("阶段 1：明确要求多个假设 + 可逆埋点 + 复现步骤，且不许修", () => {
    const t = debugModeMessage(snap("hypothesize"));
    expect(t).toContain("假设与埋点");
    expect(t).toContain("至少 2 个");
    expect(t).toContain(DEBUG_MARKER);
    expect(t).toContain("不要修");
    expect(t).toContain("复现步骤");
  });

  test("阶段 2：用证据定位唯一根因、最小修复、先别清埋点", () => {
    const t = debugModeMessage(snap("diagnose"));
    expect(t).toContain("运行时证据");
    expect(t).toContain("最小范围");
    expect(t).toContain("暂不清理埋点");
    expect(t).toContain("/debug clean");
  });

  test("阶段 3：按标记清理、验证、留痕", () => {
    const t = debugModeMessage(snap("cleanup"));
    expect(t).toContain(DEBUG_MARKER);
    expect(t).toContain("保留正式修复");
    expect(t).toContain("/debug done");
  });

  test("取消提示明确说埋点没被自动删除，不能假装清干净", () => {
    const t = debugCancelNotice(snap("diagnose")).join("\n");
    expect(t).toContain(DEBUG_MARKER);
    expect(t).toContain("没有被自动删除");
    expect(t).toContain("是否删除由你决定");
  });

  test("进入提示与 renderDebug 都写清排查目标", () => {
    expect(debugEntryMessage(snap("hypothesize"))).toContain("偶发超时");
    expect(renderDebug(snap("hypothesize"))).toContain("复现完成后输入 /debug reproduce");
  });
});

/* ------------------------------------------------------------------ */
/* c. 命令路径                                                          */
/* ------------------------------------------------------------------ */

describe("c. /debug 命令路径", () => {
  wireCommands();

  test("/debug 已登记在命令表且带完整子命令说明", () => {
    const e = COMMANDS.find((c) => c.name === "debug");
    expect(e).toBeDefined();
    for (const word of ["假设", "埋点", "复现", "定点", "清理", "reproduce", "clean", "done", "cancel"]) {
      expect(e?.description).toContain(word);
    }
  });

  test("/debug 无参进入，权限模式不变（不借只读闸门）", async () => {
    const agent = makeAgent("auto-all");
    const cap = captureConsole();
    await dispatchCommand("/debug", makeCmdCtx(agent, cap.ui));
    expect(agent.debugging).toBe(true);
    expect(agent.debug?.phase).toBe("hypothesize");
    expect(agent.mode).toBe("auto-all");
    // 写盘与 shell 仍可用 —— 阶段 1 要写埋点、跑复现
    expect(decidePermission(agent.effectiveMode, "write_file")).toEqual({ allow: true });
    expect(cap.out()).toContain("已进入 Debug 模式");
  });

  test("/debug <目标> 进入并把目标写入快照", async () => {
    const agent = makeAgent("ask");
    const cap = captureConsole();
    await dispatchCommand("/debug 模态框偶发不关闭", makeCmdCtx(agent, cap.ui));
    expect(agent.debug?.problem).toBe("模态框偶发不关闭");
  });

  // review 项 2：start 是子命令，不能被当成目标字面量
  test("/debug start <目标>：start 是子命令，目标不含 start", async () => {
    const agent = makeAgent("ask");
    const cap = captureConsole();
    await dispatchCommand("/debug start 模态框偶发不关闭", makeCmdCtx(agent, cap.ui));
    expect(agent.debugging).toBe(true);
    expect(agent.debug?.problem).toBe("模态框偶发不关闭");
    expect(agent.debug?.problem).not.toContain("start");
    expect(cap.out()).not.toContain("排查目标：start");
  });

  test("/debug reproduce 进入取证阶段；/debug clean 进入清理阶段", async () => {
    const agent = makeAgent("ask");
    const cap = captureConsole();
    await dispatchCommand("/debug", makeCmdCtx(agent, cap.ui));
    await dispatchCommand("/debug reproduce", makeCmdCtx(agent, cap.ui));
    expect(agent.debug?.phase).toBe("diagnose");
    expect(agent.debug?.reproductions).toBe(1);
    await dispatchCommand("/debug clean", makeCmdCtx(agent, cap.ui));
    expect(agent.debug?.phase).toBe("cleanup");
  });

  // 不挡合入的顺手修：diagnose 下 reproduce 是 no-op，不能骗「已记录复现」
  test("/debug reproduce 在 diagnose 下是 no-op：不再打印「已记录复现」", async () => {
    const agent = makeAgent("ask");
    const cap = captureConsole();
    await dispatchCommand("/debug", makeCmdCtx(agent, cap.ui));
    await dispatchCommand("/debug reproduce", makeCmdCtx(agent, cap.ui));
    expect(agent.debug?.phase).toBe("diagnose");
    expect(agent.debug?.reproductions).toBe(1);
    cap.clear();
    await dispatchCommand("/debug reproduce", makeCmdCtx(agent, cap.ui));
    expect(agent.debug?.reproductions).toBe(1);
    expect(cap.out()).not.toContain("已记录复现");
    expect(cap.out()).toContain("已在「证据与定点修复」阶段");
  });

  test("/debug clean 在取证前被拒，不许跳过取证", async () => {
    const agent = makeAgent("ask");
    const cap = captureConsole();
    await dispatchCommand("/debug", makeCmdCtx(agent, cap.ui));
    await dispatchCommand("/debug clean", makeCmdCtx(agent, cap.ui));
    expect(agent.debug?.phase).toBe("hypothesize");
    expect(cap.out()).toContain("还没取证");
  });

  test("/debug done 退出；/debug cancel 退出并说明埋点处置", async () => {
    const a = makeAgent("ask");
    const ca = captureConsole();
    await dispatchCommand("/debug", makeCmdCtx(a, ca.ui));
    await dispatchCommand("/debug done", makeCmdCtx(a, ca.ui));
    expect(a.debugging).toBe(false);

    const b = makeAgent("ask");
    const cb = captureConsole();
    await dispatchCommand("/debug", makeCmdCtx(b, cb.ui));
    await dispatchCommand("/debug cancel", makeCmdCtx(b, cb.ui));
    expect(b.debugging).toBe(false);
    expect(cb.out()).toContain("没有被自动删除");
  });

  test("不在模式时执行子命令只提示，不误建会话", async () => {
    const agent = makeAgent("ask");
    const cap = captureConsole();
    await dispatchCommand("/debug reproduce", makeCmdCtx(agent, cap.ui));
    expect(agent.debugging).toBe(false);
    expect(cap.out()).toContain("当前不在 Debug 模式");
  });

  // review 项 3：plan 态下埋点不被只读闸门挡住
  test("/debug 在交互规划态中：写盘/执行工具仍可用（借道 debug，不借只读闸门）", async () => {
    const agent = makeAgent("auto-all");
    agent.enterPlan("auto-all");
    expect(agent.planning).toBe(true);
    expect(decidePermission(agent.effectiveMode, "write_file")).toEqual({ allow: false, reason: "plan" });
    const planNames = agent.toolSpecsFor().map((s) => s.function.name);
    expect(planNames).not.toContain("write_file");

    const cap = captureConsole();
    await dispatchCommand("/debug 排查竞态", makeCmdCtx(agent, cap.ui));
    expect(agent.debugging).toBe(true);
    // 权限层：debug 态退到可写 base
    expect(decidePermission(agent.effectiveMode, "write_file")).toEqual({ allow: true });
    // 工具清单层：写工具重新可见，模型才写得出埋点
    const debugNames = agent.toolSpecsFor().map((s) => s.function.name);
    expect(debugNames).toContain("write_file");
    expect(debugNames).toContain("edit_file");
    // 注入提示不再说「写盘工具已摘掉」
    const injected = String(budgetMessage.call(agent, 1, 10).content);
    expect(injected).toContain("当前处于 Debug 模式");
    expect(injected).not.toContain("写盘/执行类工具已从你的工具清单里摘掉");
  });

  test("/debug done 之前若处于 plan：退出后回到只读闸门（debug 不破坏 plan 态）", async () => {
    const agent = makeAgent("auto-all");
    agent.enterPlan("auto-all");
    const cap = captureConsole();
    await dispatchCommand("/debug 排查竞态", makeCmdCtx(agent, cap.ui));
    await dispatchCommand("/debug done", makeCmdCtx(agent, cap.ui));
    expect(agent.debugging).toBe(false);
    expect(agent.planning).toBe(true);
    expect(decidePermission(agent.effectiveMode, "write_file")).toEqual({ allow: false, reason: "plan" });
  });

  test("/mode plan 只读闸门下进 /debug：埋点可写，退出后恢复只读", async () => {
    const agent = makeAgent("ask");
    const cap = captureConsole();
    await dispatchCommand("/mode plan", makeCmdCtx(agent, cap.ui));
    expect(agent.mode).toBe("plan");
    expect(decidePermission(agent.effectiveMode, "write_file")).toEqual({ allow: false, reason: "plan" });

    await dispatchCommand("/debug 排查超时", makeCmdCtx(agent, cap.ui));
    expect(agent.debugging).toBe(true);
    expect(decidePermission(agent.effectiveMode, "write_file")).toEqual({ allow: true });
    expect(agent.toolSpecsFor().map((s) => s.function.name)).toContain("write_file");

    await dispatchCommand("/debug done", makeCmdCtx(agent, cap.ui));
    expect(agent.mode).toBe("plan");
    expect(decidePermission(agent.effectiveMode, "write_file")).toEqual({ allow: false, reason: "plan" });
  });
});

/* ------------------------------------------------------------------ */
/* d. 每轮注入                                                          */
/* ------------------------------------------------------------------ */

describe("d. 每轮请求前注入阶段提示", () => {
  test("进入后 budgetMessage 含 debugModeMessage，退出后消失", () => {
    const agent = makeAgent("auto-edit");
    const before = String(budgetMessage.call(agent, 1, 10).content);
    expect(before).not.toContain("当前处于 Debug 模式");

    agent.enterDebug("定时器偶发不触发");
    const during = String(budgetMessage.call(agent, 1, 10).content);
    expect(during).toContain("当前处于 Debug 模式");
    expect(during).toContain("定时器偶发不触发");
    expect(during).toContain("至少 2 个");

    agent.exitDebug();
    const after = String(budgetMessage.call(agent, 1, 10).content);
    expect(after).not.toContain("当前处于 Debug 模式");
  });

  test("阶段迁移后注入内容随之变化（模型每轮看到当前阶段）", () => {
    const agent = makeAgent("ask");
    agent.enterDebug("x");
    agent.reproduceDebug();
    const during = String(budgetMessage.call(agent, 1, 10).content);
    expect(during).toContain("阶段 2：用运行时证据定点修复");
    expect(during).not.toContain("阶段 1：假设与埋点");
  });

  // review 项 1：进入消息是临时的，退出必须按引用摘掉，不能永久留在 messages
  test("进入时钉入的 debugEntryMessage 在退出时被删除（不污染后续对话）", () => {
    const agent = makeAgent("auto-edit");
    const countBefore = agent.messages.length;
    agent.enterDebug("偶发超时");
    expect(agent.messages.length).toBe(countBefore + 1);
    const entry = agent.debugEntryMsg!;
    expect(entry).not.toBeNull();
    expect(String(entry.content)).toContain("已进入 Debug 模式");
    expect(agent.messages).toContain(entry);

    agent.exitDebug();
    expect(agent.messages.length).toBe(countBefore);
    expect(agent.messages).not.toContain(entry);
    expect(agent.debugEntryMsg).toBeNull();
    // 历史里也搜不到这条指令了
    expect(agent.messages.some((m) => String(m.content).includes("已进入 Debug 模式"))).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* e. 状态行与 -p 口径                                                  */
/* ------------------------------------------------------------------ */

describe("e. 状态行与 -p 口径", () => {
  test("debugging=true 显示 debugging · 排障中，优先于普通 mode", () => {
    const base = {
      version: "0.5.1", model: "m", tier: "balanced", mode: "yolo",
      ctxUsage: 0.1, elapsedMs: 0, active: false, tokensTotal: 0, width: 200,
    };
    const plain = statusSegments(base).map((s) => s.text);
    // yolo 只是读入别名。状态行显示规范名 auto-all，排障态仍盖过它。
    expect(plain).toContain("auto-all");
    expect(plain).not.toContain("yolo");
    const debug = statusSegments({ ...base, debugging: true }).map((s) => s.text);
    expect(debug).toContain("debugging · 排障中");
    expect(debug).not.toContain("yolo");
    expect(debug).not.toContain("auto-all");
  });

  test("planning 优先于 debugging（两者同时真时不叠加）", () => {
    const segs = statusSegments({
      version: "0.5.1", model: "m", tier: "balanced", mode: "plan",
      planning: true, debugging: true, ctxUsage: 0.1, elapsedMs: 0,
      active: false, tokensTotal: 0, width: 200,
    }).map((s) => s.text);
    expect(segs).toContain("planning · 规划中");
    expect(segs).not.toContain("debugging · 排障中");
  });

  test("/debug 被 -p 识别为已知命令（oneshot.ts 会明确拒绝）", async () => {
    const { knownSlashCommand } = await import("../src/input/commands.ts");
    expect(knownSlashCommand("/debug 偶发超时")).toBe("debug");
  });
});
