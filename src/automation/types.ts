/**
 * issue #103：持久化本地定时任务的数据模型。
 *
 * 与 /loop 的区别：这里的任务**不绑定会话**，落在 ~/.neo/automations/，
 * 由独立常驻进程按 cron / 间隔触发，一轮提示用 `neo -p` 在任务指定 cwd 执行。
 * 所有类型保持纯数据，便于 JSON 落盘与单测注入。
 */
export type AutomationSchedule =
  | { kind: "interval"; intervalMs: number }
  | { kind: "cron"; expr: string };

export interface Automation {
  id: string;
  name: string;
  schedule: AutomationSchedule;
  /** 到点执行的提示；由 daemon 以 `neo -p <prompt>` 发起一轮 agent。 */
  prompt: string;
  /** 提示的工作目录。绝对路径。 */
  cwd: string;
  enabled: boolean;
  createdAt: number;
  /** 下一次触发的 epoch ms。 */
  nextRunAt: number;
}

export interface AutomationRun {
  id: string;
  automationId: string;
  startedAt: number;
  finishedAt: number | null;
  status: "running" | "ok" | "error";
  exitCode: number | null;
  /** 输出尾部（有上限），落盘供事后查看。 */
  output: string;
  /** 失败说明；成功时为空。 */
  error: string;
}

export interface AutomationState {
  version: 1;
  automations: Automation[];
  /** 最近运行记录，新的在前，数量受 MAX_RUNS 限制。 */
  runs: AutomationRun[];
}

export const AUTOMATION_STATE_VERSION = 1 as const;
export const MAX_RUNS = 200;
export const MAX_OUTPUT_CHARS = 8_000;

export function emptyState(): AutomationState {
  return { version: AUTOMATION_STATE_VERSION, automations: [], runs: [] };
}

/** 稳定性兜底：非法/损坏的文件回落空状态，不让一个坏 JSON 拖垮 daemon。 */
export function normalizeState(raw: unknown): AutomationState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return emptyState();
  const r = raw as Partial<AutomationState>;
  if (r.version !== AUTOMATION_STATE_VERSION || !Array.isArray(r.automations)) return emptyState();
  const automations = r.automations.filter((a): a is Automation => {
    if (!a || typeof a !== "object") return false;
    const s = a.schedule;
    const scheduleOk =
      !!s &&
      ((s.kind === "interval" && typeof s.intervalMs === "number" && s.intervalMs > 0) ||
        (s.kind === "cron" && typeof s.expr === "string" && s.expr.trim() !== ""));
    return (
      typeof a.id === "string" &&
      typeof a.name === "string" &&
      typeof a.prompt === "string" &&
      typeof a.cwd === "string" &&
      typeof a.enabled === "boolean" &&
      typeof a.createdAt === "number" &&
      typeof a.nextRunAt === "number" &&
      scheduleOk
    );
  });
  const runs = Array.isArray(r.runs)
    ? r.runs
        .filter((x): x is AutomationRun => !!x && typeof x === "object" && typeof x.automationId === "string")
        .slice(0, MAX_RUNS)
    : [];
  return { version: AUTOMATION_STATE_VERSION, automations, runs };
}
