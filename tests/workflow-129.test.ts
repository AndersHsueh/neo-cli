/**
 * issue #129 动态工作流，以及 #133 暂停/继续。
 *
 * #129：默认关；打开后启动工具立刻返回；审批串行；一次 No 不停整次 run；
 * stop 后不再弹审批、不注入；超限排队可见；后台上限仍是 3；规划态不暴露；
 * 结束注入一次；再跑执行保存的源码。
 *
 * #133：暂停不再派新的 spawn，在飞的不 abort，排队留下，未弹出的审批不弹，
 * 已弹出的仍走完；继续恢复 pump；暂停仍算忙碌；停止才拆除且不注入；
 * 开关关掉时不出现暂停/继续入口。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Agent, type AgentIO } from "../src/agent.ts";
import { decidePermission } from "../src/agent/policy.ts";
import { dispatchCommand, handleCommand } from "../src/cli/commands.ts";
import type { CommandContext } from "../src/cli/commandContext.ts";
import { cwdSwitchBusyReason } from "../src/cli/cdWorkdir.ts";
import { blockWorkflowExit, disarmWorkflowExit } from "../src/workflow/command.ts";
import { cleanupEphemeral } from "../src/cleanup.ts";
import {
  bindExitGuardSources,
  blockSessionExit,
  listUnfinishedExit,
  requestProcessExit,
} from "../src/cli/exitGuard.ts";
import { DriveManager } from "../src/drive.ts";
import { LoopScheduler } from "../src/loop.ts";
import { MonitorTable } from "../src/monitors.ts";
import { BackgroundShells, type ShellProc } from "../src/tools/backgroundShell.ts";
import { Composer, type ComposerDeps, type ComposerStatus } from "../src/tui/composer.ts";
import { forkBusyReason } from "../src/cli/forkSession.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { userSettingsPath } from "../src/config/settingsPath.ts";
import { COMMANDS } from "../src/input/commands.ts";
import { BackgroundTasks, DEFAULT_BACKGROUND_MAX } from "../src/tools/background.ts";
import type { ToolCtx } from "../src/tools/types.ts";
import type { StreamResult } from "../src/llm.ts";
import {
  WORKFLOWS_ENV,
  WORKFLOWS_OFF_HINT,
  workflowsEnableLine,
  workflowsEnabled,
  workflowsExposed,
} from "../src/workflow/flag.ts";
import { launchWorkflowAgent } from "../src/workflow/launch.ts";
import { announceWorkflowIfExposed } from "../src/workflow/session.ts";
import {
  activeWorkflowRuntime,
  bindWorkflowRuntime,
  WorkflowRuntime,
  workflowRunningCount,
} from "../src/workflow/runtime.ts";
import { loadWorkflowFile, saveWorkflowFile, workflowsDir } from "../src/workflow/store.ts";
import { workflowScript } from "../src/workflow/scriptContext.ts";
import { runWorkflowTool } from "../src/workflow/tool.ts";
import { WORKFLOW_API_VERSION, WORKFLOW_IN_FLIGHT_CAP, zeroUsage, type SpawnResult } from "../src/workflow/types.ts";
import { formatStatusText, formatWorkflowLines, visibleWorkflowFooterKey } from "../src/workflow/view.ts";
import type { WorkflowSnapshot } from "../src/workflow/types.ts";

const ENV_KEY = WORKFLOWS_ENV;
const savedEnv = process.env[ENV_KEY];
const savedHome = process.env["HOME"];

const exitGuardCleanups: Array<() => void> = [];

afterEach(() => {
  for (const fn of exitGuardCleanups.splice(0)) {
    try { fn(); } catch { /* 测试清理失败不掩盖断言 */ }
  }
  bindExitGuardSources(null);
  disarmWorkflowExit();
  bindWorkflowRuntime(null);
  if (savedEnv === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = savedEnv;
  if (savedHome === undefined) delete process.env["HOME"];
  else process.env["HOME"] = savedHome;
});

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), "neo-129-home-"));
  mkdirSync(join(home, ".neo"), { recursive: true });
  process.env["HOME"] = home;
  return home;
}

function cfg(over: Partial<Config> = {}): Config {
  return {
    cwd: mkdtempSync(join(tmpdir(), "neo-129-cwd-")),
    settingsPath: null,
    experimental: {},
    skillsStore: mkdtempSync(join(tmpdir(), "neo-129-skills-")),
    ...over,
  } as Config;
}

function linesOf(ui: { lines: string[] }): string {
  return ui.lines.join("\n");
}

function fakeUi() {
  const lines: string[] = [];
  let confirmed = 0;
  const ui = {
    lines,
    confirmed: () => confirmed,
    warn: (s: string) => lines.push(s),
    info: (s: string) => lines.push(s),
    success: (s: string) => lines.push(s),
    line: (s: string) => lines.push(s),
    blank: () => {},
    error: (s: string) => lines.push(s),
    confirm: async (q: string) => {
      confirmed += 1;
      lines.push(`ASK ${q}`);
      return true;
    },
  };
  return ui;
}

function commandCtx(c: Config, ui: ReturnType<typeof fakeUi>, mode: Config extends never ? never : "ask" | "auto-all" | "auto-edit" | "plan" = "auto-all"): CommandContext {
  return {
    cfg: c,
    ui,
    agent: {
      mode,
      planning: false,
      opt: { nonInteractive: false, isSubagent: false },
      config: c,
    },
  } as unknown as CommandContext;
}

function runtime(over: Partial<ConstructorParameters<typeof WorkflowRuntime>[0]> = {}): WorkflowRuntime {
  const rt = new WorkflowRuntime({
    confirm: async () => true,
    runAgent: async () => ({ status: "done", report: "ok", usage: { prompt: 2, completion: 1, thinking: 0 } }),
    ...over,
  });
  bindWorkflowRuntime(rt);
  return rt;
}

function toolCtx(c: Config): ToolCtx {
  return {
    cfg: c,
    approve: async () => true,
    host: { planning: false, opt: { nonInteractive: false, isSubagent: false }, toolSpecsFor: () => [] },
  } as unknown as ToolCtx;
}

function trackExitCleanup(fn: () => void): void {
  exitGuardCleanups.push(fn);
}

function expectExitWarning(ui: { lines: string[] }): string {
  const text = linesOf(ui);
  expect(text).toContain("再执行一次同一退出动作");
  expect(text).toContain("不可恢复");
  expect(text).toContain("--resume");
  expect(text).toContain("已中断");
  return text;
}

function controllableProc(): { proc: ShellProc; exit: (code: number) => void } {
  let resolve: (code: number) => void = () => {};
  const exited = new Promise<number>((r) => { resolve = r; });
  let settled = false;
  const finish = (code: number): void => {
    if (settled) return;
    settled = true;
    resolve(code);
  };
  const empty = (): ReadableStream<Uint8Array> => new ReadableStream({ start(c) { c.close(); } });
  return {
    proc: { stdout: empty(), stderr: empty(), exited, kill: () => finish(9) },
    exit: finish,
  };
}

function controllableTask(): {
  tasks: BackgroundTasks;
  finish: (text: string) => void;
  settled: () => Promise<void>;
} {
  let finish: (text: string) => void = () => {};
  let settled: () => Promise<void> = async () => {};
  const tasks = new BackgroundTasks({
    run: () => new Promise<string>((resolve) => {
      let done = false;
      settled = async () => {
        if (done) return;
        await new Promise((r) => setTimeout(r, 0));
      };
      finish = (text: string) => {
        if (done) return;
        done = true;
        resolve(text);
      };
    }),
  });
  return { tasks, finish: (text) => finish(text), settled: () => settled() };
}

