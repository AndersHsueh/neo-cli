/**
 * issue #103：排程解析与下次运行时间计算（纯函数，零依赖）。
 *
 * 支持：
 *  - interval：`every <n><s|m|h>`，复用 /loop 的 parseInterval，避免重复逻辑；
 *  - cron：标准 5 段 `分 时 日 月 周`，支持星号、定值、区间、步长与逗号列表；
 *    DOM 与 DOW 同时受限时按 POSIX cron 的 OR 语义，否则 AND。
 * 时间用**本机本地时间**解释（Desktop 本地任务，用户看到的就是本地时钟）。
 */
import { parseInterval } from "../loop.ts";
import type { AutomationSchedule } from "./types.ts";

const MAX_SCAN_MINUTES = 366 * 24 * 60;

export interface ParsedSchedule {
  schedule: AutomationSchedule;
  warning?: string;
}

/** 解析 `--every 2h` / `--cron "0 9 * * 1-5"` 的值部分。 */
export function parseSchedule(opts: { every?: string; cron?: string }): ParsedSchedule | { error: string } {
  const every = opts.every?.trim() ?? "";
  const cron = opts.cron?.trim() ?? "";
  if (!!every === !!cron) {
    return { error: "必须且只能给一个排程：--every <间隔> 或 --cron \"<5 段表达式>\"" };
  }
  if (every) {
    const ms = parseInterval(every);
    if (ms === null) return { error: `间隔无法识别（"${every}"），支持 30s / 2m / 1h / 纯数字秒` };
    const MIN = 30_000;
    if (ms < MIN) return { error: `间隔最小 30 秒（收到 ${every}）` };
    return { schedule: { kind: "interval", intervalMs: ms } };
  }
  const parsed = parseCron(cron);
  if (!parsed.ok) return { error: `cron 表达式非法：${parsed.error}` };
  return { schedule: { kind: "cron", expr: cron } };
}

interface CronFields {
  minute: string;
  hour: string;
  dom: string;
  month: string;
  dow: string;
}

export function parseCron(expr: string): { ok: true } | { ok: false; error: string } {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return { ok: false, error: "需要 5 段（分 时 日 月 周）" };
  const [minute, hour, dom, month, dow] = parts as [string, string, string, string, string];
  const fields: CronFields = { minute, hour, dom, month, dow };
  const ranges: Array<[keyof CronFields, number, number]> = [
    ["minute", 0, 59],
    ["hour", 0, 23],
    ["dom", 1, 31],
    ["month", 1, 12],
    ["dow", 0, 6],
  ];
  for (const [key, lo, hi] of ranges) {
    for (const piece of fields[key].split(",")) {
      if (!fieldPieceValid(piece, lo, hi)) return { ok: false, error: `${key} 段非法（"${piece}"）` };
    }
  }
  return { ok: true };
}

function fieldPieceValid(piece: string, lo: number, hi: number): boolean {
  if (!piece) return false;
  const [range = "", stepRaw, extra] = piece.split("/");
  if (extra !== undefined) return false;
  if (stepRaw !== undefined && (!/^\d+$/.test(stepRaw) || Number(stepRaw) < 1)) return false;
  if (range === "*") return true;
  const m = /^(\d+)(?:-(\d+))?$/.exec(range);
  if (!m) return false;
  const a = Number(m[1]);
  const b = m[2] === undefined ? a : Number(m[2]);
  return a >= lo && a <= hi && b >= a && b <= hi;
}

function fieldMatches(field: string, value: number, lo: number, hi: number): boolean {
  for (const piece of field.split(",")) {
    const [range = "", stepRaw] = piece.split("/");
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (range === "*") {
      if ((value - lo) % step === 0) return true;
      continue;
    }
    const m = /^(\d+)(?:-(\d+))?$/.exec(range);
    if (!m) continue;
    const a = Number(m[1]);
    const b = m[2] === undefined ? a : Number(m[2]);
    if (value >= a && value <= b && (value - a) % step === 0) return true;
  }
  return false;
}

function cronMatches(expr: string, d: Date): boolean {
  const [minute = "", hour = "", dom = "", month = "", dow = ""] = expr.trim().split(/\s+/);
  if (!fieldMatches(minute, d.getMinutes(), 0, 59)) return false;
  if (!fieldMatches(hour, d.getHours(), 0, 23)) return false;
  if (!fieldMatches(month, d.getMonth() + 1, 1, 12)) return false;
  const domOk = fieldMatches(dom, d.getDate(), 1, 31);
  const dowOk = fieldMatches(dow, d.getDay(), 0, 6);
  // POSIX：两者都受限 = OR；否则 AND（ "*" 永远为真）。
  return dom.trim() === "*" || dow.trim() === "*" ? domOk && dowOk : domOk || dowOk;
}

/**
 * 计算 `from` 之后（严格大于）的第一次触发。
 * interval 模式：过期间隔会快进到未来，不补突发的一串（避免开机后瞬间跑几十次）。
 */
export function nextRunAfter(schedule: AutomationSchedule, from: number, now: number): number | null {
  if (schedule.kind === "interval") {
    if (!Number.isFinite(schedule.intervalMs) || schedule.intervalMs <= 0) return null;
    let t = from;
    // 快进；循环上限防止 from 落后数年时卡死。
    for (let i = 0; t <= now && i < 10_000; i += 1) t += schedule.intervalMs;
    return t <= now ? now + schedule.intervalMs : t;
  }
  if (!parseCron(schedule.expr).ok) return null;
  let t = Math.floor(from / 60_000) * 60_000 + 60_000;
  const end = t + MAX_SCAN_MINUTES * 60_000;
  while (t < end) {
    const d = new Date(t);
    if (cronMatches(schedule.expr, d)) {
      // 对齐到分钟起点，避免秒数残留。
      return new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), 0, 0).getTime();
    }
    t += 60_000;
  }
  return null;
}

export function describeSchedule(schedule: AutomationSchedule): string {
  if (schedule.kind === "interval") {
    const ms = schedule.intervalMs;
    if (ms % 3_600_000 === 0) return `每 ${ms / 3_600_000} 小时`;
    if (ms % 60_000 === 0) return `每 ${ms / 60_000} 分钟`;
    return `每 ${Math.round(ms / 1_000)} 秒`;
  }
  return `cron ${schedule.expr}`;
}
