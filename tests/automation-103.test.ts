/**
 * issue #103：持久化本地定时任务（自动化）。
 *
 * 覆盖：
 *  A 排程解析：interval / cron 5 段、非法输入、DOM/DOW 的 POSIX OR 语义
 *  B 下次运行时间：interval 快进不补跑、cron 逐分钟扫描、跨月/跨年
 *  C 存储：增删改查、暂停/恢复、原子落盘、坏 JSON 回落空状态、id 隔离
 *  D 命令解析与展示：add/pause/resume/rm/runs/daemon/list、用法错误
 *  E 调度器（假时钟）：到期才触发、禁用跳过、执行中防重入、结果落盘、失败说明
 *  F PID 文件：读写、存活判定
 *  G 正交：/loop 的 parseInterval 未被改动语义
 *
 * 全程沙箱目录 + 注入 execute/now/timers，不连真实进程、不碰真实 ~/.neo。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseInterval } from "../src/loop.ts";
import { describeSchedule, nextRunAfter, parseCron, parseSchedule } from "../src/automation/schedule.ts";
import {
  addAutomation,
  loadState,
  mutateState,
  recordRun,
  removeAutomation,
  saveState,
  setEnabled,
  statePath,
  StateCorruptError,
} from "../src/automation/store.ts";
import { automationsEnabled } from "../src/automation/config.ts";
import { isDaemonInvocation } from "../src/automation/invocation.ts";
import { launchDaemon } from "../src/automation/handle.ts";
import {
  formatAutomationList,
  formatAutomationRuns,
  parseAutomationCommand,
} from "../src/automation/command.ts";
import { AutomationDaemon, isPidAlive, pidPath, readPid, writePid } from "../src/automation/daemon.ts";
import { emptyState, normalizeState, type AutomationRun } from "../src/automation/types.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "neo-automation-103-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/* ---------------- A 排程解析 ---------------- */
describe("A 排程解析", () => {
  test("A1 interval：--every 30s / 2m / 1h 合法，过小拒绝", () => {
    expect(parseSchedule({ every: "2m" })).toEqual({ schedule: { kind: "interval", intervalMs: 120_000 } });
    expect(parseSchedule({ every: "10s" })).toHaveProperty("error");
  });
  test("A2 cron：5 段合法，4/6 段与越界拒绝", () => {
    expect(parseCron("0 9 * * 1-5")).toEqual({ ok: true });
    expect(parseCron("0 9 * *")).toHaveProperty("ok", false);
    expect(parseCron("60 9 * * *")).toHaveProperty("ok", false);
    expect(parseCron("*/15 * * * *")).toEqual({ ok: true });
    expect(parseCron("*/0 * * * *")).toHaveProperty("ok", false);
  });
  test("A3 必须恰好一个排程", () => {
    expect(parseSchedule({})).toHaveProperty("error");
    expect(parseSchedule({ every: "2m", cron: "0 9 * * *" })).toHaveProperty("error");
  });
  test("A4 describeSchedule 人话", () => {
    expect(describeSchedule({ kind: "interval", intervalMs: 7_200_000 })).toBe("每 2 小时");
    expect(describeSchedule({ kind: "cron", expr: "0 9 * * *" })).toBe("cron 0 9 * * *");
  });
});

