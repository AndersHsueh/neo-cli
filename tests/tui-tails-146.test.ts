/**
 * #146 合入后的 TUI 尾巴（TUI-07 / TUI-09 / TUI-11 / select 排队提示）。
 *
 * 状态行显示规范权限名。可见 ask / ask_user 上 Ctrl+C 只拒绝当前卡。
 * 用户可见列表按终端显示列截 prompt / 文案。排队中的 select 画出「等待选择」。
 * 不撤销 #57：ask / select / ask_user / 空输入 ? 仍隐藏自定义状态行。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";

import { handleAutomation } from "../src/automation/handle.ts";
import { SETTINGS_PATH_ENV } from "../src/automation/config.ts";
import {
  formatAutomationList,
  formatAutomationRuns,
} from "../src/automation/command.ts";
import { saveState } from "../src/automation/store.ts";
import type { Automation, AutomationRun, AutomationState } from "../src/automation/types.ts";
import type { Config } from "../src/config.ts";
import { formatDriveState, type DriveState } from "../src/drive.ts";
import { formatLoopStatus, type LoopState } from "../src/loop.ts";
import { formatMonitorJobs } from "../src/monitor.ts";
import { formatTeam, type TeamFile } from "../src/team/store.ts";
import { Composer, type ComposerDeps, type ComposerStatus } from "../src/tui/composer.ts";
import { stripAnsi } from "../src/tui/ansi.ts";
import { renderStatus, statusSegments, type StatusSnapshot } from "../src/tui/status.ts";
import { formatShellJobs, type ShellJobView } from "../src/tools/backgroundShell.ts";
import { displayWidth } from "../src/ui/theme.ts";
import { captureConsole } from "./helpers.ts";

const snap = (over: Partial<StatusSnapshot> = {}): StatusSnapshot => ({
  version: "0.5.4",
  model: "m",
  tier: "balanced",
  mode: "ask",
  ctxUsage: 0.1,
  elapsedMs: 0,
  active: false,
  tokensTotal: 0,
  width: 200,
  ...over,
});

function modeTexts(mode: string): string[] {
  return statusSegments(snap({ mode })).map((s) => s.text);
}

describe("TUI-07 状态行权限模式用规范名", () => {
  test("TUI-07 auto-edit / auto-all 显示规范名，不显示 edit / yolo", () => {
    expect(modeTexts("auto-edit")).toContain("auto-edit");
    expect(modeTexts("auto-edit")).not.toContain("edit");
    expect(modeTexts("auto-edit")).not.toContain("yolo");
    expect(modeTexts("auto-all")).toContain("auto-all");
    expect(modeTexts("auto-all")).not.toContain("yolo");
    expect(modeTexts("yolo")).not.toContain("edit");
    expect(renderStatus(snap({ mode: "ask" }))).toContain("ask");
    expect(renderStatus(snap({ mode: "plan" }))).toContain("plan");
  });

  test("TUI-07 传入 edit / yolo 别名时，状态行仍显示规范名", () => {
    expect(modeTexts("edit")).toContain("auto-edit");
    expect(modeTexts("edit")).not.toContain("edit");
    expect(modeTexts("edit")).not.toContain("yolo");
    expect(modeTexts("yolo")).toContain("auto-all");
    expect(modeTexts("yolo")).not.toContain("yolo");
    expect(modeTexts("YOLO")).toContain("auto-all");
    expect(renderStatus(snap({ mode: "edit" }))).not.toMatch(/(^| · )edit( · |$)/);
    expect(renderStatus(snap({ mode: "yolo" }))).not.toMatch(/(^| · )yolo( · |$)/);
  });
});

interface Harness {
  composer: Composer;
  exits: () => number;
  setNow: (t: number) => void;
  stop: () => void;
}

function makeHarness(overrides: Partial<ComposerDeps> = {}): Harness {
  let now = 1_000_000;
  let exits = 0;
  const stdin = new EventEmitter() as unknown as NodeJS.ReadStream;
  (stdin as unknown as { isTTY: boolean }).isTTY = true;
  (stdin as unknown as { setRawMode: (v: boolean) => void }).setRawMode = () => {};
  (stdin as unknown as { isRaw: boolean }).isRaw = false;
  const status: ComposerStatus = {
    version: "0.5.4",
    model: "m",
    tier: "balanced",
    mode: "ask",
    branch: "main",
    ctxUsage: 0.1,
    elapsedMs: 0,
    active: false,
    tokensTotal: 0,
  };
  const deps: ComposerDeps = {
    stdin,
    stdout: { write: () => {}, columns: 100, rows: 24 },
    columns: () => 100,
    rows: () => 24,
    getStatus: () => status,
    getTitle: () => "neo · test",
    commands: [],
    files: () => [],
    onSubmit: () => {},
    onExit: () => {
      exits += 1;
    },
    onCancelTurn: () => "已取消",
    now: () => now,
    ...overrides,
  };
  const composer = new Composer(deps);
  composer.start();
  return {
    composer,
    exits: () => exits,
    setNow: (t: number) => {
      now = t;
    },
    stop: () => composer.stop(),
  };
}

function frame(h: Harness): string {
  return h.composer.compose().rows.join("\n");
}

function ctrlC(h: Harness): void {
  h.composer.handleKey(undefined, { name: "c", ctrl: true });
}

function key(h: Harness, name: string, extra: { ch?: string; sequence?: string } = {}): void {
  h.composer.handleKey(extra.ch, { name, ...extra });
}

describe("TUI-11 可见审批上 Ctrl+C 只拒绝当前卡", () => {
  test("TUI-11 可见 ask 上 Ctrl+C：当前卡空串，不武装；下一张弹出；再按也不退出", async () => {
    const h = makeHarness();
    try {
      h.composer.setBusy(true);
      const first = h.composer.ask("允许写入甲？");
      const second = h.composer.ask("允许写入乙？");
      ctrlC(h);
      expect(await first).toBe("");
      expect(h.composer.armedExit).toBe(false);
      expect(h.exits()).toBe(0);
      expect(frame(h)).not.toContain("再按 Ctrl+C 退出");
      expect(frame(h)).toContain("允许写入乙");
      expect(frame(h)).not.toContain("允许写入甲");
      h.setNow(1_000_500);
      ctrlC(h);
      expect(await second).toBe("");
      expect(h.composer.armedExit).toBe(false);
      expect(h.exits()).toBe(0);
      expect(h.composer.mode).toBe("normal");
    } finally {
      h.stop();
    }
  });

  test("TUI-11 审批上的 Ctrl+C 不武装后，普通输入上的 Ctrl+C 仍能退出", () => {
    const h = makeHarness();
    try {
      const asked = h.composer.ask("允许？");
      ctrlC(h);
      void asked;
      expect(h.composer.armedExit).toBe(false);
      h.setNow(1_001_000);
      ctrlC(h);
      expect(h.composer.armedExit).toBe(true);
      expect(h.exits()).toBe(0);
      expect(frame(h)).toContain("再按 Ctrl+C 退出");
      h.setNow(1_001_500);
      ctrlC(h);
      expect(h.exits()).toBe(1);
    } finally {
      h.stop();
    }
  });

  test("TUI-11 可见 ask_user 上 Ctrl+C：canceled，不武装", async () => {
    const h = makeHarness();
    try {
      const user = h.composer.askUser({ question: "继续吗？", options: [{ label: "是" }] });
      expect(h.composer.mode).toBe("ask_user");
      ctrlC(h);
      expect(await user).toEqual({ status: "canceled" });
      expect(h.composer.armedExit).toBe(false);
      expect(h.exits()).toBe(0);
      expect(frame(h)).not.toContain("再按 Ctrl+C 退出");
    } finally {
      h.stop();
    }
  });

  test("TUI-11 自定义输入态 Ctrl+C：canceled，不武装", async () => {
    const h = makeHarness();
    try {
      const user = h.composer.askUser({ question: "项目名？", allowCustom: true });
      expect(frame(h)).toContain("自定义回答");
      h.composer.handleKey("威", { ch: "威", name: "威" });
      ctrlC(h);
      expect(await user).toEqual({ status: "canceled" });
      expect(h.composer.armedExit).toBe(false);
      expect(h.exits()).toBe(0);
    } finally {
      h.stop();
    }
  });

  test("TUI-11 Esc 仍只取消当前 ask，不武装", async () => {
    const h = makeHarness();
    try {
      const asked = h.composer.ask("允许？");
      key(h, "escape");
      expect(await asked).toBe("");
      expect(h.composer.armedExit).toBe(false);
      expect(h.exits()).toBe(0);
    } finally {
      h.stop();
    }
  });

  test("TUI-11 select 的 Ctrl+C 仍只取消，不武装", async () => {
    const h = makeHarness();
    try {
      const chosen = h.composer.choose("选一个", [{ label: "甲", value: "a" }]);
      expect(h.composer.mode).toBe("select");
      ctrlC(h);
      expect(await chosen).toBeNull();
      expect(h.composer.armedExit).toBe(false);
      expect(h.exits()).toBe(0);
    } finally {
      h.stop();
    }
  });

  test("TUI-11 askUser 在 askQueue 非空时仍立刻 canceled", async () => {
    const h = makeHarness();
    try {
      const first = h.composer.ask("第一张？");
      const second = h.composer.ask("第二张？");
      expect(h.composer.askQueue.length).toBe(1);
      const user = h.composer.askUser({ question: "项目名？", options: [{ label: "是" }] });
      expect(await user).toEqual({ status: "canceled" });
      expect(h.composer.mode).toBe("ask");
      expect(frame(h)).toContain("第一张");
      expect(h.composer.askUserState).toBeNull();
      key(h, "escape");
      expect(await first).toBe("");
      key(h, "escape");
      expect(await second).toBe("");
    } finally {
      h.stop();
    }
  });

  test("TUI-11 askUser 在 selectQueue 非空时仍立刻 canceled", async () => {
    const h = makeHarness();
    try {
      h.composer.selectQueue.push(() => {});
      const user = h.composer.askUser({ question: "项目名？", options: [{ label: "是" }] });
      expect(await user).toEqual({ status: "canceled" });
      expect(h.composer.mode).toBe("normal");
      expect(h.composer.askUserState).toBeNull();
      expect(h.composer.selectQueue.length).toBe(1);
    } finally {
      h.stop();
    }
  });

  test("TUI-11 已有排队的 choose 时再来的 ask 排队，不盖住", async () => {
    const h = makeHarness();
    try {
      h.composer.selectQueue.push(() => {
        void h.composer.beginChoose("请选择", [{ label: "甲", value: "a" }]);
      });
      const asked = h.composer.ask("允许写入？");
      expect(h.composer.mode).toBe("select");
      expect(frame(h)).toContain("请选择");
      expect(frame(h)).not.toContain("允许写入");
      expect(h.composer.askQueue.length).toBe(1);
      expect(frame(h)).toContain("等待审批 · 1");
      let settled = false;
      void asked.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await Promise.resolve();
      expect(settled).toBe(false);
      key(h, "escape");
      expect(h.composer.mode).toBe("ask");
      expect(frame(h)).toContain("允许写入");
      key(h, "escape");
      expect(await asked).toBe("");
    } finally {
      h.stop();
    }
  });
});

describe("排队中的 select 要有等待选择提示", () => {
  test("TUI selectQueue 非空时画出等待选择 · N，当前可见的 select 不计入", async () => {
    const h = makeHarness({
      getCustomStatusRows: () => ["CUSTOM-SL-HIDE"],
    });
    try {
      const asked = h.composer.ask("允许写入？");
      const first = h.composer.choose("选一", [{ label: "甲", value: "a" }]);
      const second = h.composer.choose("选二", [{ label: "乙", value: "b" }]);
      expect(h.composer.mode).toBe("ask");
      expect(frame(h)).toContain("等待选择 · 2");
      expect(frame(h)).not.toContain("选一");
      expect(frame(h)).not.toContain("选二");
      expect(frame(h)).not.toContain("CUSTOM-SL-HIDE");
      h.composer.handleKey("y", { ch: "y", name: "y" });
      key(h, "return", { sequence: "\r" });
      expect(await asked).toBe("y");
      expect(h.composer.mode).toBe("select");
      expect(frame(h)).toContain("选一");
      expect(frame(h)).toContain("等待选择 · 1");
      expect(frame(h)).not.toContain("等待选择 · 2");
      expect(frame(h)).not.toContain("选二");
      expect(frame(h)).not.toContain("CUSTOM-SL-HIDE");
      key(h, "return", { sequence: "\r" });
      expect(await first).toBe("a");
      expect(h.composer.mode).toBe("select");
      expect(frame(h)).toContain("选二");
      expect(frame(h)).not.toContain("等待选择");
      key(h, "return", { sequence: "\r" });
      expect(await second).toBe("b");
      expect(frame(h)).toContain("CUSTOM-SL-HIDE");
    } finally {
      h.stop();
    }
  });
});

function automation(prompt: string): Automation {
  return {
    id: "a1",
    name: "晨",
    schedule: { kind: "interval", intervalMs: 3_600_000 },
    prompt,
    cwd: "/tmp",
    enabled: true,
    createdAt: 0,
    nextRunAt: 0,
  };
}

function stateOf(prompt: string): AutomationState {
  return { version: 1, automations: [automation(prompt)], runs: [] };
}

describe("TUI-09 用户可见列表按显示列截断", () => {
  test("TUI-09 /automation 列表宽屏保留超过 50 列的英文，窄屏按列切中文", () => {
    const ascii = "a".repeat(70);
    const wide = formatAutomationList(stateOf(ascii), 0, 160);
    expect(wide[0]).toContain(ascii);
    expect(wide[0]).not.toContain("…");

    const cjk = "中".repeat(30);
    const prefix = "● a1  晨 · 每 1 小时 · 0s 后 · ";
    const width = displayWidth(prefix) + 10;
    const line = formatAutomationList(stateOf(cjk), 0, width)[0]!;
    expect(line.startsWith("● a1")).toBe(true);
    expect(line).toContain("…");
    expect(line).not.toContain(cjk);
    expect(line).not.toContain("中".repeat(20));
    expect(displayWidth(line)).toBeLessThanOrEqual(width);
  });

  test("TUI-09 /automation runs 的输出与错误按显示列截断，含 CJK", () => {
    const at = new Date(1_000).toLocaleString();
    const prefix = `✖ ${at}  a1  exit=2  `;
    const width = displayWidth(prefix) + 16;
    const cjk = "错".repeat(40);
    const run: AutomationRun = {
      id: "r",
      automationId: "a1",
      startedAt: 1_000,
      finishedAt: 2_000,
      status: "error",
      exitCode: 2,
      output: "ok",
      error: cjk,
    };
    const line = formatAutomationRuns([run], width)[0]!;
    expect(line).toContain("…");
    expect(line).not.toContain(cjk);
    expect(line).not.toContain("错".repeat(20));
    expect(displayWidth(line)).toBeLessThanOrEqual(width);

    const outRun: AutomationRun = {
      ...run,
      status: "ok",
      exitCode: 0,
      error: "",
      output: `头一行\n${"出".repeat(40)}`,
    };
    const outPrefix = `✓ ${at}  a1  exit=0  `;
    const outWidth = displayWidth(outPrefix) + 12;
    const outLine = formatAutomationRuns([outRun], outWidth)[0]!;
    expect(outLine).toContain("…");
    expect(outLine).not.toContain("出".repeat(40));
    expect(outLine).not.toContain("头一行");
    expect(displayWidth(outLine)).toBeLessThanOrEqual(outWidth);
  });

  test("TUI-09 /ps、/monitor、/loop、/drive、/team 同样按显示列切文案", () => {
    const job: ShellJobView = {
      id: "sh-1",
      command: "令".repeat(40),
      cwd: "/tmp",
      status: "running",
      exitCode: null,
      elapsedMs: 1000,
      promoted: false,
      out: "",
      err: "",
    };
    const psPrefix = "  sh-1  运行中  1s  ";
    const psWidth = displayWidth(psPrefix) + 10;
    const ps = formatShellJobs([job], psWidth).find((l) => l.includes("sh-1"))!;
    expect(ps).toContain("…");
    expect(ps).not.toContain("令".repeat(20));
    expect(displayWidth(ps)).toBeLessThanOrEqual(psWidth);

    const monPrefix = "  mon-1  运行中  剩余 1m  已回流 0 条  ";
    const monWidth = displayWidth(monPrefix) + 10;
    const mon = formatMonitorJobs(
      [
        {
          id: "mon-1",
          status: "running",
          remainingMs: 60_000,
          flushedCount: 0,
          command: "监".repeat(40),
          description: "监".repeat(40),
        },
      ],
      0,
      monWidth,
    ).find((l) => l.includes("mon-1"))!;
    expect(mon).toContain("…");
    expect(mon).not.toContain("监".repeat(20));
    expect(displayWidth(mon)).toBeLessThanOrEqual(monWidth);

    const loop: LoopState = {
      spec: { mode: "interval", intervalMs: 60_000, prompt: "环".repeat(40) },
      startedAt: 0,
      runs: 0,
      skipped: 0,
      nextAt: 60_000,
    };
    const loopWidth = displayWidth("提示：") + 16;
    const loopLine = formatLoopStatus(loop, 0, loopWidth).find((l) => l.startsWith("提示："))!;
    expect(loopLine).toContain("…");
    expect(loopLine).not.toContain("环".repeat(12));
    expect(displayWidth(loopLine)).toBeLessThanOrEqual(loopWidth);

    const checkPrefix = "最近一次检查：exit 1 · ";
    const driveWidth = displayWidth(checkPrefix) + 10;
    const drive = formatDriveState(driveState("驱".repeat(40), "检".repeat(40)), driveWidth);
    const promptLine = drive.find((l) => l.startsWith("提示："))!;
    expect(promptLine).toContain("…");
    expect(promptLine).not.toContain("驱".repeat(20));
    expect(displayWidth(promptLine)).toBeLessThanOrEqual(driveWidth);
    const check = drive.find((l) => l.startsWith("最近一次检查："))!;
    expect(check).toContain("…");
    expect(check).not.toContain("检".repeat(20));
    expect(displayWidth(check)).toBeLessThanOrEqual(driveWidth);

    const teamWidth = displayWidth("    任务：") + 16;
    const team = formatTeam(teamFile("任".repeat(40)), teamWidth);
    const taskLine = team.split("\n").find((l) => l.includes("任务："))!;
    expect(taskLine).toContain("…");
    expect(taskLine).not.toContain("任".repeat(12));
    expect(displayWidth(taskLine)).toBeLessThanOrEqual(teamWidth);
  });
});

function driveState(prompt: string, output: string): DriveState {
  return {
    spec: { check: "bun test", prompt, maxRounds: 3 },
    status: "running",
    rounds: 1,
    idleRounds: 0,
    lastCheck: { ok: false, code: 1, output },
    startedAt: 0,
    reason: null,
    source: null,
    lastJudge: null,
    judgeFailures: 0,
    lastJudgeNote: null,
  };
}

function teamFile(assignment: string): TeamFile {
  return {
    version: 1,
    id: "t",
    leadSession: "lead",
    createdAt: "2026-12-05T00:00:00.000Z",
    updatedAt: "2026-12-05T00:00:00.000Z",
    members: [
      {
        session: "s",
        name: "Ada",
        role: "researcher",
        assignment,
        status: "working",
        spawnedAt: "2026-12-05T00:00:00.000Z",
      },
    ],
    tasks: [],
  };
}

describe("TUI-09 /automation 命令把终端宽度传进列表", () => {
  let dir = "";
  const prevDir = process.env.NEO_AUTOMATIONS_DIR;
  const prevSettings = process.env[SETTINGS_PATH_ENV];

  afterEach(() => {
    if (prevDir === undefined) delete process.env.NEO_AUTOMATIONS_DIR;
    else process.env.NEO_AUTOMATIONS_DIR = prevDir;
    if (prevSettings === undefined) delete process.env[SETTINGS_PATH_ENV];
    else process.env[SETTINGS_PATH_ENV] = prevSettings;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("TUI-09 列表与 runs 跟随 ui 列宽，中文不按码元撑出终端", async () => {
    dir = mkdtempSync(join(tmpdir(), "neo-tui09-auto-"));
    process.env.NEO_AUTOMATIONS_DIR = dir;
    process.env[SETTINGS_PATH_ENV] = join(dir, "missing-settings.json");
    const cjk = "中".repeat(40);
    const run: AutomationRun = {
      id: "r",
      automationId: "a1",
      startedAt: 1_000,
      finishedAt: 2_000,
      status: "error",
      exitCode: 1,
      output: "",
      error: "错".repeat(40),
    };
    saveState(dir, { version: 1, automations: [automation(cjk)], runs: [run] });
    writeFileSync(join(dir, "missing-settings.json"), "{}\n");

    const listed = captureConsole({ columns: 36, stdoutIsTTY: false });
    await handleAutomation("", listed.ui, { cwd: dir } as Config);
    const listLine = stripAnsi(listed.out())
      .split("\n")
      .find((l) => l.includes("a1"));
    expect(listLine).toBeDefined();
    expect(listLine).toContain("…");
    expect(listLine).not.toContain("中".repeat(20));
    expect(displayWidth(listLine!)).toBeLessThanOrEqual(36);

    const runs = captureConsole({ columns: 64, stdoutIsTTY: false });
    await handleAutomation("runs", runs.ui, { cwd: dir } as Config);
    const runLine = stripAnsi(runs.out())
      .split("\n")
      .find((l) => l.includes("a1") && l.includes("exit="));
    expect(runLine).toBeDefined();
    expect(runLine).toContain("…");
    expect(runLine).not.toContain("错".repeat(20));
    expect(displayWidth(runLine!)).toBeLessThanOrEqual(64);
  });
});
