/**
 * tool-burst.test.ts — 同一轮连续工具调用：执行中固定高度滚动区，结束后收成一行摘要。
 *
 * 规格：交互紧凑 + live dock。逐条调用不进 scrollback；Ctrl+O / /last 仍能回看。
 * 非 dock 紧凑路径与详情模式不走这套收起。
 */
import { describe, expect, test } from "bun:test";

import { TranscriptDock, type DockHost } from "../src/tui/dock.ts";
import { stripAnsi } from "../src/tui/ansi.ts";
import { Console } from "../src/ui/console.ts";
import { TOOL_PANE_ROWS } from "../src/ui/toolPane.ts";
import { captureConsole } from "./helpers.ts";

function dockConsole(width = 80): {
  ui: Console;
  history: () => string[];
  pane: () => string[];
} {
  const history: string[] = [];
  let pane: string[] = [];
  const host: DockHost = {
    width: () => width,
    commitAbove: (rows) => { history.push(...rows); },
    setPending: () => {},
    setActivity: () => {},
    setToolPane: (rows) => { pane = rows ?? []; },
    commitActivity: () => {},
    clearActivity: () => {},
    notice: () => {},
    rerender: () => {},
  };
  const ui = new Console(false, false, {
    stdoutIsTTY: true,
    stdinIsTTY: true,
    columns: () => width,
    write: () => {},
    dock: new TranscriptDock(host),
  });
  return {
    ui,
    history: () => history.map((l) => stripAnsi(l)),
    pane: () => pane.map((l) => stripAnsi(l)),
  };
}

function runTools(ui: Console, n: number, failAt = -1): void {
  for (let i = 0; i < n; i++) {
    ui.toolHeader("read_file", `{"path":"f${i}.ts"}`);
    if (i === failAt) ui.toolResult("错误: 文件不存在", 2, false);
    else ui.toolResult(`BODY_${i}`, 2, true);
  }
}

describe("工具阶段滚动区", () => {
  test("执行中固定高度，旧调用滚出，逐条结果不进历史", () => {
    const { ui, history, pane } = dockConsole();
    history(); // type anchor
    const user = "USER_KEEP_VISIBLE 请连续读文件";
    // 用户行由 composer 提交；这里用同等的历史锚点模拟「前面有用的信息」。
    ui.line(user);

    const heights: number[] = [];
    for (let i = 0; i < 8; i++) {
      ui.toolHeader("read_file", `{"path":"f${i}.ts"}`);
      ui.toolResult(`BODY_${i}`, 2, true);
      heights.push(pane().length);
    }

    expect(heights[0]).toBeLessThan(TOOL_PANE_ROWS);
    expect(pane().every((l) => l.trim() !== "")).toBe(true);
    expect(heights.at(-1)).toBe(TOOL_PANE_ROWS);
    expect(heights.at(-2)).toBe(TOOL_PANE_ROWS);
    const live = pane().join("\n");
    expect(live).toContain("正在执行");
    expect(live).toContain("已完成 8 次");
    expect(live).toContain("f7.ts");
    expect(live).not.toContain("f0.ts");
    expect(history().join("\n")).toContain(user);
    expect(history().join("\n")).not.toContain("f7.ts");
    expect(history().join("\n")).not.toContain("BODY_7");
    expect(history().some((l) => l.includes("read_file"))).toBe(false);
  });

  test("开始回答时收成一行摘要，用户行仍在历史里", () => {
    const { ui, history, pane } = dockConsole();
    ui.line("USER_KEEP_VISIBLE");
    runTools(ui, 6);
    ui.beginStream("answer");
    ui.writeStream("做完了", "answer");
    ui.endStream("answer");

    const text = history().join("\n");
    expect(text).toContain("USER_KEEP_VISIBLE");
    expect(text).toContain("已执行 6 次工具调用");
    expect(text).not.toContain("f5.ts");
    expect(pane()).toEqual([]);
    expect(history().filter((l) => l.includes("已执行")).length).toBe(1);
  });

  test("失败次数写进摘要，详情仍可由 /last 历史取回", () => {
    const { ui, history } = dockConsole();
    runTools(ui, 4, 1);
    ui.beginStream("answer");
    const text = history().join("\n");
    expect(text).toContain("已执行 4 次工具调用");
    expect(text).toContain("1 次失败");
    expect(text).not.toContain("文件不存在");
    const last = ui.recentToolCalls(4);
    expect(last.some((r) => !r.ok && r.output.includes("文件不存在"))).toBe(true);
  });

  test("非零退出但调用完成：滚动区保留行末 x，收起后不逐条列退出码", () => {
    const { ui, history, pane } = dockConsole();
    ui.toolHeader("shell", '{"command":"false"}');
    ui.toolResult("$ false\n[exit 1]", 2, true);
    const live = pane().join("\n");
    expect(live).toContain("shell");
    expect(live.trimEnd().includes("x") || pane().some((l) => l.trimEnd().endsWith("x"))).toBe(true);
    expect(live).not.toContain("退出码");
    expect(pane().every((l) => l.trim() !== "")).toBe(true);
    ui.beginStream("answer");
    const text = history().join("\n");
    const head = history().find((l) => l.includes("shell"));
    expect(head).toBeDefined();
    expect(head!.trimEnd().endsWith("x")).toBe(true);
    expect(text).toContain("false");
    expect(text).not.toContain("已执行 1 次工具调用");
    expect(text).not.toContain("退出码");
    expect(text).not.toContain("次失败");
  });

  test("单次调用结束后历史里仍是原来的工具行，两次及以上才收成摘要", () => {
    const one = dockConsole();
    one.ui.toolHeader("read_file", '{"path":"solo.ts"}');
    one.ui.toolResult("BODY_SOLO", 2, true);
    one.ui.beginStream("answer");
    const oneText = one.history().join("\n");
    expect(oneText).toContain("read_file");
    expect(oneText).toContain("solo.ts");
    expect(oneText).not.toContain("已执行 1 次工具调用");

    const two = dockConsole();
    runTools(two.ui, 2);
    two.ui.beginStream("answer");
    const twoText = two.history().join("\n");
    expect(twoText).toContain("已执行 2 次工具调用");
    expect(twoText).not.toContain("f0.ts");
    expect(twoText).not.toContain("f1.ts");
  });

  test("详情模式不收起，仍提交完整输出", () => {
    const history: string[] = [];
    const host: DockHost = {
      width: () => 80,
      commitAbove: (rows) => { history.push(...rows); },
      setPending: () => {},
      setActivity: () => {},
      setToolPane: () => {},
      commitActivity: () => {},
      clearActivity: () => {},
      notice: () => {},
      rerender: () => {},
    };
    const ui = new Console(false, true, {
      stdoutIsTTY: true,
      stdinIsTTY: true,
      columns: () => 80,
      write: () => {},
      dock: new TranscriptDock(host),
    });
    ui.toolHeader("read_file", '{"path":"a.txt"}');
    ui.toolResult("DETAIL_BODY", 18, true);
    ui.beginStream("answer");
    const text = history.map(stripAnsi).join("\n");
    expect(text).toContain("DETAIL_BODY");
    expect(text).not.toContain("已执行");
  });

  test("无 dock 的紧凑输出仍逐条写出，避免非交互丢信息", () => {
    const { ui, out } = captureConsole({ compact: true });
    ui.toolHeader("read_file", '{"path":"a.txt"}');
    ui.toolResult("hello", 2, true);
    expect(out()).toContain("read_file");
    expect(out()).not.toContain("已执行");
  });
});
