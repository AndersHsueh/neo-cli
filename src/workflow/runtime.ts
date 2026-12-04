/**
 * 进程内工作流运行表（issue #129）。
 *
 * 与 BackgroundTasks 分开：不进 collectFinished，不占 bg-N，不改后台上限 3。
 * 脚本在主回合之外跑；结束（成功或失败）只注入一次，stop 不注入。
 * 暂停（#133）只停住 pump：不再派新的 spawn，在飞的不 abort，排队留下。
 */
import { SerialApprovalQueue } from "./approval.ts";
import { workflowScript } from "./scriptContext.ts";
import {
  WORKFLOW_IN_FLIGHT_CAP,
  addUsage,
  zeroUsage,
  type SpawnResult,
  type StageSnapshot,
  type WorkflowAgentJob,
  type WorkflowAgentSnapshot,
  type WorkflowSnapshot,
  type WorkflowUsage,
} from "./types.ts";

type RunStatus = WorkflowSnapshot["status"];
type AgentStatus = "queued" | "running" | "waiting_approval" | "done" | "error" | "cancelled";

interface AgentSlot {
  id: string;
  prompt: string;
  agent?: string;
  tier?: string;
  isolation?: string;
  stage: string;
  status: AgentStatus;
  usage: WorkflowUsage;
  report: string;
  error?: string;
  startedAt: number | null;
  finishedAt: number | null;
  controller: AbortController | null;
}

interface RunRecord {
  id: string;
  status: RunStatus;
  source: string;
  origin: string;
  currentStage: string;
  stages: string[];
  agents: AgentSlot[];
  usage: WorkflowUsage;
  startedAt: number;
  finishedAt: number | null;
  error?: string;
  resultText?: string;
  injected: boolean;
  controller: AbortController;
  agentSeq: number;
  pending: Set<Promise<SpawnResult>>;
}

interface Waiter {
  runId: string;
  slot: AgentSlot;
  resolve: () => void;
}

export interface WorkflowRunDeps {
  confirm: (question: string, signal?: AbortSignal) => Promise<boolean>;
  runAgent: (job: WorkflowAgentJob) => Promise<SpawnResult>;
  now?: () => number;
}

interface SpawnSpec {
  prompt: string;
  agent?: string;
  tier?: string;
  isolation?: string;
}

let active: WorkflowRuntime | null = null;

export function bindWorkflowRuntime(rt: WorkflowRuntime | null): void {
  active = rt;
}

export function activeWorkflowRuntime(): WorkflowRuntime | null {
  return active;
}

export function workflowRunningCount(): number {
  return active?.runningCount() ?? 0;
}

/** /cd 与 /fork 的忙碌文案：暂停与运行中分开数。没有运行时则都是 0。 */
export function workflowBusyCounts(): {
  workflowRunning: number;
  workflowOpen: { running: number; paused: number };
} {
  let running = 0;
  let paused = 0;
  for (const run of active?.list() ?? []) {
    if (run.status === "running") running += 1;
    else if (run.status === "paused") paused += 1;
  }
  return { workflowRunning: running + paused, workflowOpen: { running, paused } };
}

export class WorkflowRuntime {
  /** 打开成功的确认行只打一次。规划态先不打，离开规划后再打。 */
  enableAnnounced = false;
  private seq = 0;
  private readonly runs: RunRecord[] = [];
  private readonly injections: string[] = [];
  private readonly approvals = new SerialApprovalQueue();
  private readonly waiters: Waiter[] = [];
  private readonly now: () => number;

