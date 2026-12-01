/**
 * issue #134：协议只读工作流快照与 TUI 同源。
 *
 * 快照来自含 #129 / #133 的运行时，不扫 ~/.neo 猜进度，不写 settings.json，
 * 也不提供打开开关的控件。paused、pause、resume、stop、save、
 * 等待审批、等待在飞名额、已存命令是否出现，都要能表达。
 */
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Config } from "../src/config.ts";
import { workflowMenuEntries } from "../src/workflow/command.ts";
import { WORKFLOWS_ENV, WORKFLOWS_OFF_HINT } from "../src/workflow/flag.ts";
import {
  applyWorkflowProtocolControl,
  readWorkflowProtocolSnapshot,
  WORKFLOW_SNAPSHOT_VERSION,
} from "../src/workflow/protocol.ts";
import { bindWorkflowRuntime, WorkflowRuntime } from "../src/workflow/runtime.ts";
import { saveWorkflowFile } from "../src/workflow/store.ts";
import { WORKFLOW_IN_FLIGHT_CAP, zeroUsage, type SpawnResult } from "../src/workflow/types.ts";
import { formatStatusText, formatWorkflowLines } from "../src/workflow/view.ts";

const savedEnv = process.env[WORKFLOWS_ENV];
const savedHome = process.env["HOME"];

afterEach(() => {
  bindWorkflowRuntime(null);
  if (savedEnv === undefined) delete process.env[WORKFLOWS_ENV];
  else process.env[WORKFLOWS_ENV] = savedEnv;
  if (savedHome === undefined) delete process.env["HOME"];
  else process.env["HOME"] = savedHome;
});

const interactive = { nonInteractive: false, isSubagent: false, planning: false };

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), "neo-134-home-"));
  mkdirSync(join(home, ".neo"), { recursive: true });
  process.env["HOME"] = home;
  return home;
}

function cfg(): Config {
  return {
    cwd: mkdtempSync(join(tmpdir(), "neo-134-cwd-")),
    settingsPath: null,
    experimental: {},
    skillsStore: mkdtempSync(join(tmpdir(), "neo-134-skills-")),
  } as Config;
}