function startLiveCleanupTargets(): {
  sources: Parameters<typeof bindExitGuardSources>[0];
  shells: BackgroundShells;
  monitors: MonitorTable;
  loop: LoopScheduler;
  drive: DriveManager;
  shellId: string;
  monitorId: string;
} {
  const shells = new BackgroundShells();
  const adopted = shells.adopt(controllableProc().proc, { command: "dev", cwd: "/tmp" });
  if (!adopted.ok) throw new Error(adopted.error);
  const monitors = new MonitorTable({
    spawn: () => controllableProc().proc,
    timers: { set: () => 0, clear: () => {} },
    now: () => 0,
  });
  const started = monitors.start({ command: "watch", cwd: "/tmp", timeoutMs: 60_000 });
  if (!started.ok) throw new Error(started.error);
  const loop = new LoopScheduler({
    enqueue: () => false,
    timers: { set: () => 0, clear: () => {} },
    now: () => 0,
  });
  loop.start({ mode: "interval", intervalMs: 60_000, prompt: "ping" });
  const drive = new DriveManager({
    runCheck: async () => ({ ok: false, code: 1, output: "" }),
    enqueue: () => false,
  });
  const driveStarted = drive.start({ check: "true", prompt: "go", maxRounds: 2 });
  if (!driveStarted.ok) throw new Error(driveStarted.error);
  trackExitCleanup(() => cleanupEphemeral({ loop, drive, shells, monitors }));
  return {
    shells,
    monitors,
    loop,
    drive,
    shellId: adopted.id,
    monitorId: started.id,
    sources: {
      shells: () => shells.list(),
      monitors: () => monitors.list(),
      loopLive: () => loop.state !== null,
      driveLive: () => drive.state?.status === "running",
    },
  };
}

function makeExitComposer(ui: { warn: (message: string) => void }): {
  composer: Composer;
  exits: () => number;
  cancels: () => number;
  setNow: (t: number) => void;
  stop: () => void;
} {
  let now = 1_000_000;
  let exits = 0;
  let cancels = 0;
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
    ctxUsage: 0,
    elapsedMs: 0,
    active: true,
    tokensTotal: 0,
  };
  const deps: ComposerDeps = {
    stdin,
    stdout: { write: () => {}, columns: 100, rows: 24 },
    columns: () => 100,
    rows: () => 24,
    getStatus: () => status,
    getTitle: () => "neo",
    commands: COMMANDS,
    files: () => [],
    onSubmit: () => {},
    onExit: () => requestProcessExit(ui, () => { exits += 1; }),
    onCancelTurn: () => { cancels += 1; },
    now: () => now,
  };
  const composer = new Composer(deps);
  composer.start();
  return {
    composer,
    exits: () => exits,
    cancels: () => cancels,
    setNow: (t: number) => { now = t; },
    stop: () => composer.stop(),
  };
}

function press(h: { composer: Composer }, key: { name?: string; ctrl?: boolean }): void {
  h.composer.handleKey(undefined, key);
}

function typeExitText(h: { composer: Composer }, text: string): void {
  for (const ch of text) h.composer.handleKey(ch, { name: ch });
}