  constructor(private readonly deps: WorkflowRunDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  /** 暂停也算占用。结束（done / error / cancelled）才是 0。 */
  runningCount(): number {
    return this.runs.filter((r) => this.isOpen(r)).length;
  }

  /** 立刻返回 id。脚本自己的 Promise 不阻塞调用方。 */
  start(opts: { source: string; origin: string }): { id: string; done: Promise<void> } {
    this.seq += 1;
    const run: RunRecord = {
      id: `wf-${this.seq}`,
      status: "running",
      source: opts.source,
      origin: opts.origin,
      currentStage: "",
      stages: [],
      agents: [],
      usage: zeroUsage(),
      startedAt: this.now(),
      finishedAt: null,
      injected: false,
      controller: new AbortController(),
      agentSeq: 0,
      pending: new Set(),
    };
    this.runs.push(run);
    const done = this.execute(run).then(
      () => undefined,
      () => undefined,
    );
    return { id: run.id, done };
  }

  list(): WorkflowSnapshot[] {
    return [...this.runs].reverse().map((r) => this.snapshot(r));
  }

  /** 保存用。只返回已成功结束的那次源码。 */
  sourceFor(id: string): string | null {
    const run = this.runs.find((r) => r.id === id && r.status === "done");
    return run ? run.source : null;
  }

  takeInjections(): string[] {
    return this.injections.splice(0, this.injections.length);
  }

  stop(id?: string): { ok: true; id: string } | { ok: false; error: string } {
    const open = this.runs.filter((r) => this.isOpen(r));
    let run: RunRecord | undefined;
    if (!id) {
      if (open.length === 1) run = open[0];
      else if (open.length === 0) return { ok: false, error: "没有正在运行的工作流。" };
      else return { ok: false, error: `有 ${open.length} 个工作流未结束，请指定 id：/workflows stop <id>` };
    } else {
      run = this.runs.find((r) => r.id === id);
      if (!run) return { ok: false, error: `没有工作流 ${id}。` };
      if (!this.isOpen(run)) return { ok: false, error: `${id} 不在运行（${run.status}）。` };
    }
    this.cancelRun(run!);
    return { ok: true, id: run!.id };
  }

  /**
   * 不再派新的 spawn。在飞的子代理跑完，不 abort。
   * 排队的留在队里。已经弹出的审批走完；还没弹出的先不弹。
   */
  pause(id?: string): { ok: true; id: string } | { ok: false; error: string } {
    const running = this.runs.filter((r) => r.status === "running");
    let run: RunRecord | undefined;
    if (!id) {
      if (running.length === 1) run = running[0];
      else if (running.length === 0) {
        if (this.runs.some((r) => r.status === "paused")) {
          return { ok: false, error: "没有正在派发的工作流。已暂停的用 /workflows resume。" };
        }
        return { ok: false, error: "没有正在运行的工作流。" };
      } else {
        return { ok: false, error: `有 ${running.length} 个工作流在跑，请指定 id：/workflows pause <id>` };
      }
    } else {
      run = this.runs.find((r) => r.id === id);
      if (!run) return { ok: false, error: `没有工作流 ${id}。` };
      if (run.status === "paused") return { ok: false, error: `${id} 已经暂停。` };
      if (run.status !== "running") return { ok: false, error: `${id} 不在运行（${run.status}）。` };
    }
    run!.status = "paused";
    this.approvals.hold(run!.id);
    return { ok: true, id: run!.id };
  }

  /** 恢复 pump，继续派出这个 run 里排队的子代理。 */
  resume(id?: string): { ok: true; id: string } | { ok: false; error: string } {
    const paused = this.runs.filter((r) => r.status === "paused");
    let run: RunRecord | undefined;
    if (!id) {
      if (paused.length === 1) run = paused[0];
      else if (paused.length === 0) return { ok: false, error: "没有已暂停的工作流。" };
      else return { ok: false, error: `有 ${paused.length} 个工作流已暂停，请指定 id：/workflows resume <id>` };
    } else {
      run = this.runs.find((r) => r.id === id);
      if (!run) return { ok: false, error: `没有工作流 ${id}。` };
      if (run.status === "running") return { ok: false, error: `${id} 正在运行，没有暂停。` };
      if (run.status !== "paused") return { ok: false, error: `${id} 不在暂停（${run.status}）。` };
    }
    run!.status = "running";
    this.approvals.release(run!.id);
    this.pump();
    return { ok: true, id: run!.id };
  }

  /**
   * 主会话工具确认、已保存 /name 的确认，与子代理审批共用这一条队列。
   * 叶子仍是构造时传入的 confirm（真正的 [y/N]），这里不再套一层。
   */
  confirmShared(question: string, signal?: AbortSignal): Promise<boolean> {
    return this.approvals.request("session", question, signal, this.deps.confirm);
  }

  private isOpen(run: RunRecord): boolean {
    return run.status === "running" || run.status === "paused";
  }

  private cancelRun(run: RunRecord): void {
    if (!this.isOpen(run)) return;
    run.status = "cancelled";
    run.finishedAt = this.now();
    this.haltAgents(run);
  }

  /** 停脚本、停在飞子代理、丢掉还没弹出的审批、唤醒在飞名额排队。不改调用方已经写好的终态。 */
  private haltAgents(run: RunRecord): void {
    this.approvals.dropRun(run.id);
    if (!run.controller.signal.aborted) run.controller.abort();
    for (const agent of run.agents) {
      if (agent.status === "queued" || agent.status === "running" || agent.status === "waiting_approval") {
        agent.status = "cancelled";
      }
      agent.controller?.abort();
    }
    this.releaseWaiters(run.id);
    this.pump();
  }

  private async execute(run: RunRecord): Promise<void> {
    await workflowScript.run(true, async () => {
      let fn: (host: unknown, console: unknown) => Promise<unknown>;
      try {
        const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
          ...args: string[]
        ) => (host: unknown, console: unknown) => Promise<unknown>;
        fn = new AsyncFunction("host", "console", run.source);
      } catch (e) {
        this.fail(run, `语法错误：${(e as Error).message}`);
        return;
      }
      const logs: string[] = [];
      const host = {
        spawn: (input: unknown) => this.spawn(run, input),
        stage: (name: unknown) => this.stage(run, name),
      };
      const consoleProxy = makeConsole(logs);
      const signal = run.controller.signal;
      const abortPromise = new Promise<never>((_, reject) => {
        const fail = (): void => {
          const err = new Error("工作流已停止");
          err.name = "AbortError";
          reject(err);
        };
        if (signal.aborted) fail();
        else signal.addEventListener("abort", fail, { once: true });
      });
      abortPromise.catch(() => {});
      try {
        const value = await Promise.race([fn(host, consoleProxy), abortPromise]);
        // status 会在 await 期间被 pause / stop 改掉，收窄留不住，每次重新读。
        const statusAfterScript = run.status as RunStatus;
        if (statusAfterScript === "cancelled" || signal.aborted) {
          this.cancelRun(run);
          return;
        }
        if (run.pending.size > 0) await Promise.allSettled([...run.pending]);
        const statusAfterAgents = run.status as RunStatus;
        if (statusAfterAgents === "cancelled" || statusAfterAgents === "error" || signal.aborted) {
          if (statusAfterAgents !== "error") this.cancelRun(run);
          return;
        }
        if (statusAfterAgents !== "running" && statusAfterAgents !== "paused") return;
        run.status = "done";
        run.finishedAt = this.now();
        run.resultText = formatReturn(value);
        this.inject(run);
      } catch (e) {
        if (run.status === "cancelled" || signal.aborted || (e as Error)?.name === "AbortError") {
          this.cancelRun(run);
          return;
        }
        this.fail(run, (e as Error)?.message ?? String(e));
      }
    });
  }

