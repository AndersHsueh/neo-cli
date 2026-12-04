/**
 * TUI-03 / 04 / 06 / 08 / 09：用量说明、工作流状态行、帮助文案、
 * 忙碌措辞、按显示列截断 prompt。
 *
 * 不把工作流/子代理用量加进主会话 cumulative。
 * 不撤销 #57（ask/select/ask_user/空 ? 藏自定义行）。
 * 不把 Alt+P 写进 /help 或 ? 面板。
 */
import { afterEach, describe, expect, test } from "bun:test";

import { handleSessionCommands } from "../src/cli/commandSession.ts";
import { handleSystemCommands } from "../src/cli/commandSystem.ts";
import type { CommandContext } from "../src/cli/commandContext.ts";
import { cwdSwitchBusyReason } from "../src/cli/cdWorkdir.ts";
import { forkBusyReason } from "../src/cli/forkSession.ts";
import { helpText } from "../src/cli/help.ts";
import type { Config } from "../src/config.ts";
import { HELP_LINES } from "../src/tui/composerHelp.ts";
import { truncateAnsi, stripAnsi } from "../src/tui/ansi.ts";
import { turnMenuItems } from "../src/tui/rewindMenu.ts";
import type { RewindTurn } from "../src/rewind.ts";
import { displayWidth } from "../src/ui/theme.ts";
import { renderStatus, type StatusSnapshot } from "../src/tui/status.ts";
import { bindWorkflowRuntime, WorkflowRuntime, workflowBusyCounts } from "../src/workflow/runtime.ts";
import { formatStatusText } from "../src/workflow/view.ts";
import { WORKFLOW_IN_FLIGHT_CAP, type WorkflowSnapshot } from "../src/workflow/types.ts";
import { captureConsole } from "./helpers.ts";

afterEach(() => {
  bindWorkflowRuntime(null);
});

function costCfg(): Config {
  return {
    providerName: "p",
    providerType: "openai",
    modelTier: "balanced",
    model: "m",
    baseUrl: "http://127.0.0.1:9",
    apiKey: "secret",
    maxTokens: 100,
    temperature: 0,
    contextWindow: 8000,
    promptCache: true,
  } as Config;
}

function costCtx(ui: CommandContext["ui"], prompt = 10, completion = 4): CommandContext {
  return {
    ui,
    cfg: costCfg(),
    agent: {
      cumulative: {
        prompt,
        completion,
        reasoning: 1,
        cacheCreation: 0,
        cacheRead: 0,
        cacheFieldsSeen: false,
      },
      contextUsage: () => 0.1,
      messages: [{ role: "user" }],
      usageByModel: () => [],
    },
  } as unknown as CommandContext;
}

function snap(over: Partial<WorkflowSnapshot> = {}): WorkflowSnapshot {
  return {
    id: "wf-1",
    status: "running",
    origin: "t",
    currentStage: "audit",
    stages: [],
    agents: [],
    inFlight: 1,
    waiting: 0,
    waitingApproval: 0,
    cap: WORKFLOW_IN_FLIGHT_CAP,
    usage: { prompt: 1, completion: 2, thinking: 3 },
    elapsedMs: 1000,
    sourceChars: 4,
    ...over,
  };
}

function turn(over: Partial<RewindTurn> = {}): RewindTurn {
  return {
    index: 0,
    prompt: "读一下 a.txt",
    at: "2026-11-10T13:24:05.000Z",
    messagesBefore: 1,
    checkpointSeqs: [],
    source: "human",
    ...over,
  };
}