describe.serial("issue #129 动态工作流", () => {
  test("默认关：无工具、已存命令不触发、/workflows 只提示怎么开", async () => {
    delete process.env[ENV_KEY];
    const home = tempHome();
    const c = cfg();
    expect(workflowsEnabled(c)).toBe(false);
    expect(workflowsExposed(c, { nonInteractive: false, isSubagent: false, planning: false })).toBe(false);
    const agent = new Agent({
      cfg: loadConfig({}, { settingsDir: c.cwd }),
      console: silent(),
      mode: "ask",
      systemPrompt: "s",
      chatStream: neverStream,
    });
    expect(agent.toolSpecsFor().map((s) => s.function.name)).not.toContain("run_workflow");
    expect(COMMANDS.some((x) => x.name === "workflows")).toBe(true);
    expect(COMMANDS.some((x) => x.name === "savedflow")).toBe(false);

    mkdirSync(workflowsDir(), { recursive: true });
    writeFileSync(
      join(workflowsDir(), "savedflow.json"),
      JSON.stringify({ apiVersion: 1, name: "savedflow", source: "return 'NO'", savedAt: "" }),
    );
    const ui = fakeUi();
    await handleCommand("/workflows", commandCtx(agent.config, ui));
    expect(linesOf(ui)).toContain("experimental.workflows");
    expect(linesOf(ui)).toContain("NEO_EXPERIMENTAL_WORKFLOWS");
    expect(linesOf(ui)).not.toContain("未知命令");
    expect(linesOf(ui)).toBe(WORKFLOWS_OFF_HINT);

    const ui2 = fakeUi();
    await dispatchCommand("/savedflow", commandCtx(agent.config, ui2));
    expect(linesOf(ui2)).not.toContain("已启动");
    expect(linesOf(ui2)).toContain("未知命令");
    expect(existsSyncSafe(join(home, ".neo", "settings.json"))).toBe(false);
    expect(existsSyncSafe(join(home, ".neo", "workflows", "savedflow.json"))).toBe(true);
  });

  test("用户级 true 才开；工作区 true 不开；env 0 压过 true；env 1 强制开", () => {
    delete process.env[ENV_KEY];
    const home = tempHome();
    const userPath = userSettingsPath();
    expect(workflowsEnabled(cfg({ settingsPath: join(home, "proj", "settings.json"), experimental: { workflows: true } }))).toBe(false);
    expect(workflowsEnabled(cfg({ settingsPath: userPath, experimental: { workflows: true } }))).toBe(true);
    expect(workflowsEnabled(cfg({ settingsPath: userPath, experimental: { workflows: false } }))).toBe(false);
    process.env[ENV_KEY] = "0";
    expect(workflowsEnabled(cfg({ settingsPath: userPath, experimental: { workflows: true } }))).toBe(false);
    process.env[ENV_KEY] = "1";
    expect(workflowsEnabled(cfg({ experimental: {} }))).toBe(true);
    expect(workflowsEnableLine()).toContain("已开启");
    expect(workflowsExposed(cfg(), { nonInteractive: true, isSubagent: false, planning: false })).toBe(false);
    expect(workflowsExposed(cfg(), { nonInteractive: false, isSubagent: true, planning: false })).toBe(false);
    expect(workflowsExposed(cfg(), { nonInteractive: false, isSubagent: false, planning: true })).toBe(false);
  });

  test("规划态不暴露；子代理不暴露", () => {
    process.env[ENV_KEY] = "1";
    const c = loadConfig({}, { settingsDir: mkdtempSync(join(tmpdir(), "neo-129-plan-")) });
    const main = new Agent({ cfg: c, console: silent(), mode: "ask", systemPrompt: "s", chatStream: neverStream });
    expect(main.toolSpecsFor().map((s) => s.function.name)).toContain("run_workflow");
    main.enterPlan();
    expect(main.planning).toBe(true);
    expect(main.toolSpecsFor().map((s) => s.function.name)).not.toContain("run_workflow");
    const sub = new Agent({
      cfg: c,
      console: silent(),
      mode: "ask",
      systemPrompt: "s",
      chatStream: neverStream,
      isSubagent: true,
    });
    expect(sub.toolSpecsFor().map((s) => s.function.name)).not.toContain("run_workflow");
  });

  test("run_workflow 与 run_js 同桶", () => {
    expect(decidePermission("auto-edit", "run_workflow")).toEqual(decidePermission("auto-edit", "run_js"));
    expect(decidePermission("ask", "run_workflow")).toEqual({ allow: false, reason: "needs-confirm" });
    expect(decidePermission("auto-all", "run_workflow")).toEqual({ allow: true });
    expect(decidePermission("plan", "run_workflow")).toEqual({ allow: false, reason: "plan" });
  });

  test("打开后工具立刻返回，主会话还能看列表；结束只注入一次", async () => {
    process.env[ENV_KEY] = "1";
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const rt = runtime({
      runAgent: () => gate.then(() => ({ status: "done", report: "agent", usage: { prompt: 4, completion: 5, thinking: 6 } })),
    });
    const pending = runWorkflowTool.execute(
      { code: "const a = await host.spawn({ prompt: 'look' }); return a.report;" },
      toolCtx(cfg()),
    );
    const text = await pending;
    expect(text).toContain("id=wf-");
    expect(rt.runningCount()).toBe(1);
    expect(rt.takeInjections()).toEqual([]);
    expect(formatStatusText(rt.list())).toContain("在飞");
    release();
    await waitUntil(() => rt.runningCount() === 0);
    const injected = rt.takeInjections();
    expect(injected).toHaveLength(1);
    expect(injected[0]).toContain("agent");
    expect(injected[0]).toContain("prompt 4 / completion 5 / thinking 6");
    expect(rt.takeInjections()).toEqual([]);
    expect(formatStatusText(rt.list())).toBeNull();
  });

  test("并发审批排队，后面的不会被当成拒绝；一次 No 不停整次 run", async () => {
    let active = 0;
    let max = 0;
    let n = 0;
    const questions: string[] = [];
    const rt = runtime({
      confirm: async (q) => {
        questions.push(q);
        // 模拟 Composer.ask：已经有一个 [y/N] 时后来的直接被当成拒绝。
        if (active > 0) return false;
        active += 1;
        max = Math.max(max, active);
        await delay(30);
        active -= 1;
        n += 1;
        return n !== 1;
      },
      runAgent: async (job) => {
        const ok = await job.approve("shell", "执行 ls", job.signal);
        return { status: "done", report: ok ? "yes" : "no", usage: { prompt: 1, completion: 0, thinking: 0 } };
      },
    });
    const { done } = rt.start({
      source: `const a = host.spawn({ prompt: "a" }); const b = host.spawn({ prompt: "b" }); const ra = await a; const rb = await b; return ra.report + "," + rb.report;`,
      origin: "t",
    });
    await done;
    expect(max).toBe(1);
    expect(questions.length).toBe(2);
    expect(questions.every((q) => /wf-\d+\/a-\d+ shell — 执行 ls/.test(q))).toBe(true);
    expect(rt.list()[0]?.status).toBe("done");
    const text = rt.takeInjections().join("\n");
    expect(text).toContain("no,yes");
    expect(text).not.toContain('status="cancelled"');
  });

  test("stop 后队列不再弹，也不注入", async () => {
    let calls = 0;
    const rt = runtime({
      confirm: (_q, signal) => {
        calls += 1;
        return new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(true), 5000);
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve(false);
          });
        });
      },
      runAgent: async (job) => {
        await job.approve("shell", "x", job.signal);
        return { status: "done", report: "ran", usage: zeroUsage() };
      },
    });
    const { id, done } = rt.start({
      source: `await Promise.all([host.spawn({ prompt: "a" }), host.spawn({ prompt: "b" }), host.spawn({ prompt: "c" })]); return "nope";`,
      origin: "t",
    });
    await waitUntil(() => calls === 1);
    expect(rt.stop(id).ok).toBe(true);
    await done;
    expect(calls).toBe(1);
    expect(rt.takeInjections()).toEqual([]);
    expect(rt.list().find((r) => r.id === id)?.status).toBe("cancelled");
  });

  test("超限排队可见，等待不是失败；后台上限仍是 3", async () => {
    expect(DEFAULT_BACKGROUND_MAX).toBe(3);
    expect(WORKFLOW_IN_FLIGHT_CAP).toBe(5);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let started = 0;
    const rt = runtime({
      runAgent: async () => {
        started += 1;
        await gate;
        return { status: "done", report: "ok", usage: { prompt: 1, completion: 0, thinking: 0 } };
      },
    });
    const bg = new BackgroundTasks({ run: async () => "x" });
    const ctx = {} as ToolCtx;
    expect(bg.launch({ prompt: "a", ctx }).ok).toBe(true);
    expect(bg.launch({ prompt: "b", ctx }).ok).toBe(true);
    expect(bg.launch({ prompt: "c", ctx }).ok).toBe(true);
    expect(bg.launch({ prompt: "d", ctx }).ok).toBe(false);
    const { id, done } = rt.start({
      source: `for (let i = 0; i < 6; i++) host.spawn({ prompt: String(i) }); await new Promise(() => {});`,
      origin: "t",
    });
    await waitUntil(() => (rt.list()[0]?.waiting ?? 0) === 1);
    const snap = rt.list()[0]!;
    expect(snap.inFlight).toBe(5);
    expect(snap.waiting).toBe(1);
    expect(snap.cap).toBe(5);
    expect(started).toBe(5);
    expect(formatWorkflowLines([snap]).join("\n")).toContain("在飞 5 / 等待 1 / 上限 5");
    expect(formatWorkflowLines([snap]).join("\n")).toContain("等待 1");
    expect(formatWorkflowLines([snap]).join("\n")).toContain("失败 0");
    expect(formatWorkflowLines([snap]).join("\n")).toContain("/undo 会把多个代理的写混在一起");
    bg.cancel("all");
    expect(rt.runningCount()).toBe(1);
    release();
    rt.stop(id);
    await done;
  });

  test("脚本不能再启动工作流", async () => {
    process.env[ENV_KEY] = "1";
    runtime();
    await workflowScript.run(true, async () => {
      await expect(runWorkflowTool.execute({ code: "return 1" }, toolCtx(cfg()))).rejects.toThrow(/不能再启动/);
    });
  });

  test("成功后保存，再跑执行的是保存的源码；版本不对就拒绝；重名拒绝", async () => {
    process.env[ENV_KEY] = "1";
    tempHome();
    const c = cfg();
    const rt = runtime({
      runAgent: async () => ({ status: "done", report: "x", usage: zeroUsage() }),
    });
    const { id, done } = rt.start({ source: "return \"FROM_DISK\";", origin: "run_workflow" });
    await done;
    const ui = fakeUi();
    await handleCommand(`/workflows save ${id} help`, commandCtx(c, ui, "auto-all"));
    expect(linesOf(ui)).toContain("内置命令");
    const uiSave = fakeUi();
    await handleCommand(`/workflows save ${id} audit`, commandCtx(c, uiSave, "auto-all"));
    expect(linesOf(uiSave)).toContain("已保存工作流 /audit");
    expect(existsSyncSafe(join(workflowsDir(), "audit.json"))).toBe(true);
    const bad = saveWorkflowFile({ apiVersion: 99 as unknown as 1, name: "nope", source: "return 1", savedAt: "" });
    expect(bad.ok).toBe(false);

    writeFileSync(
      join(workflowsDir(), "old.json"),
      JSON.stringify({ apiVersion: 2, name: "old", source: "return 'OLD'", savedAt: "" }),
    );
    const uiOld = fakeUi();
    await dispatchCommand("/old", commandCtx(c, uiOld, "auto-all"));
    expect(linesOf(uiOld)).toContain("不兼容");
    expect(linesOf(uiOld)).not.toContain("已启动");

    const uiRun = fakeUi();
    let saw = "";
    bindWorkflowRuntime(new WorkflowRuntime({
      confirm: async () => true,
      runAgent: async () => ({ status: "done", report: "unused", usage: zeroUsage() }),
    }));
    const live = activeWorkflowRuntime()!;
    const orig = live.start.bind(live);
    live.start = (opts) => {
      saw = opts.source;
      return orig(opts);
    };
    await dispatchCommand("/audit", commandCtx(c, uiRun, "auto-all"));
    expect(saw).toBe("return \"FROM_DISK\";");
    expect(linesOf(uiRun)).toContain("直接执行保存的源码");
    const loaded = loadWorkflowFile("audit");
    expect(loaded.ok).toBe(true);
    if (loaded.ok) expect(loaded.workflow.apiVersion).toBe(WORKFLOW_API_VERSION);

    delete process.env[ENV_KEY];
    const uiOff = fakeUi();
    await dispatchCommand("/audit", commandCtx(c, uiOff));
    expect(linesOf(uiOff)).not.toContain("已启动");
    expect(existsSyncSafe(join(workflowsDir(), "audit.json"))).toBe(true);
    const uiHint = fakeUi();
    await handleCommand("/workflows", commandCtx(c, uiHint));
    expect(linesOf(uiHint)).toContain(WORKFLOWS_OFF_HINT);
  });

  test("关掉开关后，已在跑的 run 仍出现在摘要里", async () => {
    process.env[ENV_KEY] = "1";
    const rt = runtime({
      runAgent: () => new Promise<SpawnResult>(() => {}),
    });
    const { id } = rt.start({ source: "await host.spawn({ prompt: 'p' });", origin: "run_workflow" });
    await delay(20);
    delete process.env[ENV_KEY];
    expect(workflowsEnabled(cfg())).toBe(false);
    const text = formatStatusText(rt.list());
    expect(text).toContain(id);
    expect(text).toContain("在飞");
    rt.stop(id);
  });

  test("/cd 与 /fork 把运行中的工作流算进忙碌；/exit 先提示；/tasks cancel 不碰工作流", () => {
    expect(cwdSwitchBusyReason({})).toBeNull();
    const cd = cwdSwitchBusyReason({ workflowRunning: 2 });
    expect(cd).toContain("工作流 2 个");
    expect(cd).toContain("/workflows stop");
    const fork = forkBusyReason({ workflowRunning: 1 });
    expect(fork).toContain("工作流");
    expect(fork).not.toContain("/tasks");
    expect(forkBusyReason({ backgroundTasks: [{ status: "running" }] })).toContain("/tasks");
    const ui = fakeUi();
    bindWorkflowRuntime(runtime({
      runAgent: () => new Promise<SpawnResult>(() => {}),
    }));
    const hanging = activeWorkflowRuntime()!.start({ source: "await new Promise(() => {})", origin: "t" });
    expect(workflowRunningCount()).toBe(1);
    expect(blockWorkflowExit(ui)).toBe(true);
    expect(linesOf(ui)).toContain("再执行一次同一退出动作");
    expect(blockWorkflowExit(ui)).toBe(false);
    const bg = new BackgroundTasks({ run: async () => "x" });
    bg.launch({ prompt: "p", ctx: {} as ToolCtx });
    expect(bg.cancel("all")).toBe(1);
    expect(workflowRunningCount()).toBe(1);
    activeWorkflowRuntime()!.stop(hanging.id);
  });

  test("spawn 走 runSubagent，用量不进主代理", async () => {
    const dir = mkdtempSync(join(tmpdir(), "neo-129-sub-"));
    const main = new Agent({
      cfg: makeCfg(dir),
      console: silent(),
      mode: "auto-all",
      systemPrompt: "main",
      chatStream: async () => ({
        content: "子代理报告",
        reasoning: "",
        toolCalls: [],
        finishReason: "stop",
        usage: {
          prompt_tokens: 11,
          completion_tokens: 7,
          total_tokens: 18,
          completion_tokens_details: { reasoning_tokens: 3 },
        },
        raw: null,
      }) as StreamResult,
    });
    const before = main.cumulative.prompt + main.cumulative.completion + main.cumulative.reasoning;
    const result = await launchWorkflowAgent(main, {
      id: "wf-1/a-1",
      prompt: "说一句话",
      signal: new AbortController().signal,
      approve: async () => true,
    });
    expect(result.status).toBe("done");
    expect(result.report).toContain("子代理报告");
    expect(result.usage).toEqual({ prompt: 11, completion: 7, thinking: 3 });
    expect(main.cumulative.prompt + main.cumulative.completion + main.cumulative.reasoning).toBe(before);
  });

  test("脚本中途抛错会拆掉在飞、等待审批和排队的子代理，只注入一次失败", async () => {
    let calls = 0;
    const rt = runtime({
      confirm: (_q, signal) => {
        calls += 1;
        return new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(true), 5000);
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve(false);
          });
        });
      },
      runAgent: async (job) => {
        const ok = await job.approve("shell", "x", job.signal);
        if (job.signal.aborted || !ok) return { status: "cancelled", report: "", usage: zeroUsage() };
        return { status: "done", report: "ran", usage: zeroUsage() };
      },
    });
    const { done } = rt.start({
      source: `for (let i = 0; i < 6; i++) host.spawn({ prompt: String(i) }); await new Promise((r) => setTimeout(r, 40)); throw new Error("boom");`,
      origin: "t",
    });
    await waitUntil(() => calls >= 1);
    const prompted = calls;
    await done;
    await delay(20);
    expect(rt.runningCount()).toBe(0);
    const snap = rt.list()[0]!;
    expect(snap.status).toBe("error");
    expect(snap.error).toContain("boom");
    expect(snap.inFlight).toBe(0);
    expect(snap.waiting).toBe(0);
    expect(snap.waitingApproval).toBe(0);
    expect(calls).toBe(prompted);
    const injected = rt.takeInjections();
    expect(injected).toHaveLength(1);
    expect(injected[0]).toContain('status="error"');
    expect(injected[0]).toContain("boom");
    expect(rt.takeInjections()).toEqual([]);
  });

  test("主会话确认和已保存命令确认与工作流审批共用一条队列，不会互相当成拒绝", async () => {
    process.env[ENV_KEY] = "1";
    tempHome();
    let active = 0;
    let entered = 0;
    const leaf = async (_q?: string): Promise<boolean> => {
      if (active > 0) return false;
      active += 1;
      entered += 1;
      await delay(30);
      active -= 1;
      return true;
    };
    const rt = runtime({
      confirm: (q) => leaf(q),
      runAgent: async (job) => {
        const ok = await job.approve("shell", "from-wf", job.signal);
        return { status: "done", report: ok ? "yes" : "no", usage: zeroUsage() };
      },
    });
    const { done } = rt.start({
      source: `const a = await host.spawn({ prompt: "p" }); return a.report;`,
      origin: "t",
    });
    const mainOk = rt.confirmShared("main-session shell — 写文件");
    await Promise.all([done, mainOk]);
    expect(active).toBe(0);
    expect(entered).toBe(2);
    expect(await mainOk).toBe(true);
    expect(rt.list()[0]?.status).toBe("done");
    expect(rt.takeInjections().join("\n")).toContain("yes");
    expect(rt.runningCount()).toBe(0);

    mkdirSync(workflowsDir(), { recursive: true });
    writeFileSync(
      join(workflowsDir(), "again.json"),
      JSON.stringify({ apiVersion: 1, name: "again", source: "return \"AGAIN\";", savedAt: "" }),
    );
    entered = 0;
    const ui = fakeUi();
    ui.confirm = (q) => leaf(q);
    const { done: wf2 } = rt.start({
      source: `const a = await host.spawn({ prompt: "q" }); return a.report;`,
      origin: "t",
    });
    const saved = dispatchCommand("/again", commandCtx(cfg(), ui, "ask"));
    await Promise.all([wf2, saved]);
    expect(entered).toBe(2);
    expect(linesOf(ui)).toContain("已启动");
    expect(rt.list().some((r) => r.status === "error")).toBe(false);
  });

  test("两个 run 共用在飞上限 5", async () => {
    let started = 0;
    const rt = runtime({
      runAgent: async (job) => {
        started += 1;
        await new Promise<void>((resolve) => {
          if (job.signal.aborted) resolve();
          else job.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { status: "cancelled", report: "", usage: zeroUsage() };
      },
    });
    const a = rt.start({
      source: `for (let i = 0; i < 4; i++) host.spawn({ prompt: "a" + i }); await new Promise(() => {});`,
      origin: "a",
    });
    const b = rt.start({
      source: `for (let i = 0; i < 4; i++) host.spawn({ prompt: "b" + i }); await new Promise(() => {});`,
      origin: "b",
    });
    await waitUntil(() => started === 5);
    await delay(30);
    expect(started).toBe(5);
    const snaps = rt.list();
    const waiting = snaps.reduce((n, s) => n + s.waiting, 0);
    const inFlight = snaps.reduce((n, s) => n + s.inFlight, 0);
    expect(inFlight).toBe(5);
    expect(waiting).toBe(3);
    rt.stop(a.id);
    rt.stop(b.id);
    await Promise.all([a.done, b.done]);
  });

  test("同名保存拒绝覆盖", () => {
    tempHome();
    const first = saveWorkflowFile({ apiVersion: 1, name: "audit2", source: "return 1", savedAt: "t" });
    expect(first.ok).toBe(true);
    const second = saveWorkflowFile({ apiVersion: 1, name: "audit2", source: "return 2", savedAt: "t" });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.error).toContain("已存在");
    expect(readFileSync(join(workflowsDir(), "audit2.json"), "utf8")).toContain("return 1");
  });

  test("规划态不打开启确认，离开规划后才打一行", () => {
    process.env[ENV_KEY] = "1";
    const rt = runtime();
    const lines: string[] = [];
    const ui = { info: (s: string) => lines.push(s) };
    const agent = {
      config: cfg(),
      planning: true,
      opt: { nonInteractive: false, isSubagent: false },
    };
    announceWorkflowIfExposed(agent as never, ui);
    expect(lines).toEqual([]);
    expect(rt.enableAnnounced).toBe(false);
    agent.planning = false;
    announceWorkflowIfExposed(agent as never, ui);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("工作流已开启");
    announceWorkflowIfExposed(agent as never, ui);
    expect(lines).toHaveLength(1);
  });

  test("#133 暂停不派新的、不打断在飞；继续才派出排队", async () => {
    const releases: Array<() => void> = [];
    const signals: AbortSignal[] = [];
    let started = 0;
    const rt = runtime({
      runAgent: (job) => {
        started += 1;
        signals.push(job.signal);
        return new Promise((resolve) => {
          releases.push(() => resolve({ status: "done", report: job.prompt, usage: zeroUsage() }));
          job.signal.addEventListener("abort", () => resolve({ status: "cancelled", report: "", usage: zeroUsage() }), { once: true });
        });
      },
    });
    const { id, done } = rt.start({
      source: `const a = await host.spawn({ prompt: "first" }); host.spawn({ prompt: "second" }); return a.report;`,
      origin: "t",
    });
    await waitUntil(() => started === 1);
    expect(rt.pause()).toEqual({ ok: true, id });
    expect(rt.list()[0]?.status).toBe("paused");
    expect(signals[0]!.aborted).toBe(false);
    expect(rt.runningCount()).toBe(1);
    releases[0]!();
    await waitUntil(() => (rt.list()[0]?.waiting ?? 0) === 1);
    expect(started).toBe(1);
    expect(signals[0]!.aborted).toBe(false);
    expect(rt.takeInjections()).toEqual([]);
    expect(rt.resume()).toEqual({ ok: true, id });
    await waitUntil(() => started === 2);
    expect(signals[1]!.aborted).toBe(false);
    releases[1]!();
    await done;
    expect(rt.list()[0]?.status).toBe("done");
    expect(rt.takeInjections().join("\n")).toContain("first");
    expect(rt.runningCount()).toBe(0);
  });

  test("#133 暂停后 stage 仍可用，运行不会因此失败", async () => {
    const releases: Array<() => void> = [];
    const rt = runtime({
      runAgent: () => new Promise((resolve) => {
        releases.push(() => resolve({ status: "done", report: "ok", usage: zeroUsage() }));
      }),
    });
    const { id } = rt.start({
      source: `host.stage("one"); await host.spawn({ prompt: "hold" }); host.stage("two"); await new Promise(() => {});`,
      origin: "t",
    });
    await waitUntil(() => rt.list()[0]?.currentStage === "one" && rt.list()[0]?.inFlight === 1);
    expect(rt.pause(id).ok).toBe(true);
    releases[0]!();
    await waitUntil(() => rt.list()[0]?.currentStage === "two");
    const snap = rt.list()[0]!;
    expect(snap.status).toBe("paused");
    expect(snap.error).toBeUndefined();
    expect(rt.takeInjections()).toEqual([]);
    rt.stop(id);
  });

  test("#133 在飞占满时暂停，空出名额也不派排队的；别的运行中的工作流仍可派", async () => {
    const releases: Array<() => void> = [];
    let started = 0;
    const rt = runtime({
      runAgent: () => {
        started += 1;
        return new Promise((resolve) => {
          releases.push(() => resolve({ status: "done", report: "ok", usage: zeroUsage() }));
        });
      },
    });
    const paused = rt.start({
      source: `for (let i = 0; i < 6; i++) host.spawn({ prompt: "q" + i }); await new Promise(() => {});`,
      origin: "cap",
    });
    await waitUntil(() => started === 5);
    expect(rt.pause(paused.id).ok).toBe(true);
    releases[0]!();
    await waitUntil(() => {
      const snap = rt.list().find((r) => r.id === paused.id);
      return snap?.waiting === 1 && snap.inFlight === 4 && started === 5;
    });
    const other = rt.start({
      source: `host.spawn({ prompt: "other" }); await new Promise(() => {});`,
      origin: "other",
    });
    await waitUntil(() => started === 6);
    expect(rt.list().find((r) => r.id === paused.id)?.status).toBe("paused");
    expect(rt.list().find((r) => r.id === paused.id)?.waiting).toBe(1);
    expect(rt.list().find((r) => r.id === other.id)?.status).toBe("running");
    rt.stop(other.id);
    expect(rt.resume(paused.id).ok).toBe(true);
    await waitUntil(() => started === 7);
    rt.stop(paused.id);
    rt.stop(other.id);
    await Promise.all([paused.done, other.done]);
    expect(DEFAULT_BACKGROUND_MAX).toBe(3);
  });

  test("#133 未弹出的审批在暂停时不弹，已弹出的仍走完；主会话确认不被挡住", async () => {
    const shown: string[] = [];
    const resolvers: Array<(v: boolean) => void> = [];
    let entered = 0;
    let allowApprove: () => void = () => {};
    const gate = new Promise<void>((r) => {
      allowApprove = r;
    });
    const rt = runtime({
      confirm: (q) => {
        shown.push(q);
        return new Promise<boolean>((resolve) => {
          resolvers.push(resolve);
        });
      },
      runAgent: async (job) => {
        entered += 1;
        await gate;
        const ok = await job.approve("shell", "needs", job.signal);
        return { status: "done", report: ok ? "yes" : "no", usage: zeroUsage() };
      },
    });
    const { done } = rt.start({
      source: `const a = await host.spawn({ prompt: "a" }); return a.report;`,
      origin: "t",
    });
    await waitUntil(() => entered === 1);
    expect(rt.pause().ok).toBe(true);
    allowApprove();
    await delay(30);
    expect(shown).toEqual([]);
    const main = rt.confirmShared("main-session shell — 写");
    await waitUntil(() => shown.length === 1);
    expect(shown[0]).toContain("main-session");
    resolvers[0]!(true);
    expect(await main).toBe(true);
    expect(shown).toHaveLength(1);
    expect(rt.resume().ok).toBe(true);
    await waitUntil(() => shown.length === 2);
    expect(shown[1]).toContain("shell — needs");
    resolvers[1]!(true);
    await done;
    expect(rt.list()[0]?.status).toBe("done");
    expect(rt.takeInjections().join("\n")).toContain("yes");
  });

  test("#133 已经弹出的审批在暂停后仍走完，且不 abort", async () => {
    const shown: string[] = [];
    const resolvers: Array<(v: boolean) => void> = [];
    const signals: AbortSignal[] = [];
    let asked = 0;
    const rt = runtime({
      confirm: (q) => {
        shown.push(q);
        return new Promise<boolean>((resolve) => {
          resolvers.push(resolve);
        });
      },
      runAgent: async (job) => {
        signals.push(job.signal);
        asked += 1;
        const ok = await job.approve("shell", "shown", job.signal);
        return { status: "done", report: ok ? "yes" : "no", usage: zeroUsage() };
      },
    });
    const { id, done } = rt.start({
      source: `host.spawn({ prompt: "a" }); host.spawn({ prompt: "b" }); await new Promise(() => {});`,
      origin: "t",
    });
    await waitUntil(() => asked === 2 && shown.length === 1);
    expect(rt.pause(id).ok).toBe(true);
    expect(signals[0]!.aborted).toBe(false);
    await delay(30);
    expect(shown).toHaveLength(1);
    resolvers[0]!(true);
    await delay(30);
    expect(shown).toHaveLength(1);
    expect(rt.resume(id).ok).toBe(true);
    await waitUntil(() => shown.length === 2);
    resolvers[1]!(true);
    await delay(20);
    // 继续之后脚本还在（它自己挂着），审批走完不等于运行结束，也不注入。
    expect(rt.list()[0]?.status).toBe("running");
    expect(rt.takeInjections()).toEqual([]);
    expect(rt.stop(id).ok).toBe(true);
    await done;
    expect(rt.list()[0]?.status).toBe("cancelled");
    expect(rt.takeInjections()).toEqual([]);
    expect(shown).toHaveLength(2);
  });

  test("#133 暂停仍算忙碌；停止才拆除且不注入；开关关掉时不能暂停", async () => {
    process.env[ENV_KEY] = "1";
    const home = tempHome();
    const rt = runtime({
      runAgent: () => new Promise<SpawnResult>(() => {}),
    });
    const { id } = rt.start({ source: "await host.spawn({ prompt: 'p' });", origin: "t" });
    await waitUntil(() => (rt.list()[0]?.inFlight ?? 0) === 1);
    expect(rt.pause(id).ok).toBe(true);
    expect(rt.runningCount()).toBe(1);
    expect(cwdSwitchBusyReason({ workflowRunning: rt.runningCount() })).toContain("工作流");
    expect(forkBusyReason({ workflowRunning: rt.runningCount() })).toContain("工作流");
    expect(forkBusyReason({ workflowRunning: rt.runningCount() })).not.toContain("/tasks");
    const exitUi = fakeUi();
    expect(blockWorkflowExit(exitUi)).toBe(true);
    expect(linesOf(exitUi)).toContain(`工作流 ${id}（已暂停）`);
    expect(linesOf(exitUi)).toContain("再执行一次同一退出动作");
    expect(rt.takeInjections()).toEqual([]);

    const c = cfg();
    const listed = fakeUi();
    await handleCommand("/workflows", commandCtx(c, listed));
    expect(linesOf(listed)).toContain("已暂停");
    expect(linesOf(listed)).toContain("/workflows pause");
    expect(linesOf(listed)).toContain("/workflows resume");
    const resumed = fakeUi();
    await handleCommand(`/workflows resume ${id}`, commandCtx(c, resumed));
    expect(linesOf(resumed)).toContain("已继续");
    expect(rt.list()[0]?.status).toBe("running");

    delete process.env[ENV_KEY];
    const off = fakeUi();
    await handleCommand(`/workflows pause ${id}`, commandCtx(c, off));
    expect(rt.list()[0]?.status).toBe("running");
    expect(linesOf(off)).toContain(WORKFLOWS_OFF_HINT);
    expect(linesOf(off)).not.toContain("/workflows pause");
    expect(linesOf(off)).not.toContain("已暂停");
    expect(existsSyncSafe(join(home, ".neo", "settings.json"))).toBe(false);

    process.env[ENV_KEY] = "1";
    const stopped = fakeUi();
    await handleCommand(`/workflows pause ${id}`, commandCtx(c, stopped));
    expect(rt.list()[0]?.status).toBe("paused");
    const stopUi = fakeUi();
    await handleCommand(`/workflows stop ${id}`, commandCtx(c, stopUi));
    expect(rt.list()[0]?.status).toBe("cancelled");
    expect(rt.runningCount()).toBe(0);
    expect(rt.takeInjections()).toEqual([]);
    expect(cwdSwitchBusyReason({ workflowRunning: rt.runningCount() })).toBeNull();
  });

  test("#133 快照能表达 paused；页脚键只在唯一能暂停或继续时出现", () => {
    const running = footerSnap("running", "wf-1");
    const paused = footerSnap("paused", "wf-2");
    const done = footerSnap("done", "wf-3");
    expect(visibleWorkflowFooterKey(true, [running])).toEqual({
      id: "wf-1",
      action: "pause",
      label: "Alt+P 暂停",
    });
    expect(visibleWorkflowFooterKey(true, [paused])).toEqual({
      id: "wf-2",
      action: "resume",
      label: "Alt+P 继续",
    });
    expect(visibleWorkflowFooterKey(true, [running, { ...running, id: "wf-9" }])).toBeNull();
    expect(visibleWorkflowFooterKey(true, [paused, { ...paused, id: "wf-8" }])).toBeNull();
    expect(visibleWorkflowFooterKey(true, [running, paused])).toBeNull();
    expect(visibleWorkflowFooterKey(true, [done])).toBeNull();
    expect(visibleWorkflowFooterKey(true, [])).toBeNull();
    expect(visibleWorkflowFooterKey(false, [running])).toBeNull();
    expect(visibleWorkflowFooterKey(false, [paused])).toBeNull();
    expect(formatStatusText([paused])).toContain("已暂停");
    expect(formatStatusText([paused])).not.toContain("Alt+P 暂停");
    expect(formatStatusText([paused])).not.toContain("Alt+P 继续");
    expect(formatStatusText([paused])).not.toContain("p 暂停");
    expect(formatStatusText([paused])).not.toContain("p 继续");
    expect(formatWorkflowLines([paused]).join("\n")).not.toContain("/workflows pause");
    expect(formatWorkflowLines([paused], { controls: true }).join("\n")).toContain("/workflows pause");
    expect(formatWorkflowLines([paused], { controls: true }).join("\n")).toContain("/workflows resume");
    expect(formatWorkflowLines([running], { controls: true }).join("\n")).toContain("运行中");
    expect(formatWorkflowLines([paused], { controls: true }).join("\n")).toContain("已暂停");
  });

  test("#141 只有未结束工作流时第一次拦住并列出，第二次放行；没有则不提示", () => {
    const idle = fakeUi();
    expect(listUnfinishedExit()).toEqual([]);
    expect(blockSessionExit(idle)).toBe(false);
    expect(idle.lines).toEqual([]);
    let shutdowns = 0;
    requestProcessExit(idle, () => { shutdowns += 1; });
    expect(shutdowns).toBe(1);

    const rt = runtime({ runAgent: () => new Promise<SpawnResult>(() => {}) });
    const done = rt.start({ source: "return 1", origin: "done" });
    rt.stop(done.id);
    const { id } = rt.start({ source: "await new Promise(() => {})", origin: "t" });
    const ui = fakeUi();
    expect(blockSessionExit(ui)).toBe(true);
    const text = expectExitWarning(ui);
    expect(text).toContain(`工作流 ${id}（运行中）`);
    expect(text).not.toContain(done.id);
    const before = ui.lines.length;
    expect(blockSessionExit(ui)).toBe(false);
    expect(ui.lines.length).toBe(before);
  });

  test("#141 paused 仍算未结束", () => {
    const rt = runtime({ runAgent: () => new Promise<SpawnResult>(() => {}) });
    const { id } = rt.start({ source: "await new Promise(() => {})", origin: "t" });
    expect(rt.pause(id).ok).toBe(true);
    expect(rt.runningCount()).toBe(1);
    const ui = fakeUi();
    expect(blockSessionExit(ui)).toBe(true);
    const text = expectExitWarning(ui);
    expect(text).toContain(`工作流 ${id}（已暂停）`);
    expect(blockSessionExit(ui)).toBe(false);
  });

  test("#141 只有运行中的后台 task 时拦住；已结束的不算", async () => {
    const done = controllableTask();
    done.tasks.launch({ prompt: "finished", ctx: {} as ToolCtx });
    done.finish("ok");
    await done.settled();
    const tasks = new BackgroundTasks({ run: () => new Promise<string>(() => {}) });
    trackExitCleanup(() => tasks.cancelAll());
    tasks.launch({ prompt: "still", ctx: {} as ToolCtx });
    tasks.launch({ prompt: "wiki", ctx: {} as ToolCtx, kind: "wiki" });
    bindExitGuardSources({ tasks: () => [...done.tasks.list(), ...tasks.list()] });
    const running = listUnfinishedExit().filter((item) => item.kind === "task");
    expect(running).toHaveLength(2);
    const ui = fakeUi();
    expect(blockSessionExit(ui)).toBe(true);
    const text = expectExitWarning(ui);
    expect(text).toContain("后台任务 bg-1（/tasks，运行中）");
    expect(text).toContain("后台任务 bg-2（/tasks，运行中）");
    expect(text).not.toContain("finished");
    expect(blockSessionExit(ui)).toBe(false);
  });

  test("#141 工作流和后台 task 都有时一起列出", () => {
    const rt = runtime({ runAgent: () => new Promise<SpawnResult>(() => {}) });
    const wf = rt.start({ source: "await new Promise(() => {})", origin: "t" });
    const tasks = new BackgroundTasks({ run: () => new Promise<string>(() => {}) });
    trackExitCleanup(() => tasks.cancelAll());
    const launched = tasks.launch({ prompt: "p", ctx: {} as ToolCtx });
    expect(launched.ok).toBe(true);
    if (!launched.ok) return;
    bindExitGuardSources({ tasks: () => tasks.list() });
    const ui = fakeUi();
    expect(blockSessionExit(ui)).toBe(true);
    const text = expectExitWarning(ui);
    expect(text).toContain(`工作流 ${wf.id}（运行中）`);
    expect(text).toContain(`后台任务 ${launched.job.id}（/tasks，运行中）`);
    expect(blockSessionExit(ui)).toBe(false);
  });

  test("#141 活着的 /ps /monitor /loop /drive 列入；cleanupEphemeral 之后不再拦", () => {
    const live = startLiveCleanupTargets();
    bindExitGuardSources(live.sources);
    const listed = listUnfinishedExit();
    expect(listed.map((item) => item.kind).sort()).toEqual(["drive", "loop", "monitor", "ps"]);
    const ui = fakeUi();
    expect(blockSessionExit(ui)).toBe(true);
    const text = expectExitWarning(ui);
    expect(text).toContain(`/ps ${live.shellId}`);
    expect(text).toContain(`/monitor ${live.monitorId}`);
    expect(text).toContain("/loop（运行中）");
    expect(text).toContain("/drive（运行中）");
    cleanupEphemeral({ loop: live.loop, drive: live.drive, shells: live.shells, monitors: live.monitors });
    expect(listUnfinishedExit()).toEqual([]);
    expect(blockSessionExit(fakeUi())).toBe(false);
  });

  test("#141 已退出的 /ps 不列入，超时仍在跑的 /ps 列入", async () => {
    const shells = new BackgroundShells();
    trackExitCleanup(() => shells.killAll());
    const finished = controllableProc();
    const adopted = shells.adopt(finished.proc, { command: "done", cwd: "/tmp" });
    expect(adopted.ok).toBe(true);
    if (!adopted.ok) return;
    finished.exit(0);
    const waited = await shells.wait(adopted.id, 1000);
    expect(waited.exited).toBe(true);
    const hanging = controllableProc();
    const promoted = shells.adopt(hanging.proc, { command: "long", cwd: "/tmp" });
    expect(promoted.ok).toBe(true);
    if (!promoted.ok) return;
    const timeout = await shells.wait(promoted.id, 5);
    expect(timeout).toEqual({ exited: false, code: null });
    bindExitGuardSources({ shells: () => shells.list() });
    const lines = listUnfinishedExit().map((item) => item.line);
    expect(lines.some((line) => line.includes(adopted.id))).toBe(false);
    expect(lines).toContain(`/ps ${promoted.id}（超时仍在运行）`);
    const ui = fakeUi();
    expect(blockSessionExit(ui)).toBe(true);
    expectExitWarning(ui);
  });

  test("#141 /exit 与 /quit 走同一确认；其它命令解除武装", async () => {
    const tasks = new BackgroundTasks({ run: () => new Promise<string>(() => {}) });
    trackExitCleanup(() => tasks.cancelAll());
    tasks.launch({ prompt: "p", ctx: {} as ToolCtx });
    bindExitGuardSources({ tasks: () => tasks.list() });
    const ui = fakeUi();
    let shutdowns = 0;
    const ctx = commandCtx(cfg(), ui);
    ctx.shutdown = () => { shutdowns += 1; };
    await handleCommand("/exit", ctx);
    expect(shutdowns).toBe(0);
    expectExitWarning(ui);
    await handleCommand("/help", ctx);
    const armedLines = ui.lines.length;
    await handleCommand("/quit", ctx);
    expect(shutdowns).toBe(0);
    expect(ui.lines.length).toBeGreaterThan(armedLines);
    await handleCommand("/quit", ctx);
    expect(shutdowns).toBe(1);
  });

  test("#141 空框 Ctrl+D：没有未结束项时一次退出；有项时第二次才退出", () => {
    const clear = fakeUi();
    const idle = makeExitComposer(clear);
    press(idle, { name: "d", ctrl: true });
    expect(idle.exits()).toBe(1);
    expect(clear.lines).toEqual([]);
    idle.stop();

    const tasks = new BackgroundTasks({ run: () => new Promise<string>(() => {}) });
    trackExitCleanup(() => tasks.cancelAll());
    tasks.launch({ prompt: "p", ctx: {} as ToolCtx });
    bindExitGuardSources({ tasks: () => tasks.list() });
    const ui = fakeUi();
    const busy = makeExitComposer(ui);
    press(busy, { name: "d", ctrl: true });
    expect(busy.exits()).toBe(0);
    expectExitWarning(ui);
    press(busy, { name: "d", ctrl: true });
    expect(busy.exits()).toBe(1);
    busy.stop();
  });

  test("#141 双击 Ctrl+C 只有会退出的那一下走确认；第一次语义不变", () => {
    const tasks = new BackgroundTasks({ run: () => new Promise<string>(() => {}) });
    trackExitCleanup(() => tasks.cancelAll());
    tasks.launch({ prompt: "p", ctx: {} as ToolCtx });
    bindExitGuardSources({ tasks: () => tasks.list() });
    const ui = fakeUi();
    const h = makeExitComposer(ui);
    h.composer.setBusy(true);
    typeExitText(h, "草稿");
    h.setNow(10_000);
    press(h, { name: "c", ctrl: true });
    expect(h.cancels()).toBe(1);
    expect(h.exits()).toBe(0);
    expect(h.composer.text).toBe("");
    expect(ui.lines).toEqual([]);
    h.setNow(10_100);
    press(h, { name: "c", ctrl: true });
    expect(h.exits()).toBe(0);
    expectExitWarning(ui);
    h.setNow(12_100);
    press(h, { name: "c", ctrl: true });
    expect(h.exits()).toBe(1);
    h.stop();
  });

  test("#141 /exit 与空框 Ctrl+D 共用同一次确认", async () => {
    const rt = runtime({ runAgent: () => new Promise<SpawnResult>(() => {}) });
    rt.start({ source: "await new Promise(() => {})", origin: "t" });
    const ui = fakeUi();
    let shutdowns = 0;
    const ctx = commandCtx(cfg(), ui);
    ctx.shutdown = () => { shutdowns += 1; };
    await handleCommand("/exit", ctx);
    expect(shutdowns).toBe(0);
    expectExitWarning(ui);
    const before = ui.lines.length;
    const h = makeExitComposer(ui);
    press(h, { name: "d", ctrl: true });
    expect(h.exits()).toBe(1);
    expect(ui.lines.length).toBe(before);
    h.stop();
  });

  test("#141 Esc 只取消当前 turn，不退出也不停止工作流", () => {
    const rt = runtime({ runAgent: () => new Promise<SpawnResult>(() => {}) });
    const { id } = rt.start({ source: "await new Promise(() => {})", origin: "t" });
    const ui = fakeUi();
    const h = makeExitComposer(ui);
    h.composer.setBusy(true);
    press(h, { name: "escape" });
    expect(h.cancels()).toBe(1);
    expect(h.exits()).toBe(0);
    expect(ui.lines).toEqual([]);
    expect(rt.list().find((run) => run.id === id)?.status).toBe("running");
    expect(blockSessionExit(ui)).toBe(true);
    h.stop();
  });

  test("#141 输入框非空时 Ctrl+D 不退出", () => {
    const tasks = new BackgroundTasks({ run: () => new Promise<string>(() => {}) });
    trackExitCleanup(() => tasks.cancelAll());
    tasks.launch({ prompt: "p", ctx: {} as ToolCtx });
    bindExitGuardSources({ tasks: () => tasks.list() });
    const ui = fakeUi();
    const h = makeExitComposer(ui);
    typeExitText(h, "ab");
    press(h, { name: "d", ctrl: true });
    expect(h.exits()).toBe(0);
    expect(ui.lines).toEqual([]);
    expect(h.composer.text).not.toBe("");
    h.stop();
  });

  test("#141 /exit 与 composer onExit 都走 requestProcessExit", () => {
    const workspace = readFileSync(join(import.meta.dir, "../src/cli/commandWorkspace.ts"), "utf8");
    const input = readFileSync(join(import.meta.dir, "../src/cli/inputLayer.ts"), "utf8");
    expect(workspace).toContain("requestProcessExit");
    expect(input).toContain("requestProcessExit");
  });
});