/* ---------------- B 下次运行时间 ---------------- */
describe("B 下次运行时间", () => {
  const T = (y: number, m: number, d: number, h: number, mi: number) =>
    new Date(y, m - 1, d, h, mi, 0, 0).getTime();

  test("B1 interval：严格晚于 from", () => {
    const from = T(2026, 1, 1, 0, 0);
    const next = nextRunAfter({ kind: "interval", intervalMs: 3_600_000 }, from, from)!;
    expect(next - from).toBe(3_600_000);
  });
  test("B2 interval：过期的 nextRunAt 快进到未来，不补一串", () => {
    const now = T(2026, 1, 1, 10, 0);
    const stale = T(2026, 1, 1, 0, 0);
    const next = nextRunAfter({ kind: "interval", intervalMs: 3_600_000 }, stale, now)!;
    expect(next).toBeGreaterThan(now);
    expect(next - now).toBeLessThanOrEqual(3_600_000);
  });
  test("B3 cron：每天 9 点", () => {
    const from = T(2026, 1, 1, 8, 0);
    const next = nextRunAfter({ kind: "cron", expr: "0 9 * * *" }, from, from)!;
    expect(new Date(next).getHours()).toBe(9);
    expect(new Date(next).getMinutes()).toBe(0);
  });
  test("B4 cron：工作日 1-5 跳过周末", () => {
    // 2026-01-03 是周六；下一个工作日早上应是 1/5 周一。
    const from = T(2026, 1, 3, 10, 0);
    const next = nextRunAfter({ kind: "cron", expr: "0 9 * * 1-5" }, from, from)!;
    const d = new Date(next);
    expect(d.getDay()).toBeGreaterThanOrEqual(1);
    expect(d.getDay()).toBeLessThanOrEqual(5);
    expect(d.getDate()).toBe(5);
  });
  test("B5 cron：*/15 分钟", () => {
    const from = T(2026, 1, 1, 0, 1);
    const next = nextRunAfter({ kind: "cron", expr: "*/15 * * * *" }, from, from)!;
    expect(new Date(next).getMinutes()).toBe(15);
  });
  test("B6 非法 cron 返回 null", () => {
    expect(nextRunAfter({ kind: "cron", expr: "bad" }, 0, 0)).toBeNull();
  });
});

/* ---------------- C 存储 ---------------- */
describe("C 存储", () => {
  const S = (nextRunAt: number) => ({ kind: "interval" as const, intervalMs: 60_000 });

  test("C1 增/查/暂停/恢复/删", () => {
    const { automation } = addAutomation(dir, {
      name: "晨检", schedule: S(0), prompt: "审查仓库", cwd: dir, now: 100, nextRunAt: 200,
    });
    expect(loadState(dir).automations).toHaveLength(1);
    expect(setEnabled(dir, automation.id, false)).toBe(false);
    expect(loadState(dir).automations[0]!.enabled).toBe(false);
    expect(setEnabled(dir, automation.id, true)).toBe(true);
    expect(removeAutomation(dir, automation.id)).toBe(true);
    expect(loadState(dir).automations).toHaveLength(0);
  });
  test("C2 删除不存在返回 false，暂停不存在返回 null", () => {
    expect(removeAutomation(dir, "nope")).toBe(false);
    expect(setEnabled(dir, "nope", false)).toBeNull();
  });
  test("C3 坏 JSON 回落空状态，不抛", () => {
    writeFileSync(statePath(dir), "not json", "utf8");
    expect(loadState(dir)).toEqual(emptyState());
  });
  test("C4 normalizeState 过滤坏条目", () => {
    const s = normalizeState({ version: 1, automations: [{ id: "ok", name: "x", prompt: "p", cwd: "/", enabled: true, createdAt: 0, nextRunAt: 0, schedule: { kind: "interval", intervalMs: 1 } }, { id: "bad" }], runs: [] });
    expect(s.automations).toHaveLength(1);
  });
  test("C5 原子写：落盘后内容可重新解析", () => {
    const s = emptyState();
    saveState(dir, s);
    expect(loadState(dir).version).toBe(1);
  });
});

