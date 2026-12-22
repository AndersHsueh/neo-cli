/**
 * TUI 优雅化 E0–E5（#150）。
 *
 * 验收口径：设计稿 §8。实时卡片进 scrollback、只读成功也留一行、
 * 并行按实例落历史、回合前后各一空行、banner 默认瘦身、
 * ok/正文与品牌色分开、推理弱头、流式与事后围栏同一套、围栏内有最低语法色。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Agent } from "../src/agent.ts";
import { handleSessionCommands } from "../src/cli/commandSession.ts";
import { closeTurnSpacing } from "../src/cli/sessions.ts";
import type { CommandContext } from "../src/cli/commandContext.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { TranscriptDock, type DockHost } from "../src/tui/dock.ts";
import { stripAnsi } from "../src/tui/ansi.ts";
import { Console, type ConsoleDock } from "../src/ui/console.ts";
import { renderMarkdown } from "../src/ui/render.ts";
import { StreamFormatter } from "../src/ui/stream.ts";
import { highlightCodeLine } from "../src/ui/syntax.ts";
import { banner, c, displayWidth, palette } from "../src/ui/theme.ts";
import { cardSubject } from "../src/ui/toolLine.ts";
import { compactToolResultRows, formatToolCall, toolCardEffect } from "../src/ui/toolLog.ts";
import { captureConsole } from "./helpers.ts";

function dockConsole(width = 80): { ui: Console; history: () => string[]; activity: () => string | null } {
  const history: string[] = [];
  let activity: string | null = null;
  const host: DockHost = {
    width: () => width,
    commitAbove: (rows) => { history.push(...rows); },
    setPending: () => {},
    setActivity: (text) => { activity = text; },
    setToolPane: (rows) => { activity = rows === null ? null : rows.join("\n"); },
    commitActivity: () => {
      if (activity !== null) history.push(activity);
      activity = null;
    },
    clearActivity: () => { activity = null; },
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
    activity: () => (activity === null ? null : stripAnsi(activity)),
  };
}

describe("E0 实时工具卡片进历史", () => {
  test("E0 edit + shell 留路径和效果，连续只读不擦掉写卡片，成功不刷全文", () => {
    const { ui, history, activity } = dockConsole(60);
    ui.toolHeader("edit_file", '{"path":"src/auth/login.ts","old_string":"a","new_string":"b"}');
    ui.toolResult("已修改 src/auth/login.ts（1 处）", 2, true);
    ui.toolHeader("shell", '{"command":"bun test tests/auth/login.test.ts"}');
    ui.toolResult("$ bun test tests/auth/login.test.ts\n[exit 0]", 2, true);
    for (const name of ["read_file", "grep", "glob"]) {
      ui.toolHeader(name, '{"path":"src/auth/login.ts"}');
      ui.toolResult("SECRET_BODY", 2, true);
    }
    const live = activity() ?? "";
    expect(live).toContain("正在执行");
    expect(live).toContain("已完成 5 次");
    expect(live).not.toContain("SECRET_BODY");
    expect(live).not.toContain("退出码");
    expect(history().join("\n")).not.toContain("edit_file");
    ui.beginStream("answer");
    const lines = history();
    const text = lines.join("\n");
    expect(text).toContain("已执行 5 次工具调用");
    expect(text).not.toContain("SECRET_BODY");
    expect(text).not.toContain("退出码");
    expect(text).not.toMatch(/\+\d+\s+-\d+/);
  });

  test("E0 只读成功只占一行；写卡片 2–3 行；协议没有效果就不编造", () => {
    const read = compactToolResultRows({
      name: "read_file",
      args: '{"path":"a.ts"}',
      output: "whole file",
      ok: true,
      width: 80,
    });
    expect(read).toHaveLength(1);
    expect(stripAnsi(read[0] ?? "")).toContain("read_file");
    expect(stripAnsi(read.join("\n"))).not.toContain("whole file");

    const edit = compactToolResultRows({
      name: "edit_file",
      args: '{"path":"src/a.ts"}',
      output: "已修改 src/a.ts（2 处）",
      ok: true,
      width: 80,
    });
    expect(edit.length).toBeGreaterThanOrEqual(2);
    expect(edit.length).toBeLessThanOrEqual(3);
    expect(stripAnsi(edit.join("\n"))).toContain("替换 2 处");

    expect(toolCardEffect("edit_file", "不是协议格式", true)).toBe("");
    const bare = compactToolResultRows({
      name: "edit_file",
      args: '{"path":"src/a.ts"}',
      output: "不是协议格式",
      ok: true,
      width: 80,
    });
    expect(stripAnsi(bare.join("\n"))).not.toContain("替换");
    expect(stripAnsi(bare.join("\n"))).toContain("src/a.ts");
  });

  test("E0 LSP 附注不冲掉效果行；/last 带上 cardSubject", () => {
    expect(toolCardEffect(
      "edit_file",
      "已修改 src/a.ts（2 处）\n[LSP 诊断] 0 error / 1 warning",
      true,
    )).toBe("替换 2 处");
    expect(cardSubject("shell", '{"command":"bun test"}')).toBe("bun test");
    const lines = formatToolCall({
      name: "edit_file",
      args: '{"path":"src/auth/login.ts","old_string":"a","new_string":"b"}',
      ok: true,
      ms: 12,
      output: "已修改 src/auth/login.ts（1 处）",
      at: 1,
    }, 80).map(stripAnsi);
    expect(lines.some((l) => l.includes("src/auth/login.ts"))).toBe(true);
    expect(lines.some((l) => l.includes("替换 1 处"))).toBe(true);
  });

  test("E0 紧凑 shell：成功不占退出码行且行末 ✓；非零完成改行末 x；失败仍 ✗", () => {
    const ok = compactToolResultRows({
      name: "shell",
      args: '{"command":"true"}',
      output: "$ true\n[exit 0]",
      ok: true,
      width: 80,
    }).map(stripAnsi);
    expect(ok.join("\n")).not.toContain("退出码");
    expect(ok[0]).toContain("shell");
    expect(ok[0]).toContain("✓");
    expect(ok.some((l) => l.includes("true"))).toBe(true);

    const nonzero = compactToolResultRows({
      name: "shell",
      args: '{"command":"false"}',
      output: "$ false\n[exit 1]",
      ok: true,
      width: 80,
    }).map(stripAnsi);
    expect(nonzero.join("\n")).not.toContain("退出码");
    expect(nonzero[0]!.trimEnd().endsWith("x")).toBe(true);
    expect(nonzero[0]).not.toContain("✓");
    expect(nonzero[0]).not.toContain("✗");
    expect(nonzero.join("\n")).not.toContain("/last");

    const unknown = compactToolResultRows({
      name: "shell",
      args: '{"command":"echo hi"}',
      output: "后台命令已启动（id=sh-1）。",
      ok: true,
      width: 80,
    }).map(stripAnsi);
    expect(unknown.join("\n")).not.toContain("退出码");
    expect(unknown[0]).toContain("✓");

    const failed = compactToolResultRows({
      name: "shell",
      args: '{"command":"false"}',
      output: "$ false\n[stderr] boom\n[exit 1]",
      ok: false,
      width: 80,
    }).map(stripAnsi);
    const failText = failed.join("\n");
    expect(failText).toContain("✗");
    expect(failText).toContain("boom");
    expect(failText).toContain("/last");
    expect(failText).not.toContain("退出码");
    expect(failed[0]).not.toMatch(/\bx\b/);

    expect(toolCardEffect("write_file", "已创建 /tmp/a.ts（12 字符，3 行）", true)).toBe("已创建 · 12 字符 · 3 行");
    expect(toolCardEffect("edit_file", "已修改 src/a.ts（2 处）", true)).toBe("替换 2 处");
    expect(toolCardEffect("remember", "已写入用户记忆：偏好深色主题", true)).toContain("已写入用户记忆");
    expect(toolCardEffect("wiki_write", "已写入 wiki 页 notes.md", true)).toContain("已写入 wiki 页");

    const last = formatToolCall({
      name: "shell",
      args: '{"command":"true"}',
      ok: true,
      ms: 8,
      output: "$ true\n[exit 0]",
      at: 1,
    }, 80).map(stripAnsi);
    expect(last.join("\n")).toContain("退出码 0");
    expect(last[0]).toContain("✓");
  });

  test("E0 实时紧凑 shell 非零完成：历史行末是 x，没有单独退出码行", () => {
    const { ui, history, activity } = dockConsole(80);
    ui.toolHeader("shell", '{"command":"false"}');
    ui.toolResult("$ false\n[exit 1]", 2, true);
    const live = activity() ?? "";
    expect(live).not.toContain("退出码");
    const head = live.split("\n").find((l) => l.includes("shell"));
    expect(head).toBeDefined();
    expect(head!.trimEnd().endsWith("x")).toBe(true);
    expect(head).not.toContain("✓");
    expect(head).not.toContain("✗");
    expect(history().join("\n")).not.toContain("shell");
    ui.beginStream("answer");
    const committed = history().find((l) => l.includes("shell"));
    expect(committed).toBeDefined();
    expect(committed!.trimEnd().endsWith("x")).toBe(true);
    expect(history().join("\n")).not.toContain("已执行 1 次工具调用");
    expect(history().join("\n")).not.toContain("退出码");
  });

  test("E0 并行按实例落历史：失败挂在自己的工具名上，活动槽不点名", () => {
    const { ui, history, activity } = dockConsole(60);
    ui.toolHeader("read_file", '{"path":"missing.ts"}');
    ui.toolHeader("grep", '{"pattern":"x"}');
    const mid = activity() ?? "";
    expect(mid).toContain("2 个工具进行中");
    expect(mid).not.toContain("grep");
    expect(mid).not.toContain("read_file");
    ui.toolResult("错误: 文件不存在", 2, false);
    ui.toolResult("matches", 2, true);
    const live = activity() ?? "";
    const fail = live.split("\n").find((l) => l.includes("✗"));
    expect(fail).toContain("read_file");
    expect(fail).not.toContain("grep");
    expect(live.split("\n").some((l) => l.includes("grep") && l.includes("✓"))).toBe(true);
    expect(history().join("\n")).not.toContain("matches");
    ui.beginStream("answer");
    expect(history().join("\n")).toContain("1 次失败");
  });

  test("E0 窄终端 40/60 列卡片不超宽", () => {
    const args = `{"path":"${"src/auth/".repeat(6)}login.ts"}`;
    for (const width of [40, 60]) {
      const rows = compactToolResultRows({
        name: "edit_file",
        args,
        output: "已修改 src/a.ts（1 处）",
        ok: true,
        width,
      });
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) expect(displayWidth(stripAnsi(row))).toBeLessThanOrEqual(width);
    }
  });
});

describe("E1 回合恰好一行空行", () => {
  test("E1 live dock：stats 前一行、stats 后一行", () => {
    const calls: string[] = [];
    const dock: ConsoleDock = {
      writeStream: () => {},
      line: (t = "") => { calls.push(`line:${t}`); },
      blank: () => { calls.push("blank"); },
      tool: () => {},
      toolPane: () => {},
      clearToolPane: () => {},
      spinner: () => {},
      dropActivity: () => {},
      finishActivity: () => {},
      failTool: () => {},
      commitLines: () => {},
      notice: () => {},
      resize: () => {},
    };
    const ui = new Console(false, false, {
      stdoutIsTTY: true,
      stdinIsTTY: true,
      columns: () => 80,
      write: () => {},
      dock,
    });
    const agent = {
      cumulative: { prompt: 1200, completion: 300 },
      contextUsage: () => 0.04,
      historyLength: 2,
    } as Agent;
    closeTurnSpacing(ui, agent, {} as Config, {
      durationMs: 3200,
      promptTokens: 1200,
      completionTokens: 300,
      reasoningTokens: 0,
      toolCalls: 2,
      finishReason: "stop",
      aborted: false,
      tierSwitch: null,
    });
    expect(calls.filter((c) => c === "blank")).toHaveLength(2);
    const lineAt = calls.findIndex((c) => c.startsWith("line:"));
    expect(lineAt).toBe(1);
    expect(calls[0]).toBe("blank");
    expect(calls[2]).toBe("blank");
    expect(calls[1]).toContain("本轮");
  });
});

describe("E2 banner 瘦身与 /status", () => {
  test("E2 60 列默认卡片对齐，且不超过 6 行有效信息", () => {
    const plain = stripAnsi(banner({
      model: "glm-5.3-flash",
      baseUrl: "http://127.0.0.1:3425/v1",
      providerName: "magpie",
      modelTier: "balanced",
      columns: 60,
      cwd: "/tmp/demo",
      toolCount: 32,
      mcpServerCount: 2,
    }));
    const rows = plain.split("\n").filter((l) => /[╭╮╰╯│]/.test(l));
    expect(rows.length).toBeGreaterThanOrEqual(3);
    for (const row of rows) expect(displayWidth(row)).toBe(60);
    const useful = plain.split("\n").filter((l) => l.trim() !== "");
    expect(useful.length).toBeLessThanOrEqual(6);
    expect(plain).toContain("NEO");
    expect(plain).toContain("glm-5.3-flash");
    expect(plain).toContain("balanced");
    expect(plain).toContain("/tmp/demo");
    expect(plain).not.toContain("127.0.0.1");
    expect(plain).not.toContain("magpie");
    expect(plain).not.toContain("32 tools");
  });

  let sandbox = "";
  beforeAll(() => {
    sandbox = mkdtempSync(join(tmpdir(), "neo-banner-verbose-"));
  });
  afterAll(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  test("E2 banner_verbose 默认关，显式 true 打开", () => {
    const off = mkdtempSync(join(sandbox, "off-"));
    writeFileSync(join(off, "settings.json"), "{}\n");
    const on = mkdtempSync(join(sandbox, "on-"));
    writeFileSync(join(on, "settings.json"), JSON.stringify({ banner_verbose: true }));
    const prev = process.cwd();
    try {
      process.chdir(off);
      expect(loadConfig().bannerVerbose).toBe(false);
      process.chdir(on);
      expect(loadConfig().bannerVerbose).toBe(true);
    } finally {
      process.chdir(prev);
    }
  });

  test("E2 /status 打出 endpoint 与 tools·MCP", async () => {
    const { ui, out } = captureConsole();
    const handled = await handleSessionCommands("status", "", [], {
      ui,
      cfg: {
        providerName: "ipsa",
        model: "glm",
        modelTier: "balanced",
        baseUrl: "http://127.0.0.1:3425/v1",
        cwd: "/tmp/demo",
        mcpServers: [{ name: "a" }, { name: "b" }],
      },
      agent: { toolSpecsFor: () => [{}, {}, {}] },
    } as unknown as CommandContext);
    expect(handled).toBe(true);
    const text = stripAnsi(out());
    expect(text).toContain("127.0.0.1:3425");
    expect(text).toContain("ipsa");
    expect(text).toContain("glm");
    expect(text).toContain("/tmp/demo");
    expect(text).toContain("3 tools · 2 MCP");
  });
});

describe("E3 主题分层", () => {
  test("E3 ok 与品牌强调色不是同一 RGB；正文低饱和中性", () => {
    expect(palette.okTeal).not.toEqual(palette.phosphor);
    const [r, g, b] = palette.white;
    expect(Math.max(r, g, b) - Math.min(r, g, b)).toBeLessThan(20);
    const prevNo = process.env["NO_COLOR"];
    const prevForce = process.env["FORCE_COLOR"];
    delete process.env["NO_COLOR"];
    process.env["FORCE_COLOR"] = "1";
    try {
      const [or, og, ob] = palette.okTeal;
      const [pr, pg, pb] = palette.phosphor;
      const [wr, wg, wb] = palette.white;
      expect(c.ok("✓")).not.toBe(c.accent("✓"));
      expect(c.ok("✓")).toContain(`38;2;${or};${og};${ob}`);
      expect(c.accent("✓")).toContain(`38;2;${pr};${pg};${pb}`);
      expect(c.text("正文")).toContain(`38;2;${wr};${wg};${wb}`);
    } finally {
      if (prevNo === undefined) delete process.env["NO_COLOR"];
      else process.env["NO_COLOR"] = prevNo;
      if (prevForce === undefined) delete process.env["FORCE_COLOR"];
      else process.env["FORCE_COLOR"] = prevForce;
    }
  });
});

describe("E4 推理弱头与围栏统一", () => {
  test("E4 推理是 ✦，紧贴 ●，没有 ┌└ 框", () => {
    const { ui, out } = captureConsole();
    ui.beginStream("reasoning");
    ui.writeStream("想了一下", "reasoning");
    ui.endStream("reasoning");
    ui.beginStream("answer");
    ui.writeStream("我会改", "answer");
    const text = stripAnsi(out());
    expect(text).toContain("✦");
    expect(text).not.toContain("┌");
    expect(text).not.toContain("└");
    expect(text).toMatch(/想了一下\n● 我会改/);
  });

  test("E4 流式保留段落空行，围栏与事后渲染同一套", () => {
    const parts: string[] = [];
    const fmt = new StreamFormatter({ colorize: false, width: () => 40, write: (s) => parts.push(s) });
    fmt.write("第一段\n\n第二段\n");
    fmt.finish();
    expect(parts.join("")).toBe("第一段\n\n第二段\n");

    const md = "```ts\nconst a = 1;\n```";
    const post = stripAnsi(renderMarkdown(md, 40));
    const fenceParts: string[] = [];
    const live = new StreamFormatter({ colorize: false, width: () => 40, write: (s) => fenceParts.push(s) });
    live.write(`${md}\n`);
    live.finish();
    const stream = stripAnsi(fenceParts.join(""));
    expect(stream).toContain("── ts ");
    expect(post).toContain("── ts ");
    expect(stream).not.toContain("┌");
    expect(post).not.toContain("┌");
    const rule = "─".repeat(40);
    expect(stream).toContain(rule);
    expect(post).toContain(rule);
    expect(stream).toContain("│ const a = 1;");
    expect(post).toContain("│ const a = 1;");
  });
});

describe("E5 围栏内最低语法色", () => {
  test("E5 关键字、字符串、注释、数字用不同颜色，流式和事后都上色", () => {
    const prevNo = process.env["NO_COLOR"];
    const prevForce = process.env["FORCE_COLOR"];
    delete process.env["NO_COLOR"];
    process.env["FORCE_COLOR"] = "1";
    try {
      const rgb = (t: readonly [number, number, number]) => `38;2;${t[0]};${t[1]};${t[2]}`;
      const line = highlightCodeLine(`const name = "neo" + 1; // note`, "ts");
      expect(line).toContain(rgb(palette.synKw));
      expect(line).toContain(rgb(palette.synStr));
      expect(line).toContain(rgb(palette.synCom));
      expect(line).toContain(rgb(palette.synNum));
      expect(new Set([
        rgb(palette.synKw),
        rgb(palette.synStr),
        rgb(palette.synCom),
        rgb(palette.synNum),
      ]).size).toBe(4);
      const md = "```ts\nconst name = \"neo\";\n```";
      const post = renderMarkdown(md, 40);
      const parts: string[] = [];
      const fmt = new StreamFormatter({ colorize: true, width: () => 40, write: (s) => parts.push(s) });
      fmt.write(`${md}\n`);
      fmt.finish();
      expect(post).toContain(rgb(palette.synKw));
      expect(parts.join("")).toContain(rgb(palette.synKw));
    } finally {
      if (prevNo === undefined) delete process.env["NO_COLOR"];
      else process.env["NO_COLOR"] = prevNo;
      if (prevForce === undefined) delete process.env["FORCE_COLOR"];
      else process.env["FORCE_COLOR"] = prevForce;
    }
  });
});
