/**
 * tier 视觉语义：深思鸢尾紫（解耦报错红）/ 平衡品牌主色 / 快速青蓝 / 默认中性次级。
 *
 * 颜色断言只对纯 helper 做，不比对整屏 ANSI，避免 PTY 渲染差异导致脆弱。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { c, palette, setTheme, tierRgb } from "../src/ui/theme.ts";
import { renderStatus, statusSegments, type StatusSnapshot } from "../src/tui/status.ts";
import { Console } from "../src/ui/console.ts";
import { toolLineSegments, toolLineText } from "../src/ui/toolLine.ts";
import { sleep } from "./helpers.ts";

const rgbStr = (t: readonly [number, number, number]): string => `38;2;${t[0]};${t[1]};${t[2]}`;

const OLD_FORCE = process.env["FORCE_COLOR"];
const OLD_NO = process.env["NO_COLOR"];

beforeAll(() => {
  setTheme("carbon");
  process.env["FORCE_COLOR"] = "1";
  delete process.env["NO_COLOR"];
});

afterAll(() => {
  setTheme("carbon");
  if (OLD_FORCE === undefined) delete process.env["FORCE_COLOR"];
  else process.env["FORCE_COLOR"] = OLD_FORCE;
  if (OLD_NO === undefined) delete process.env["NO_COLOR"];
  else process.env["NO_COLOR"] = OLD_NO;
});

const snap = (tier: string): StatusSnapshot => ({
  version: "0.4.54",
  model: "deepseek-flash",
  tier,
  mode: "ask",
  branch: "main",
  ctxUsage: 0.42,
  elapsedMs: 42_000,
  active: true,
  tokensTotal: 12_300,
  width: 120,
});

describe("tier 色板", () => {
  test("三档 + default 映射唯一，deep_reasoning 与报错红解耦", () => {
    expect(tierRgb("deep_reasoning")).toEqual(palette.tierDeep);
    expect(tierRgb("deep_reasoning")).not.toEqual(palette.red);
    expect(tierRgb("balanced")).toEqual(palette.phosphor);
    expect(tierRgb("fast")).toEqual(palette.tierFast);
    expect(tierRgb("default")).toEqual(palette.tierDefault);
    // 未知档位回退品牌主色，不出现无色
    expect(tierRgb("wat")).toEqual(palette.phosphor);
  });

  test("c.tier 输出对应 RGB（FORCE_COLOR）", () => {
    expect(c.tier("deep_reasoning", "⚡")).toContain(rgbStr(palette.tierDeep));
    expect(c.tier("balanced", "⚡")).toContain(rgbStr(palette.phosphor));
    expect(c.tier("fast", "⚡")).toContain(rgbStr(palette.tierFast));
    expect(c.tier("default", "⚡")).toContain(rgbStr(palette.tierDefault));
  });
});

describe("状态条 tier 角色", () => {
  test("tier 字段用独立角色，painter 能按档位着色", () => {
    const segs = statusSegments(snap("fast"));
    expect(segs.find((s) => s.text === "fast")?.role).toBe("tier");
    const painted = renderStatus(snap("fast"), (role, text) =>
      role === "tier" ? `<tier>${text}` : text,
    );
    expect(painted).toContain("<tier>fast");
  });
});

describe("工作图标与流式前缀", () => {
  test("回答前缀 ● 使用当前 tier 色", () => {
    const chunks: string[] = [];
    const ui = new Console(true, false, {
      stdoutIsTTY: true,
      stdinIsTTY: false,
      getTier: () => "fast",
      write: (s) => chunks.push(s),
    });
    ui.beginStream("answer");
    const out = chunks.join("");
    expect(out).toContain("●");
    expect(out).toContain(rgbStr(palette.tierFast));
    ui.endStream("answer");
  });

  test("spinner 带 ⚡ 且按当前 tier 着色", async () => {
    const chunks: string[] = [];
    const ui = new Console(true, false, {
      stdoutIsTTY: true,
      stdinIsTTY: false,
      getTier: () => "fast",
      write: (s) => chunks.push(s),
    });
    ui.startSpinner("连接中…");
    await sleep(120);
    ui.stopSpinner();
    const out = chunks.join("");
    expect(out).toContain("⚡");
    expect(out).toContain(rgbStr(palette.tierFast));
    expect(out).toContain("连接中");
  });

  test("工具行按语义前缀渲染，未知工具与运行尾标随当前 tier 着色", () => {
    const readSeg = toolLineSegments({ name: "read_file", args: "a.txt", width: 80, dots: 0 });
    const readLine = toolLineText(readSeg, c.dim(".."), "fast");
    expect(readLine).toContain("◇");
    expect(readLine).toContain(rgbStr(palette.cyan));

    const customSeg = toolLineSegments({ name: "custom_tool", args: "x", width: 80, dots: 0 });
    const fast = toolLineText(customSeg, c.dim(".."), "fast");
    expect(fast).toContain("⚡");
    expect(fast).toContain(rgbStr(palette.tierFast));
    const deep = toolLineText(customSeg, c.dim(".."), "deep_reasoning");
    expect(deep).toContain(rgbStr(palette.tierDeep));
  });
});