describe("TUI-03 主会话用量不含工作流与子代理", () => {
  test("TUI-03 /cost 写明不含，且不把工作流用量加进主累计", async () => {
    const cap = captureConsole({ stdoutIsTTY: false, columns: 100 });
    await handleSessionCommands("cost", "", [], costCtx(cap.ui, 10, 4));
    const text = stripAnsi(cap.out());
    expect(text).toContain("不含后台子代理与工作流");
    expect(text).toMatch(/prompt\s+10 tokens/);
    expect(text).not.toMatch(/prompt\s+21 tokens/);
  });

  test("TUI-03 有工作流时另列本 run 用量，主累计仍是原来的数", async () => {
    const rt = new WorkflowRuntime({
      confirm: async () => true,
      runAgent: async () => ({
        status: "done",
        report: "ok",
        usage: { prompt: 11, completion: 7, thinking: 3 },
      }),
    });
    bindWorkflowRuntime(rt);
    const { done } = rt.start({
      source: `await host.spawn({ prompt: "x" });`,
      origin: "t",
    });
    await done;
    const cap = captureConsole({ stdoutIsTTY: false, columns: 120 });
    await handleSessionCommands("cost", "", [], costCtx(cap.ui, 10, 4));
    const text = stripAnsi(cap.out());
    expect(text).toContain("不含后台子代理与工作流");
    expect(text).toContain("另计");
    expect(text).toMatch(/prompt\s+10 tokens/);
    expect(text).toContain("prompt 11");
    expect(text).toContain("completion 7");
    expect(text).toContain("thinking 3");
    expect(text).not.toMatch(/prompt\s+21 tokens/);
  });

  test("TUI-03 状态行 tok 标明主会话，数字仍只来自 tokensTotal", () => {
    const snapStatus: StatusSnapshot = {
      version: "0.5.4",
      model: "m",
      tier: "balanced",
      mode: "ask",
      branch: "main",
      ctxUsage: 0.1,
      elapsedMs: 0,
      active: false,
      tokensTotal: 12_300,
      width: 160,
    };
    const line = renderStatus(snapStatus);
    expect(line).toContain("12k tok·主");
    expect(line).not.toContain("12k tok ");
    expect(line).not.toContain("12k tok·主·主");
  });
});

describe("TUI-04 工作流状态事实不被右截断先丢掉", () => {
  test("TUI-04 已暂停、等待审批、另有 N 各自成行，窄宽仍在", () => {
    const text = formatStatusText([
      snap({ status: "paused", id: "wf-1", waitingApproval: 2, inFlight: 0, waiting: 1 }),
      snap({ status: "running", id: "wf-2", waitingApproval: 0 }),
    ]);
    expect(text).not.toBeNull();
    const lines = text!.split("\n");
    expect(lines.length).toBeGreaterThan(1);
    const narrow = lines.map((line) => truncateAnsi(line, 16));
    const joined = narrow.join("\n");
    expect(joined).toContain("已暂停");
    expect(joined).toContain("等待审批");
    expect(joined).toContain("另有");
    expect(joined).toContain("未结束");
    expect(text).not.toContain("Alt+P");
    expect(text).not.toContain("p 暂停");
  });

  test("TUI-04 没有未结束的 run 时仍然不画", () => {
    expect(formatStatusText([snap({ status: "done" })])).toBeNull();
    expect(formatStatusText([])).toBeNull();
  });
});

describe("TUI-06 /help 与 ? 面板一致", () => {
  test("TUI-06 Ctrl+W、Ctrl+Enter、/fork 忙碌列表含工作流，且不新写 Alt+P", () => {
    const help = helpText();
    const panel = HELP_LINES.join("\n");
    expect(panel).toContain("Ctrl+W 删到上一空白");
    expect(help).toContain("删到上一空白");
    expect(help).not.toContain("删前一个词");
    expect(panel).toContain("Ctrl+Enter");
    expect(help).toContain("Ctrl+Enter");
    const forkAt = help.indexOf("\n  /fork");
    const lastAt = help.indexOf("\n  /last");
    expect(forkAt).toBeGreaterThan(0);
    expect(lastAt).toBeGreaterThan(forkAt);
    const fork = help.slice(forkAt, lastAt);
    expect(fork).toContain("工作流");
    expect(help).not.toContain("Alt+P");
    expect(panel).not.toContain("Alt+P");
  });
});

