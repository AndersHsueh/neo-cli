/**
 * 只读工作流协议快照（issue #134）。
 *
 * 与 TUI 同源：run 来自 WorkflowRuntime.list()，开关用 workflowsExposed / workflowsEnabled，
 * 已存命令名用 workflowSavedCommandNames（菜单走同一道门）。
 * 不扫描磁盘猜进度，不写 settings.json，也没有打开开关的控件。
 *
 * Hub 以后把这份 JSON 放进追加命令 workflow.snapshot。
 * pause / resume / stop / save 调 applyWorkflowProtocolControl，
 * 不要另写一套编排，也不要包一层 `neo` / `neo acp`。
 * 审批卡仍是会话里那一张；快照里其余代理只报 waiting_approval，不要按代理再画卡。
 */
import type { Config } from "../config.ts";
import { COMMANDS } from "../input/commands.ts";
import { isValidSkillName } from "../skills.ts";
import { WORKFLOWS_OFF_HINT, workflowsEnabled, workflowsExposed } from "./flag.ts";
import { activeWorkflowRuntime } from "./runtime.ts";
import { listSavedWorkflowNames, saveWorkflowFile } from "./store.ts";
import { WORKFLOW_API_VERSION, type WorkflowSnapshot, type WorkflowUsage } from "./types.ts";

/** 快照代数。只加字段，不改已有字段的意思。 */
export const WORKFLOW_SNAPSHOT_VERSION = 1;

export interface WorkflowSessionFlags {
  nonInteractive: boolean;
  isSubagent: boolean;
  planning: boolean;
}

export interface WorkflowProtocolControls {
  stop: boolean;
  pause: boolean;
  resume: boolean;
  save: boolean;
}

export interface WorkflowProtocolRun {
  id: string;
  status: WorkflowSnapshot["status"];
  origin: string;
  currentStage: string;
  stages: WorkflowSnapshot["stages"];
  agents: WorkflowSnapshot["agents"];
  inFlight: number;
  waiting: number;
  waitingApproval: number;
  cap: number;
  usage: WorkflowUsage;
  elapsedMs: number;
  error?: string;
  controls: WorkflowProtocolControls;
}

export interface WorkflowProtocolSnapshot {
  v: typeof WORKFLOW_SNAPSHOT_VERSION;
  exposed: boolean;
  runs: WorkflowProtocolRun[];
  savedCommands: string[];
}

export type WorkflowProtocolAction = "stop" | "pause" | "resume" | "save";

export type WorkflowProtocolResult = { ok: true; id: string } | { ok: false; error: string };

/** 关着、非交互、子代理、规划态：名字不出现。菜单用同一函数。 */
export function workflowSavedCommandNames(cfg: Config, session: WorkflowSessionFlags): string[] {
  if (!workflowsExposed(cfg, session)) return [];
  return listSavedWorkflowNames();
}

/** 读当前运行时。进度不来自磁盘。 */
export function readWorkflowProtocolSnapshot(cfg: Config, session: WorkflowSessionFlags): WorkflowProtocolSnapshot {
  const enabled = workflowsEnabled(cfg);
  const runs = activeWorkflowRuntime()?.list() ?? [];
  return {
    v: WORKFLOW_SNAPSHOT_VERSION,
    exposed: workflowsExposed(cfg, session),
    runs: runs.map((run) => protocolRun(run, enabled)),
    savedCommands: workflowSavedCommandNames(cfg, session),
  };
}

/**
 * 控制走运行时自己的 pause / resume / stop，保存走 saveNamedWorkflow。
 * 开关关掉时只允许 stop（和 /workflows 一样）。不写 settings.json。
 */
export function applyWorkflowProtocolControl(
  action: WorkflowProtocolAction,
  args: { id?: string; name?: string },
  cfg: Config,
  nameTaken?: (name: string) => string | null,
): WorkflowProtocolResult {
  const enabled = workflowsEnabled(cfg);
  if (action !== "stop" && !enabled) return { ok: false, error: WORKFLOWS_OFF_HINT };
  const rt = activeWorkflowRuntime();
  if (!rt) return { ok: false, error: "当前会话没有工作流运行时。" };
  if (action === "pause") return rt.pause(args.id);
  if (action === "resume") return rt.resume(args.id);
  if (action === "stop") return rt.stop(args.id);
  const tokens = args.name ? (args.id ? [args.id, args.name] : [args.name]) : [];
  const saved = saveNamedWorkflow({
    tokens,
    runs: rt.list(),
    sourceFor: (id) => rt.sourceFor(id),
    ...(nameTaken ? { nameTaken } : {}),
  });
  if (!saved.ok) return saved;
  return { ok: true, id: saved.id };
}

/** /workflows save 与协议 save 共用。成功才写 ~/.neo/workflows，不写 settings。 */
export function saveNamedWorkflow(opts: {
  tokens: string[];
  runs: readonly WorkflowSnapshot[];
  sourceFor: (id: string) => string | null;
  nameTaken?: (name: string) => string | null;
}): { ok: true; id: string; name: string; path: string } | { ok: false; error: string } {
  const { tokens, runs } = opts;
  let id = "";
  let name = "";
  if (tokens.length === 1) {
    const done = runs.filter((r) => r.status === "done");
    if (done.length !== 1) {
      return { ok: false, error: "用法：/workflows save <id> <name>（有多个已完成的运行时必须写 id）" };
    }
    id = done[0]!.id;
    name = tokens[0] ?? "";
  } else if (tokens.length >= 2) {
    id = tokens[0] ?? "";
    name = tokens[1] ?? "";
  } else {
    return { ok: false, error: "用法：/workflows save <id> <name>（无参；只保存已成功的运行）" };
  }
  const run = runs.find((r) => r.id === id);
  if (!run) return { ok: false, error: `没有工作流 ${id}。` };
  if (run.status !== "done") {
    return { ok: false, error: `${id} 的状态是 ${run.status}，只有成功结束的运行可以保存。` };
  }
  if (!isValidSkillName(name)) {
    return { ok: false, error: `名字 ${name} 不合法。要用小写字母、数字和连字符，且以字母或数字开头。` };
  }
  if (COMMANDS.some((c) => c.name === name)) {
    return { ok: false, error: `/${name} 是内置命令，不能当作工作流名字。` };
  }
  const taken = opts.nameTaken?.(name);
  if (taken) return { ok: false, error: taken };
  const source = opts.sourceFor(id);
  if (source === null) return { ok: false, error: `${id} 没有可保存的源码。` };
  const saved = saveWorkflowFile({
    apiVersion: WORKFLOW_API_VERSION,
    name,
    source,
    savedAt: new Date().toISOString(),
  });
  if (!saved.ok) return saved;
  return { ok: true, id, name, path: saved.path };
}

function protocolRun(run: WorkflowSnapshot, enabled: boolean): WorkflowProtocolRun {
  const open = run.status === "running" || run.status === "paused";
  return {
    id: run.id,
    status: run.status,
    origin: run.origin,
    currentStage: run.currentStage,
    stages: run.stages,
    agents: run.agents,
    inFlight: run.inFlight,
    waiting: run.waiting,
    waitingApproval: run.waitingApproval,
    cap: run.cap,
    usage: run.usage,
    elapsedMs: run.elapsedMs,
    ...(run.error ? { error: run.error } : {}),
    controls: {
      stop: open,
      pause: enabled && run.status === "running",
      resume: enabled && run.status === "paused",
      save: enabled && run.status === "done",
    },
  };
}