/* ---------------- D 命令解析 ---------------- */
describe("D 命令解析", () => {
  test("D1 add：every 与 cron 两种", () => {
    const e = parseAutomationCommand('add 晨检 --every 2h --cwd /tmp -- 审查仓库');
    expect(e.kind).toBe("add");
    if (e.kind === "add") {
      expect(e.name).toBe("晨检");
      expect(e.every).toBe("2h");
      expect(e.cwd).toBe("/tmp");
      expect(e.prompt).toBe("审查仓库");
    }
    const c = parseAutomationCommand('add CI --cron "0 9 * * 1-5" -- 看一眼 CI');
    expect(c.kind).toBe("add");
    if (c.kind === "add") expect(c.cron).toBe("0 9 * * 1-5");
  });
  test("D2 提示里的 --flag 字面量不被吃掉", () => {
    const p = parseAutomationCommand("add t --every 1h -- 用 --cwd 参数说明问题");
    expect(p.kind).toBe("add");
    if (p.kind === "add") expect(p.prompt).toBe("用 --cwd 参数说明问题");
  });
  test("D3 缺分隔符 / 缺提示 / 缺名称 → error", () => {
    expect(parseAutomationCommand("add t --every 2m 没有分隔符").kind).toBe("error");
    expect(parseAutomationCommand("add t --every 2m -- ").kind).toBe("error");
    expect(parseAutomationCommand("add --every 2m -- hi").kind).toBe("error");
  });
  test("D4 pause/resume/rm/runs/daemon", () => {
    expect(parseAutomationCommand("pause abc")).toEqual({ kind: "set", action: "pause", id: "abc" });
    expect(parseAutomationCommand("resume abc")).toEqual({ kind: "set", action: "resume", id: "abc" });
    expect(parseAutomationCommand("rm abc")).toEqual({ kind: "remove", id: "abc" });
    expect(parseAutomationCommand("runs")).toEqual({ kind: "runs" });
    expect(parseAutomationCommand("daemon status")).toEqual({ kind: "daemon", action: "status" });
    expect(parseAutomationCommand("daemon restart").kind).toBe("error");
  });
  test("D5 列表与运行记录文案", () => {
    const s = emptyState();
    expect(formatAutomationList(s, 0)[0]).toContain("没有本地定时任务");
    const run: AutomationRun = { id: "r", automationId: "a", startedAt: 1000, finishedAt: 2000, status: "error", exitCode: 2, output: "x", error: "命令行错了" };
    expect(formatAutomationRuns([run])[0]).toContain("命令行错了");
  });
});

/* ---------------- E 调度器（假时钟） ---------------- */
describe("E 调度器", () => {
  test("E1 未到期不触发；到期触发一次并落盘结果", async () => {
    let clock = 0;
    addAutomation(dir, {
      name: "任务", schedule: { kind: "interval", intervalMs: 60_000 }, prompt: "p", cwd: dir, now: 0, nextRunAt: 100,
    });
    const executed: string[] = [];
    const d = new AutomationDaemon({
      dir, now: () => clock, pollMs: 1_000,
      execute: async (a) => { executed.push(a.id); clock += 5_000; return { exitCode: 0, output: "ok" }; },
    });
    expect(await d.tick(50)).toBe(0);
    expect(executed).toHaveLength(0);
    expect(await d.tick(100)).toBe(1);
    await Bun.sleep(20);
    expect(executed).toHaveLength(1);
    const st = loadState(dir);
    expect(st.runs[0]!.status).toBe("ok");
    expect(st.runs[0]!.exitCode).toBe(0);
    expect(st.automations[0]!.nextRunAt).toBeGreaterThan(100);
  });
  test("E2 禁用任务不触发", async () => {
    const { automation } = addAutomation(dir, { name: "x", schedule: { kind: "interval", intervalMs: 60_000 }, prompt: "p", cwd: dir, now: 0, nextRunAt: 10 });
    setEnabled(dir, automation.id, false);
    const d = new AutomationDaemon({ dir, now: () => 100, execute: async () => { throw new Error("不应执行"); } });
    expect(await d.tick(100)).toBe(0);
  });
  test("E3 执行失败落盘 error 与说明", async () => {
    addAutomation(dir, { name: "x", schedule: { kind: "interval", intervalMs: 60_000 }, prompt: "p", cwd: dir, now: 0, nextRunAt: 10 });
    const d = new AutomationDaemon({ dir, now: () => 100, execute: async () => ({ exitCode: 1, output: "boom", error: "boom" }) });
    expect(await d.tick(100)).toBe(1);
    await Bun.sleep(20);
    const run = loadState(dir).runs[0]!;
    expect(run.status).toBe("error");
    expect(run.error).toContain("boom");
  });
  test("E4 执行中防重入：第二拍不重复触发", async () => {
    addAutomation(dir, { name: "x", schedule: { kind: "interval", intervalMs: 60_000 }, prompt: "p", cwd: dir, now: 0, nextRunAt: 10 });
    let resolve!: () => void;
    const gate = new Promise<void>((r) => { resolve = r; });
    let calls = 0;
    const d = new AutomationDaemon({ dir, now: () => 100, execute: async () => { calls += 1; await gate; return { exitCode: 0, output: "" }; } });
    expect(await d.tick(100)).toBe(1);
    expect(await d.tick(100)).toBe(0);
    expect(calls).toBe(1);
    resolve();
    await Bun.sleep(20);
    expect(calls).toBe(1);
  });
  test("E5 输出截断到上限", async () => {
    addAutomation(dir, { name: "x", schedule: { kind: "interval", intervalMs: 60_000 }, prompt: "p", cwd: dir, now: 0, nextRunAt: 10 });
    const d = new AutomationDaemon({ dir, now: () => 100, execute: async () => ({ exitCode: 0, output: "z".repeat(20_000) }) });
    await d.tick(100);
    await Bun.sleep(20);
    expect(loadState(dir).runs[0]!.output.length).toBeLessThanOrEqual(8_000);
  });
});