  /**
   * 脚本失败不能比 stop 松：先拆掉在飞子代理和还没弹出的审批，再注入一次。
   * 状态保持 error，不改成 cancelled，也不注入第二次。
   */
  private fail(run: RunRecord, reason: string): void {
    if (!this.isOpen(run) || run.injected) return;
    run.status = "error";
    run.error = reason;
    run.finishedAt = this.now();
    this.haltAgents(run);
    this.inject(run);
  }

  private inject(run: RunRecord): void {
    if (run.injected || run.status === "cancelled" || this.isOpen(run)) return;
    run.injected = true;
    const body =
      run.status === "done"
        ? (run.resultText ?? "(脚本没有 return)")
        : `失败：${run.error ?? "未知错误"}`;
    const usage = run.usage;
    this.injections.push(
      `<工作流结果 id="${run.id}" status="${run.status}">\n${body}\n用量: prompt ${usage.prompt} / completion ${usage.completion} / thinking ${usage.thinking}\n</工作流结果>`,
    );
  }

  private stage(run: RunRecord, name: unknown): void {
    if (!this.isOpen(run)) throw new Error("工作流已停止");
    const text = typeof name === "string" ? name.trim() : "";
    if (!text) throw new Error("stage 需要非空名字");
    if (!run.stages.includes(text)) run.stages.push(text);
    run.currentStage = text;
  }