describe("TUI-08 暂停的工作流不再被说成正在运行", () => {
  test("TUI-08 只有个数时说未结束；能分清时写已暂停或运行中；暂停仍拦截", () => {
    const onlyCount = cwdSwitchBusyReason({ workflowRunning: 2 });
    expect(onlyCount).toContain("工作流 2 个");
    expect(onlyCount).toContain("未结束");
    expect(onlyCount).toContain("/workflows stop");
    expect(onlyCount).not.toContain("正在运行");

    const paused = cwdSwitchBusyReason({ workflowOpen: { running: 0, paused: 1 } });
    expect(paused).not.toBeNull();
    expect(paused).toContain("已暂停");
    expect(paused).not.toContain("正在运行");
    expect(paused).toContain("/workflows stop");

    const mixed = cwdSwitchBusyReason({ workflowOpen: { running: 1, paused: 2 } });
    expect(mixed).toContain("运行中");
    expect(mixed).toContain("已暂停");
    expect(mixed).not.toContain("正在运行");

    const running = cwdSwitchBusyReason({ workflowOpen: { running: 1, paused: 0 } });
    expect(running).toContain("运行中");
    expect(running).not.toContain("已暂停");
    expect(running).not.toContain("正在运行");

    const fork = forkBusyReason({
      workflowRunning: 1,
      workflowOpen: { running: 0, paused: 1 },
    });
    expect(fork).toContain("已暂停");
    expect(fork).not.toContain("正在运行");
    expect(fork).not.toContain("/tasks");
  });

  test("TUI-08 暂停的 run 在计数里是已暂停，仍然占用", () => {
    const rt = new WorkflowRuntime({
      confirm: async () => true,
      runAgent: () => new Promise(() => {}),
    });
    bindWorkflowRuntime(rt);
    const { id } = rt.start({ source: "await new Promise(() => {})", origin: "t" });
    expect(rt.pause(id).ok).toBe(true);
    const counts = workflowBusyCounts();
    expect(counts.workflowOpen).toEqual({ running: 0, paused: 1 });
    expect(counts.workflowRunning).toBe(1);
    const reason = cwdSwitchBusyReason(counts);
    expect(reason).toContain("已暂停");
    expect(reason).not.toContain("正在运行");
    expect(reason).not.toBeNull();
  });
});

describe("TUI-09 按终端显示列截 prompt", () => {
  test("TUI-09 回滚菜单宽屏保留超过 50 列的英文，窄屏按列切中文", () => {
    const ascii = "x".repeat(80);
    const wide = turnMenuItems([turn({ prompt: ascii })], { width: 160 });
    expect(wide[0]!.label).toContain(ascii);
    expect(wide[0]!.label).not.toContain("…");

    const cjk = "中".repeat(40);
    const narrow = turnMenuItems([turn({ prompt: cjk })], { width: 52 });
    const label = narrow[0]!.label;
    expect(label).toContain("…");
    expect(label).not.toContain("中".repeat(20));
    expect(displayWidth(label)).toBeLessThanOrEqual(34);
    expect(label.startsWith("[0] 13:24:05")).toBe(true);
  });

  test("TUI-09 /tasks 与 /rewind 列表按列宽切，不按 50 个码元", async () => {
    const cjk = "中".repeat(40);
    const tasks = captureConsole({ columns: 40, stdoutIsTTY: false });
    await handleSystemCommands("tasks", "", [], {
      ui: tasks.ui,
      tasks: {
        list: () => [
          {
            id: "bg-1",
            status: "running",
            prompt: cjk,
            elapsedMs: 1500,
            result: null,
            error: null,
          },
        ],
        cancel: () => 0,
      },
    } as unknown as CommandContext);
    const taskLine = stripAnsi(tasks.out())
      .split("\n")
      .find((line) => line.includes("bg-1"));
    expect(taskLine).toBeDefined();
    expect(displayWidth(taskLine!)).toBeLessThanOrEqual(40);
    expect(taskLine).not.toContain("中".repeat(30));
    expect(taskLine).toContain("…");

    const wideTasks = captureConsole({ columns: 120, stdoutIsTTY: false });
    const ascii = "a".repeat(70);
    await handleSystemCommands("tasks", "", [], {
      ui: wideTasks.ui,
      tasks: {
        list: () => [
          {
            id: "bg-2",
            status: "done",
            prompt: ascii,
            elapsedMs: 1000,
            result: null,
            error: null,
          },
        ],
        cancel: () => 0,
      },
    } as unknown as CommandContext);
    const wideLine = stripAnsi(wideTasks.out())
      .split("\n")
      .find((line) => line.includes("bg-2"));
    expect(wideLine).toContain(ascii);

    const rewind = captureConsole({ columns: 36, stdoutIsTTY: false });
    await handleSystemCommands("rewind", "", [], {
      ui: rewind.ui,
      rewind: {
        list: () => [turn({ index: 3, prompt: cjk, at: "2026-11-10T13:24:05.000Z" })],
        apply: () => ({
          turnsRemoved: 0,
          autoTurnsRemoved: 0,
          messagesRemoved: 0,
          filesRestored: 0,
          filesSkipped: 0,
          notes: [],
        }),
      },
    } as unknown as CommandContext);
    const rewindLine = stripAnsi(rewind.out())
      .split("\n")
      .find((line) => line.includes("[3]"));
    expect(rewindLine).toBeDefined();
    expect(displayWidth(rewindLine!)).toBeLessThanOrEqual(36);
    expect(rewindLine).not.toContain("中".repeat(20));
    expect(rewindLine).toContain("…");
    expect(rewindLine).toContain("13:24:05");
  });
});
