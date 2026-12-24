/**
 * issue #181：回合进行中的斜杠命令分档。
 *
 * 口径（Anders 2026-12-24）：
 *  - /resume、/clear、/new(=clear) → 立即中断当前回合并生效
 *  - 写 settings / 带选择器 → 排到回合末尾
 *  - 只读查看（/status /cost /tasks 列表等）→ 立即执行且不打断
 *  - /compact /rewind → 排到末尾
 *  - 同名命令按参数形态分类（如 /tier 无参查看但开选择器 → defer；有参写 settings → defer）
 */
import { describe, expect, test } from "bun:test";
import { classifyMidTurnSlash } from "../src/cli/midTurnSlash.ts";

describe("#181 classifyMidTurnSlash", () => {
  test("interrupt：/resume /clear /new（含参数形态）", () => {
    expect(classifyMidTurnSlash("/resume")).toBe("interrupt");
    expect(classifyMidTurnSlash("/resume last")).toBe("interrupt");
    expect(classifyMidTurnSlash("/resume 20261224-abc")).toBe("interrupt");
    expect(classifyMidTurnSlash("/clear")).toBe("interrupt");
    expect(classifyMidTurnSlash("/new")).toBe("interrupt");
    expect(classifyMidTurnSlash("  /CLEAR  ")).toBe("interrupt");
  });

  test("immediate：只读查看类", () => {
    for (const line of [
      "/status",
      "/cost",
      "/context",
      "/help",
      "/?",
      "/sessions",
      "/tasks",
      "/peers",
      "/tools",
      "/mcp",
      "/hooks",
      "/why",
      "/todos",
      "/last",
      "/last 3",
      "/checkpoints",
      "/history",
      "/env",
      "/doctor",
      "/checkup",
      "/skills",
      "/agents",
      "/ps",
      "/model", // 无参查看；有选择器时由下方 defer 覆盖？见下
    ]) {
      // /model 无参在 TTY 会开选择器 → 合同：带选择器排到末尾
      if (line === "/model") continue;
      expect(classifyMidTurnSlash(line)).toBe("immediate");
    }
  });

  test("immediate：/tier /provider 无参在非选择器语义下仍 defer（TTY 会开选择器）", () => {
    // 合同：带选择器的命令排到回合末尾。这些无参命令在 TTY 会开选择器。
    expect(classifyMidTurnSlash("/tier")).toBe("defer");
    expect(classifyMidTurnSlash("/provider")).toBe("defer");
    expect(classifyMidTurnSlash("/model")).toBe("defer");
    expect(classifyMidTurnSlash("/theme")).toBe("defer");
    expect(classifyMidTurnSlash("/output-style")).toBe("defer");
  });

  test("defer：写 settings、改上下文、破坏性或未点名命令", () => {
    for (const line of [
      "/tier fast",
      "/provider foo",
      "/model gpt-x",
      "/theme carbon",
      "/auto off",
      "/compact",
      "/compact --from last",
      "/rewind",
      "/rewind last",
      "/mode plan",
      "/remember something",
      "/goal x",
      "/rename x",
      "/cd /tmp",
      "/fork",
      "/tasks cancel",
      "/tasks cancel abc",
      "/ps kill all",
      "/unknown-cmd",
    ]) {
      expect(classifyMidTurnSlash(line)).toBe("defer");
    }
  });

  test("非斜杠行不分类（调用方不应拿来问）", () => {
    expect(classifyMidTurnSlash("hello")).toBe("defer");
    expect(classifyMidTurnSlash("!")).toBe("defer");
  });
});

describe("#181 复核：/plugin 按子命令分类，/export 会写文件", () => {
  test("/plugin 无参、list、info 是只读查看 → immediate", () => {
    expect(classifyMidTurnSlash("/plugin")).toBe("immediate");
    expect(classifyMidTurnSlash("/plugin list")).toBe("immediate");
    expect(classifyMidTurnSlash("/plugin info demo")).toBe("immediate");
    expect(classifyMidTurnSlash("  /PLUGIN   List ")).toBe("immediate");
    expect(classifyMidTurnSlash("/Plugin INFO demo")).toBe("immediate");
  });

  test("/plugin install/enable/disable/update/remove 会改插件状态 → defer", () => {
    for (const line of [
      "/plugin install https://example.com/p.git",
      "/plugin enable demo",
      "/plugin disable demo",
      "/plugin update demo",
      "/plugin remove demo",
      "/plugin INSTALL demo",
      "/plugin Remove demo",
    ]) {
      expect(classifyMidTurnSlash(line)).toBe("defer");
    }
  });

  test("/plugin 其他非只读或未知子命令 → defer", () => {
    expect(classifyMidTurnSlash("/plugin upgrade demo")).toBe("defer");
    expect(classifyMidTurnSlash("/plugin foo")).toBe("defer");
  });

  test("/export 会在 .neo/exports 写 markdown → defer", () => {
    expect(classifyMidTurnSlash("/export")).toBe("defer");
    expect(classifyMidTurnSlash("/export some-id")).toBe("defer");
  });

  test("其余分档不变：/resume /clear /new 仍 interrupt，只读查看仍 immediate", () => {
    expect(classifyMidTurnSlash("/resume")).toBe("interrupt");
    expect(classifyMidTurnSlash("/clear")).toBe("interrupt");
    expect(classifyMidTurnSlash("/new")).toBe("interrupt");
    for (const line of ["/status", "/tasks", "/cost", "/mcp", "/hooks", "/skills"]) {
      expect(classifyMidTurnSlash(line)).toBe("immediate");
    }
    for (const line of ["/compact", "/rewind", "/model"]) {
      expect(classifyMidTurnSlash(line)).toBe("defer");
    }
  });
});