  private spawn(run: RunRecord, input: unknown): Promise<SpawnResult> & { id: string } {
    const spec = readSpawn(input);
    run.agentSeq += 1;
    const slot: AgentSlot = {
      id: `${run.id}/a-${run.agentSeq}`,
      prompt: spec.ok ? spec.spec.prompt : "",
      stage: run.currentStage,
      status: "queued",
      usage: zeroUsage(),
      report: "",
      startedAt: null,
      finishedAt: null,
      controller: null,
      ...(spec.ok && spec.spec.agent ? { agent: spec.spec.agent } : {}),
      ...(spec.ok && spec.spec.tier ? { tier: spec.spec.tier } : {}),
      ...(spec.ok && spec.spec.isolation ? { isolation: spec.spec.isolation } : {}),
    };
    run.agents.push(slot);
    const promise = spec.ok
      ? this.launch(run, slot, spec.spec)
      : Promise.resolve<SpawnResult>({ status: "error", report: spec.error, usage: zeroUsage() }).then((r) => {
          slot.status = "error";
          slot.error = spec.error;
          slot.report = spec.error;
          slot.finishedAt = this.now();
          return r;
        });
    if (spec.ok) run.pending.add(promise);
    promise.finally(() => {
      run.pending.delete(promise);
    });
    return Object.assign(promise, { id: slot.id });
  }

  private async launch(run: RunRecord, slot: AgentSlot, spec: SpawnSpec): Promise<SpawnResult> {
    const granted = await this.acquire(run, slot);
    if (!granted || run.controller.signal.aborted || !this.isOpen(run)) {
      slot.status = "cancelled";
      slot.finishedAt = this.now();
      return { status: "cancelled", report: "", usage: slot.usage };
    }
    const ac = new AbortController();
    slot.controller = ac;
    const onRunAbort = (): void => ac.abort();
    run.controller.signal.addEventListener("abort", onRunAbort, { once: true });
    const approve = async (tool: string, detail: string, signal?: AbortSignal): Promise<boolean> => {
      if (ac.signal.aborted || signal?.aborted || !this.isOpen(run)) return false;
      slot.status = "waiting_approval";
      try {
        return await this.approvals.request(
          slot.id,
          `${slot.id} ${tool} — ${detail}`,
          signal ?? ac.signal,
          this.deps.confirm,
        );
      } finally {
        if (slot.status === "waiting_approval") slot.status = "running";
      }
    };
    try {
      const result = await this.deps.runAgent({
        id: slot.id,
        prompt: spec.prompt,
        signal: ac.signal,
        approve,
        ...(spec.agent ? { agent: spec.agent } : {}),
        ...(spec.tier ? { tier: spec.tier } : {}),
        ...(spec.isolation ? { isolation: spec.isolation } : {}),
      });
      slot.usage = result.usage;
      addUsage(run.usage, result.usage);
      slot.report = result.report;
      // run.status 会在 await 期间被 stop 改掉；这里按当前值读，不沿用进入 await 前的收窄。
      const runNow = run.status as RunStatus;
      slot.status = runNow === "cancelled" || ac.signal.aborted ? "cancelled" : result.status;
      if (result.status === "error") slot.error = result.report;
      const reported = slot.status === "cancelled" ? "cancelled" : result.status;
      return { status: reported, report: result.report, usage: result.usage };
    } catch (e) {
      if ((run.status as RunStatus) === "cancelled" || ac.signal.aborted) {
        slot.status = "cancelled";
        return { status: "cancelled", report: "", usage: slot.usage };
      }
      const message = (e as Error)?.message ?? String(e);
      slot.status = "error";
      slot.error = message;
      return { status: "error", report: message, usage: slot.usage };
    } finally {
      run.controller.signal.removeEventListener("abort", onRunAbort);
      if (slot.status === "running" || slot.status === "waiting_approval") slot.status = "done";
      slot.finishedAt = this.now();
      this.pump();
    }
  }

  private inFlight(run: RunRecord): number {
    return run.agents.filter((a) => a.status === "running" || a.status === "waiting_approval").length;
  }

  /** 在飞上限是整个运行时共用的 5，不是每个 run 各 5。 */
  private inFlightTotal(): number {
    let n = 0;
    for (const run of this.runs) n += this.inFlight(run);
    return n;
  }

  private async acquire(run: RunRecord, slot: AgentSlot): Promise<boolean> {
    if (!this.isOpen(run)) return false;
    // 暂停时即使名额有空也不派，留在队里等 resume。
    if (run.status === "running" && this.inFlightTotal() < WORKFLOW_IN_FLIGHT_CAP) {
      slot.status = "running";
      slot.startedAt = this.now();
      return true;
    }
    slot.status = "queued";
    await new Promise<void>((resolve) => {
      this.waiters.push({ runId: run.id, slot, resolve });
    });
    if ((run.status as RunStatus) !== "running") return false;
    // pump 可能已经把排队的代理标成 running。
    if ((slot.status as AgentStatus) !== "running") {
      slot.status = "running";
      slot.startedAt = slot.startedAt ?? this.now();
    }
    return true;
  }