function runtime(over: Partial<ConstructorParameters<typeof WorkflowRuntime>[0]> = {}): WorkflowRuntime {
  const rt = new WorkflowRuntime({
    confirm: async () => true,
    runAgent: async () => ({ status: "done", report: "ok", usage: zeroUsage() }),
    ...over,
  });
  bindWorkflowRuntime(rt);
  return rt;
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

test("#134 快照与 TUI 列表同源：在飞、等待名额、阶段、本 run token，且没有打开开关的控件", async () => {
  process.env[WORKFLOWS_ENV] = "1";
  const home = tempHome();
  writeFileSync(join(home, ".neo", "fake-progress.json"), "FAKE_PROGRESS", "utf8");
  const gate = deferred<void>();
  const rt = runtime({
    runAgent: async (job) => {
      if (job.prompt === "done") {
        return { status: "done", report: "ok", usage: { prompt: 2, completion: 3, thinking: 1 } };
      }
      await gate.promise;
      return { status: "done", report: "ok", usage: zeroUsage() };
    },
  });
  const { id, done } = rt.start({
    source:
      `host.stage("audit");` +
      `host.spawn({ prompt: "done", agent: "scribe" });` +
      `for (let i = 0; i < 6; i++) host.spawn({ prompt: "q" + i });` +
      `await new Promise(() => {});`,
    origin: "run_workflow",
  });
  await waitUntil(() => {
    const snap = rt.list()[0];
    return snap?.waiting === 1 && snap.inFlight === 5 && snap.currentStage === "audit";
  });
  const listed = rt.list()[0]!;
  const proto = readWorkflowProtocolSnapshot(cfg(), interactive);
  const run = proto.runs[0]!;
  expect(proto.v).toBe(WORKFLOW_SNAPSHOT_VERSION);
  expect(proto.exposed).toBe(true);
  expect(run.id).toBe(listed.id);
  expect(run.status).toBe(listed.status);
  expect(run.origin).toBe(listed.origin);
  expect(run.currentStage).toBe("audit");
  expect(run.stages).toEqual(listed.stages);
  expect(run.agents).toEqual(listed.agents);
  expect(run.agents.filter((a) => a.status === "queued")).toHaveLength(1);
  expect(run.agents.filter((a) => a.status === "running")).toHaveLength(5);
  expect(run.agents.some((a) => a.agent === "scribe" && a.status === "done")).toBe(true);
  expect(run.inFlight).toBe(5);
  expect(run.waiting).toBe(1);
  expect(run.cap).toBe(WORKFLOW_IN_FLIGHT_CAP);
  expect(run.usage).toEqual({ prompt: 2, completion: 3, thinking: 1 });
  expect(run.controls).toEqual({ stop: true, pause: true, resume: false, save: false });
  expect(formatWorkflowLines([listed]).join("\n")).toContain("在飞 5 / 等待 1 / 上限 5");
  expect(formatWorkflowLines([listed]).join("\n")).toContain("阶段 audit");
  const text = JSON.stringify(proto);
  expect(text).not.toContain("FAKE_PROGRESS");
  expect(text).not.toContain("settings");
  expect(text).not.toContain("enable");
  expect("enable" in proto).toBe(false);
  expect(existsSync(join(home, ".neo", "settings.json"))).toBe(false);
  gate.resolve();
  rt.stop(id);
  await done;
});

test("#134 同一时间只有一次 confirm，其余代理在快照里是等待审批", async () => {
  process.env[WORKFLOWS_ENV] = "1";
  let inConfirm = 0;
  let maxConfirm = 0;
  const hold = deferred<boolean>();
  const rt = runtime({
    confirm: async () => {
      inConfirm += 1;
      maxConfirm = Math.max(maxConfirm, inConfirm);
      const answer = await hold.promise;
      inConfirm -= 1;
      return answer;
    },
    runAgent: async (job) => {
      const ok = await job.approve("shell", "ls", job.signal);
      return { status: "done", report: ok ? "yes" : "no", usage: zeroUsage() };
    },
  });
  const { done } = rt.start({
    source: `await Promise.all([host.spawn({ prompt: "a" }), host.spawn({ prompt: "b" })]); return "ok";`,
    origin: "t",
  });
  await waitUntil(() => (rt.list()[0]?.waitingApproval ?? 0) === 2);
  expect(maxConfirm).toBe(1);
  expect(inConfirm).toBe(1);
  const proto = readWorkflowProtocolSnapshot(cfg(), interactive);
  const agents = proto.runs[0]!.agents;
  expect(agents.filter((a) => a.status === "waiting_approval")).toHaveLength(2);
  expect(proto.runs[0]!.waitingApproval).toBe(2);
  hold.resolve(true);
  await done;
  expect(maxConfirm).toBe(1);
});

test("#134 协议 pause / resume / stop 改的是同一份运行时，关着开关不能暂停，停止仍然可以", async () => {
  process.env[WORKFLOWS_ENV] = "1";
  const home = tempHome();
  const rt = runtime({
    runAgent: () => new Promise<SpawnResult>(() => {}),
  });
  const { id } = rt.start({
    source: `host.spawn({ prompt: "hold" }); await new Promise(() => {});`,
    origin: "t",
  });
  await waitUntil(() => rt.list()[0]?.inFlight === 1);
  const c = cfg();
  const paused = applyWorkflowProtocolControl("pause", { id }, c);
  expect(paused).toEqual({ ok: true, id });
  let proto = readWorkflowProtocolSnapshot(cfg(), interactive);
  expect(proto.runs[0]?.status).toBe("paused");
  expect(proto.runs[0]?.controls).toEqual({ stop: true, pause: false, resume: true, save: false });
  expect(formatStatusText(rt.list())).toContain("已暂停");
  expect(rt.list()[0]?.status).toBe("paused");
  const resumed = applyWorkflowProtocolControl("resume", { id }, c);
  expect(resumed).toEqual({ ok: true, id });
  expect(rt.list()[0]?.status).toBe("running");
  proto = readWorkflowProtocolSnapshot(c, interactive);
  expect(proto.runs[0]?.status).toBe("running");
  expect(proto.runs[0]?.controls).toEqual({ stop: true, pause: true, resume: false, save: false });
  expect(applyWorkflowProtocolControl("pause", { id }, c)).toEqual({ ok: true, id });
  expect(rt.list()[0]?.status).toBe("paused");

  delete process.env[WORKFLOWS_ENV];
  const blocked = applyWorkflowProtocolControl("resume", { id }, c);
  expect(blocked).toEqual({ ok: false, error: WORKFLOWS_OFF_HINT });
  expect(rt.list()[0]?.status).toBe("paused");
  proto = readWorkflowProtocolSnapshot(cfg(), interactive);
  expect(proto.exposed).toBe(false);
  expect(proto.runs).toHaveLength(1);
  expect(proto.runs[0]?.controls.pause).toBe(false);
  expect(proto.runs[0]?.controls.resume).toBe(false);
  expect(proto.runs[0]?.controls.stop).toBe(true);
  expect(proto.savedCommands).toEqual([]);

  const stopped = applyWorkflowProtocolControl("stop", { id }, c);
  expect(stopped).toEqual({ ok: true, id });
  expect(rt.list()[0]?.status).toBe("cancelled");
  expect(rt.takeInjections()).toEqual([]);
  expect(existsSync(join(home, ".neo", "settings.json"))).toBe(false);
});

test("#134 已存命令只在开关暴露时出现；save 走同一条保存，不写 settings", async () => {
  process.env[WORKFLOWS_ENV] = "1";
  const home = tempHome();
  const c = cfg();
  const planted = saveWorkflowFile({
    apiVersion: 1,
    name: "audit",
    source: "return 1",
    savedAt: "t",
  });
  expect(planted.ok).toBe(true);
  let proto = readWorkflowProtocolSnapshot(c, interactive);
  expect(proto.savedCommands).toEqual(["audit"]);
  expect(proto.savedCommands).toEqual(workflowMenuEntries(c, false).map((e) => e.name));
  proto = readWorkflowProtocolSnapshot(c, { ...interactive, planning: true });
  expect(proto.exposed).toBe(false);
  expect(proto.savedCommands).toEqual([]);
  expect(workflowMenuEntries(c, true)).toEqual([]);
  expect(existsSync(join(home, ".neo", "workflows", "audit.json"))).toBe(true);

  const rt = runtime({
    runAgent: async () => ({ status: "done", report: "ok", usage: { prompt: 4, completion: 0, thinking: 0 } }),
  });
  const { id, done } = rt.start({
    source: `await host.spawn({ prompt: "ship" }); return "FROM_PROTOCOL";`,
    origin: "run_workflow",
  });
  await done;
  expect(rt.list()[0]?.usage).toEqual({ prompt: 4, completion: 0, thinking: 0 });
  const bad = applyWorkflowProtocolControl("save", { id, name: "help" }, c);
  expect(bad.ok).toBe(false);
  if (!bad.ok) expect(bad.error).toContain("内置命令");
  const saved = applyWorkflowProtocolControl("save", { id, name: "ship" }, c);
  expect(saved.ok).toBe(true);
  proto = readWorkflowProtocolSnapshot(c, interactive);
  expect(proto.runs[0]?.status).toBe("done");
  expect(proto.runs[0]?.controls.save).toBe(true);
  expect(proto.savedCommands).toEqual(["audit", "ship"]);
  expect(existsSync(join(home, ".neo", "settings.json"))).toBe(false);

  delete process.env[WORKFLOWS_ENV];
  const off = applyWorkflowProtocolControl("save", { id, name: "other" }, c);
  expect(off).toEqual({ ok: false, error: WORKFLOWS_OFF_HINT });
  expect(existsSync(join(home, ".neo", "workflows", "other.json"))).toBe(false);
  expect(readWorkflowProtocolSnapshot(c, interactive).savedCommands).toEqual([]);
});

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