function footerSnap(status: WorkflowSnapshot["status"], id: string): WorkflowSnapshot {
  return {
    id,
    status,
    origin: "t",
    currentStage: "audit",
    stages: [],
    agents: [],
    inFlight: status === "running" ? 1 : 0,
    waiting: status === "paused" ? 1 : 0,
    waitingApproval: 0,
    cap: WORKFLOW_IN_FLIGHT_CAP,
    usage: zeroUsage(),
    elapsedMs: 1000,
    sourceChars: 12,
  };
}

function existsSyncSafe(path: string): boolean {
  try {
    return readFileSync(path, "utf8").length >= 0;
  } catch {
    return false;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(pred: () => boolean): Promise<void> {
  for (let i = 0; i < 50; i++) {
    if (pred()) return;
    await delay(10);
  }
  throw new Error("等待超时");
}

const neverStream = (async () => {
  throw new Error("不应请求模型");
}) as Agent extends never ? never : ConstructorParameters<typeof Agent>[0]["chatStream"];

function silent(): AgentIO {
  return {
    line() {},
    blank() {},
    info() {},
    warn() {},
    error() {},
    toolHeader() {},
    toolResult() {},
    indent: (body) => body,
    startSpinner() {},
    updateSpinner() {},
    stopSpinner() {},
    beginStream() {},
    writeStream() {},
    endStream() {},
    ensureStreamClosed() {},
    confirm: async () => true,
    get width() {
      return 80;
    },
  };
}

function makeCfg(dir: string): Config {
  const provider = {
    name: "p1",
    type: "openai" as const,
    baseUrl: "http://localhost:0",
    apiKey: "k",
    models: { default: "m", deep_reasoning: "m", balanced: "m", fast: "m" },
    maxTokens: 100,
    temperature: 0,
    contextWindow: 100_000,
  };
  return {
    providerName: "p1",
    providerType: "openai",
    apiKey: "k",
    baseUrl: "http://localhost:0",
    modelTier: "default",
    model: "m",
    providers: [provider],
    routes: {
      default: { provider: "p1", model: null, fallbackAllowed: true },
      deep_reasoning: { provider: "p1", model: null, fallbackAllowed: true },
      balanced: { provider: "p1", model: null, fallbackAllowed: true },
      fast: { provider: "p1", model: null, fallbackAllowed: true },
    },
    maxTokens: 100,
    temperature: 0,
    contextWindow: 100_000,
    globalDefaults: { maxTokens: 100, temperature: 0, contextWindow: 100_000 },
    compactThreshold: 0.8,
    maxToolIterations: 8,
    toolOutputLimit: 1000,
    cwd: dir,
    settingsPath: null,
    skillsStore: join(dir, "skills"),
    memory: { enabled: false, userLevelDir: join(dir, "mem"), userWikiDir: join(dir, "wiki"), journalDir: join(dir, "journal"), autoRecall: { enabled: false, maxTokens: 10, projectPages: 0, userPages: 0 }, autoCapture: { enabled: false, mode: "off", modelTier: "fast", maxOpsPerTurn: 0, maxPagesPerSession: 0, minConfidence: 1, minInferredConfidence: 1, journalRetentionDays: 1, flushTimeoutMs: 1 }, quiet: true },
  } as Config;
}
