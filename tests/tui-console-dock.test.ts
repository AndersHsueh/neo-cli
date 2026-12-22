/**
 * Console ↔ dock 接线单测（v0.3.0 F2）：补上 console.ts dock 分支此前零单测的缺口。
 */
import { describe, expect, test } from "bun:test";
import { Console, type ConsoleDock } from "../src/ui/console.ts";
import { TranscriptDock, type DockHost } from "../src/tui/dock.ts";

class FakeDock implements ConsoleDock {
  calls: Array<{ m: string; arg?: unknown }> = [];
  writeStream(t: string): void { this.calls.push({ m: "writeStream", arg: t }); }
  line(t = ""): void { this.calls.push({ m: "line", arg: t }); }
  blank(): void { this.calls.push({ m: "blank" }); }
  tool(t: string): void { this.calls.push({ m: "tool", arg: t }); }
  toolPane(rows: string[]): void { this.calls.push({ m: "toolPane", arg: rows }); }
  clearToolPane(): void { this.calls.push({ m: "clearToolPane" }); }
  spinner(t: string | null): void { this.calls.push({ m: "spinner", arg: t }); }
  dropActivity(): void { this.calls.push({ m: "dropActivity" }); }
  finishActivity(): void { this.calls.push({ m: "finishActivity" }); }
  failTool(rows: string[]): void { this.calls.push({ m: "failTool", arg: rows }); }
  commitLines(rows: string[]): void { this.calls.push({ m: "commitLines", arg: rows }); }
  notice(t: string, ms: number): void { this.calls.push({ m: "notice", arg: { t, ms } }); }
  resize(): void { this.calls.push({ m: "resize" }); }
  find(m: string): Array<{ m: string; arg?: unknown }> { return this.calls.filter((c) => c.m === m); }
}

function makeConsole(dock: FakeDock, details = false): Console {
  return new Console(true, details, {
    stdoutIsTTY: true,
    stdinIsTTY: true,
    columns: () => 80,
    write: () => {},
    dock,
  });
}

describe("F2 Console dock 接线", () => {
  test("F2k 流式前缀/正文/换行全部走 dock.writeStream", () => {
    const dock = new FakeDock();
    const c = makeConsole(dock);
    c.beginStream("answer");
    c.writeStream("hello", "answer");
    c.endStream("answer");
    const texts = dock.find("writeStream").map((x) => x.arg as string);
    expect(texts[0]).toContain("● ");
    expect(texts[1]).toContain("hello");
    expect(texts).toContain("\n");
  });

  test("F2l 紧凑工具行：执行中进滚动区，回答开始后只提交摘要", () => {
    const dock = new FakeDock();
    const c = makeConsole(dock);
    c.toolHeader("read_file", '{"path":"a.txt"}');
    const started = (dock.find("toolPane").at(-1)?.arg as string[]).join("\n");
    expect(started).toContain("read_file");
    expect(started).toContain("正在执行");
    c.toolResult("ok", 2, true);
    expect(dock.find("commitLines").length).toBe(0);
    const live = (dock.find("toolPane").at(-1)?.arg as string[]).join("\n");
    expect(live).toContain("✓");
    expect(live).toContain("read_file");
    expect(live).not.toContain("ok");
    c.toolHeader("shell", '{"command":"false"}');
    c.toolResult("$ false\n[stderr] boom\n[exit 1]", 2, false);
    const failedLive = (dock.find("toolPane").at(-1)?.arg as string[]).join("\n");
    expect(failedLive).toContain("boom");
    expect(failedLive).toContain("/last");
    expect(dock.find("commitLines").length).toBe(0);
    c.beginStream("answer");
    const summary = dock.find("commitLines").at(-1)?.arg as string[];
    expect(summary.join("\n")).toContain("已执行 2 次工具调用");
    expect(summary.join("\n")).toContain("1 次失败");
  });

  test("F2m 详情模式：工具输出批量 commitLines（不是逐行）", () => {
    const dock = new FakeDock();
    const c = makeConsole(dock, true);
    c.toolHeader("read_file", "a.txt");
    expect(dock.find("line").length).toBeGreaterThan(0); // header 一行
    c.toolResult("l1\nl2\nl3", 18, true);
    expect(dock.find("commitLines").length).toBe(1);
  });

  test("F2n line/blank/flashNotice 走 dock", () => {
    const dock = new FakeDock();
    const c = makeConsole(dock);
    c.line("x");
    c.blank();
    c.flashNotice("Press Ctrl+C again", 2000);
    expect(dock.find("line").at(-1)?.arg).toBe("x");
    expect(dock.find("blank").length).toBe(1);
    expect(dock.find("notice").at(-1)?.arg).toEqual({ t: "Press Ctrl+C again", ms: 2000 });
  });

  test("F2o spinner 定时器在 stopSpinner 后停止（不泄漏）", async () => {
    const dock = new FakeDock();
    const c = makeConsole(dock);
    c.startSpinner("thinking");
    await new Promise((r) => setTimeout(r, 140));
    expect(dock.find("spinner").length).toBeGreaterThan(0);
    c.stopSpinner();
    const after = dock.find("spinner").length;
    await new Promise((r) => setTimeout(r, 140));
    expect(dock.find("spinner").length).toBe(after);
  });

  test("F2q 首个正文 chunk 前 stopSpinner 不能把「● 」单独提交成一行（v0.3.0 回归）", () => {
    const commits: string[][] = [];
    const host: DockHost = {
      width: () => 80,
      commitAbove: (rows) => { commits.push(rows); },
      setPending: () => {},
      setActivity: () => {},
      setToolPane: () => {},
      commitActivity: () => {},
      clearActivity: () => {},
      notice: () => {},
      rerender: () => {},
    };
    const dock = new TranscriptDock(host);
    const c = new Console(true, false, {
      stdoutIsTTY: true, stdinIsTTY: true, columns: () => 80, write: () => {}, dock,
    });
    c.beginStream("answer");
    c.writeStream("先看看", "answer");
    c.stopSpinner(); // agent 在第二个 chunk 前会再调一次 stopSpinner
    c.writeStream("这个文件。", "answer");
    c.writeStream("\n", "answer");
    const flat = commits.flat();
    expect(flat).toEqual(["● 先看看这个文件。"]);
  });

  test("F2r stopSpinner 后工具行计时器不再重画（审批重复落盘回归）", async () => {
    const dock = new FakeDock();
    const c = makeConsole(dock);
    c.toolHeader("write_file", '{"path":"a.txt"}');
    c.stopSpinner();
    const afterStop = dock.find("toolPane").length;
    await new Promise((r) => setTimeout(r, 450));
    expect(dock.find("toolPane").length).toBe(afterStop);
    c.toolResult("done", 2, true);
    c.line("after");
    const panes = dock.find("toolPane").map((x) => (x.arg as string[]).join("\n"));
    expect(panes.some((t) => t.includes("write_file"))).toBe(true);
    expect(dock.find("commitLines").some((x) => (x.arg as string[]).join("\n").includes("write_file"))).toBe(true);
    expect(dock.find("commitLines").some((x) => (x.arg as string[]).join("\n").includes("已执行 1 次工具调用"))).toBe(false);
  });

  test("F2p hasLiveDock 为 true；dock resize 走 dock.resize", () => {
    const dock = new FakeDock();
    const c = makeConsole(dock);
    expect(c.hasLiveDock).toBe(true);
    c.handleResize();
    expect(dock.find("resize").length).toBe(1);
  });
});