  private pump(): void {
    let i = 0;
    while (this.inFlightTotal() < WORKFLOW_IN_FLIGHT_CAP && i < this.waiters.length) {
      const waiter = this.waiters[i]!;
      const run = this.runs.find((r) => r.id === waiter.runId);
      if (!run || !this.isOpen(run)) {
        this.waiters.splice(i, 1);
        waiter.resolve();
        continue;
      }
      if (run.status === "paused") {
        i += 1;
        continue;
      }
      this.waiters.splice(i, 1);
      waiter.slot.status = "running";
      waiter.slot.startedAt = this.now();
      waiter.resolve();
    }
  }

  private releaseWaiters(runId: string): void {
    for (let i = this.waiters.length - 1; i >= 0; i--) {
      const waiter = this.waiters[i]!;
      if (waiter.runId !== runId) continue;
      this.waiters.splice(i, 1);
      waiter.resolve();
    }
  }

  private snapshot(run: RunRecord): WorkflowSnapshot {
    const stages: StageSnapshot[] = [];
    const names = [...run.stages];
    for (const agent of run.agents) {
      if (agent.stage && !names.includes(agent.stage)) names.push(agent.stage);
    }
    if (names.length === 0 && run.agents.length > 0) names.push("（未分阶段）");
    for (const name of names) {
      const group = run.agents.filter((a) => (a.stage || "（未分阶段）") === name);
      const usage = zeroUsage();
      for (const agent of group) addUsage(usage, agent.usage);
      stages.push({
        name,
        running: group.filter((a) => a.status === "running").length,
        waiting: group.filter((a) => a.status === "queued").length,
        waitingApproval: group.filter((a) => a.status === "waiting_approval").length,
        done: group.filter((a) => a.status === "done").length,
        error: group.filter((a) => a.status === "error").length,
        cancelled: group.filter((a) => a.status === "cancelled").length,
        usage,
      });
    }
    const agents: WorkflowAgentSnapshot[] = run.agents.map((agent) => ({
      id: agent.id,
      status: agent.status,
      stage: agent.stage,
      ...(agent.agent ? { agent: agent.agent } : {}),
    }));
    return {
      id: run.id,
      status: run.status,
      origin: run.origin,
      currentStage: run.currentStage,
      stages,
      agents,
      inFlight: this.inFlight(run),
      waiting: run.agents.filter((a) => a.status === "queued").length,
      waitingApproval: run.agents.filter((a) => a.status === "waiting_approval").length,
      cap: WORKFLOW_IN_FLIGHT_CAP,
      usage: { ...run.usage },
      elapsedMs: (run.finishedAt ?? this.now()) - run.startedAt,
      ...(run.error ? { error: run.error } : {}),
      sourceChars: run.source.length,
    };
  }
}

function readSpawn(input: unknown): { ok: true; spec: SpawnSpec } | { ok: false; error: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "spawn 需要对象 { prompt, agent?, tier?, isolation? }" };
  }
  const obj = input as Record<string, unknown>;
  const prompt = typeof obj["prompt"] === "string" ? obj["prompt"].trim() : "";
  if (!prompt) return { ok: false, error: "spawn 需要非空 prompt" };
  const spec: SpawnSpec = { prompt };
  if (typeof obj["agent"] === "string" && obj["agent"].trim()) spec.agent = obj["agent"].trim();
  if (typeof obj["tier"] === "string" && obj["tier"].trim()) spec.tier = obj["tier"].trim();
  if (typeof obj["isolation"] === "string" && obj["isolation"].trim()) spec.isolation = obj["isolation"].trim();
  return { ok: true, spec };
}

function formatReturn(value: unknown): string {
  if (value === undefined) return "(脚本没有 return)";
  if (typeof value === "string") return clip(value);
  try {
    const text = JSON.stringify(value);
    return clip(text ?? String(value));
  } catch {
    return clip(String(value));
  }
}

function clip(text: string): string {
  if (text.length <= 8_000) return text;
  return `${text.slice(0, 8_000)}\n…（已截断，原长 ${text.length} 字符）`;
}

function makeConsole(lines: string[]): Record<string, (...args: unknown[]) => void> {
  const push = (...args: unknown[]): void => {
    lines.push(args.map((a) => (typeof a === "string" ? a : safe(a))).join(" "));
  };
  return { log: push, info: push, warn: push, error: push, debug: push };
}

function safe(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