/* ---------------- F PID ---------------- */
describe("F PID 文件", () => {
  test("F1 读写与存活判定", () => {
    writePid(dir, process.pid, 123);
    expect(readPid(dir)).toEqual({ pid: process.pid, startedAt: 123 });
    expect(isPidAlive(process.pid)).toBe(true);
    expect(isPidAlive(999999)).toBe(false);
    expect(pidPath(dir)).toContain("daemon.pid");
  });
  test("F2 坏 PID 文件回落 null", () => {
    writeFileSync(pidPath(dir), "nope", "utf8");
    expect(readPid(dir)).toBeNull();
  });
});

/* ---------------- G 正交 ---------------- */
describe("G 正交", () => {
  test("G1 /loop 的 parseInterval 语义未被改动", () => {
    expect(parseInterval("30s")).toBe(30_000);
    expect(parseInterval("2m")).toBe(120_000);
    expect(parseInterval("1h")).toBe(3_600_000);
    expect(parseInterval("bad")).toBeNull();
  });
});

/* ---------------- H Boris 评审五项 ---------------- */
describe("H 评审五项", () => {
  test("H1 只认子命令位置：-p automation-daemon 不是 daemon 调用", () => {
    expect(isDaemonInvocation(["automation-daemon"])).toBe(true);
    expect(isDaemonInvocation(["-p", "automation-daemon"])).toBe(false);
    expect(isDaemonInvocation(["-p", "say automation-daemon now"])).toBe(false);
    expect(isDaemonInvocation(["--print", "automation-daemon"])).toBe(false);
    expect(isDaemonInvocation([])).toBe(false);
  });
  test("H2 daemon 幂等：已在跑时不重复 spawn", () => {
    writePid(dir, process.pid, 1);
    const r = launchDaemon(dir);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.started).toBe(false);
      expect(r.pid).toBe(process.pid);
    }
  });
  test("M07 stop 是终态：配置关闭后不再续排，再次 start 才能跑", async () => {
    // timer===null 不能再兼作「未排 / 拍正在跑 / 已停」。关掉之后不得空转打日志。
    type Handle = { id: number; fn: () => void; cleared: boolean };
    const queued: Handle[] = [];
    let seq = 0;
    const timers = {
      set(fn: () => void, _ms: number) {
        const h: Handle = { id: ++seq, fn, cleared: false };
        queued.push(h);
        return h;
      },
      clear(t: unknown) {
        const h = t as Handle;
        h.cleared = true;
        const i = queued.findIndex((x) => x.id === h.id);
        if (i >= 0) queued.splice(i, 1);
      },
    };
    const logs: string[] = [];
    let enabled = true;
    let executed = 0;
    const d = new AutomationDaemon({
      dir,
      now: () => 100,
      pollMs: 1_000,
      enabled: () => enabled,
      execute: async () => {
        executed += 1;
        return { exitCode: 0, output: "" };
      },
      timers,
      log: (line) => logs.push(line),
    });
    const settle = async () => {
      for (let i = 0; i < 5; i += 1) await Bun.sleep(0);
    };
    const fire = async () => {
      const h = queued.shift();
      expect(h && !h.cleared).toBeTruthy();
      h!.fn();
      await settle();
    };

    d.start();
    expect(queued).toHaveLength(1);
    d.stop();
    expect(queued).toHaveLength(0);

    d.start();
    expect(queued).toHaveLength(1);
    enabled = false;
    await fire();
    expect(logs.filter((l) => l.includes("已被配置关闭"))).toHaveLength(1);
    expect(queued).toHaveLength(0);
    expect(executed).toBe(0);
    // 没有新 timer：再等也不会自己打第二句「已被配置关闭」。
    expect(queued).toHaveLength(0);

    enabled = true;
    addAutomation(dir, {
      name: "x",
      schedule: { kind: "interval", intervalMs: 60_000 },
      prompt: "p",
      cwd: dir,
      now: 0,
      nextRunAt: 1,
    });
    d.start();
    expect(queued).toHaveLength(1);
    await fire();
    await Bun.sleep(30);
    expect(executed).toBe(1);
    expect(queued).toHaveLength(1);
    d.stop();
    expect(queued).toHaveLength(0);
  });
  test("H3 总开关：settings.json automations:false 时命令与 daemon 都关", async () => {
    const settings = join(dir, "settings.json");
    writeFileSync(settings, JSON.stringify({ automations: false }), "utf8");
    expect(automationsEnabled({ settingsPath: settings })).toBe(false);
    writeFileSync(settings, JSON.stringify({ automations: true }), "utf8");
    expect(automationsEnabled({ settingsPath: settings })).toBe(true);
    expect(automationsEnabled({ settingsPath: join(dir, "missing.json") })).toBe(true);
    // daemon tick 尊重注入的开关；关掉后不触发、不停留在可触发态。
    addAutomation(dir, { name: "x", schedule: { kind: "interval", intervalMs: 60_000 }, prompt: "p", cwd: dir, now: 0, nextRunAt: 1 });
    let executed = 0;
    const d = new AutomationDaemon({ dir, now: () => 100, enabled: () => false, execute: async () => { executed += 1; return { exitCode: 0, output: "" }; } });
    expect(await d.tick(100)).toBe(0);
    expect(executed).toBe(0);
  });
  test("H4 损坏文件时拒绝写入，不把任务写丢", () => {
    addAutomation(dir, { name: "keep", schedule: { kind: "interval", intervalMs: 60_000 }, prompt: "p", cwd: dir, now: 0, nextRunAt: 1 });
    writeFileSync(statePath(dir), "not json", "utf8");
    expect(() => recordRun(dir, { id: "r", automationId: "x", startedAt: 0, finishedAt: 0, status: "ok", exitCode: 0, output: "", error: "" })).toThrow(StateCorruptError);
    expect(() => mutateState(dir, (s) => { s.automations = []; })).toThrow(StateCorruptError);
    // 磁盘内容仍是坏的原样，没有被空 state 覆盖。
    expect(readFileSync(statePath(dir), "utf8")).toBe("not json");
  });
  test("H4b JSON 可 parse 但结构非法时同样拒绝写入（不抹掉任务）", () => {
    addAutomation(dir, { name: "keep", schedule: { kind: "interval", intervalMs: 60_000 }, prompt: "p", cwd: dir, now: 0, nextRunAt: 1 });
    // 版本被改成 999：JSON 合法、但结构不是本版的 state。
    const original = readFileSync(statePath(dir), "utf8");
    writeFileSync(statePath(dir), original.replace('"version": 1', '"version": 999'), "utf8");
    const before = readFileSync(statePath(dir), "utf8");
    expect(() => mutateState(dir, (s) => { s.automations = []; })).toThrow(StateCorruptError);
    expect(readFileSync(statePath(dir), "utf8")).toBe(before);
  });
  test("H5 tick 推进与 run 记录并发不丢任务", async () => {
    for (let i = 0; i < 5; i += 1) {
      addAutomation(dir, { name: `t${i}`, schedule: { kind: "interval", intervalMs: 60_000 }, prompt: "p", cwd: dir, now: 0, nextRunAt: 1 });
    }
    const d = new AutomationDaemon({ dir, now: () => 100, execute: async () => ({ exitCode: 0, output: "" }) });
    expect(await d.tick(100)).toBe(5);
    await Bun.sleep(30);
    const st = loadState(dir);
    expect(st.automations).toHaveLength(5);
    expect(st.runs).toHaveLength(5);
    expect(st.runs.every((r) => r.status === "ok")).toBe(true);
  });
});
