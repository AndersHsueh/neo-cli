/**
 * issue #103：本地定时任务的 JSON 持久化（原子写，路径可注入）。
 *
 * 目录默认 ~/.neo/automations；测试用 NEO_AUTOMATIONS_DIR 或显式 dir 指向沙箱。
 * 不碰真实 ~/.neo/settings.json。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";

import { emptyState, MAX_RUNS, normalizeState, type Automation, type AutomationRun, type AutomationState } from "./types.ts";

export function defaultAutomationsDir(): string {
  const fromEnv = process.env["NEO_AUTOMATIONS_DIR"];
  return resolve(fromEnv && fromEnv.trim() ? fromEnv : join(homedir(), ".neo", "automations"));
}

export function statePath(dir: string): string {
  return join(dir, "automations.json");
}

export function loadState(dir: string): AutomationState {
  const p = statePath(dir);
  if (!existsSync(p)) return emptyState();
  try {
    return normalizeState(JSON.parse(readFileSync(p, "utf8")));
  } catch {
    return emptyState();
  }
}

/** 原子写：先写临时文件再 rename，避免 daemon 与命令并发时读到半截 JSON。 */
export function saveState(dir: string, state: AutomationState): void {
  mkdirSync(dir, { recursive: true });
  const p = statePath(dir);
  const tmp = `${p}.tmp-${process.pid}-${randomBytes(3).toString("hex")}`;
  writeFileSync(tmp, `${JSON.stringify(normalizeState(state), null, 2)}\n`, "utf8");
  renameSync(tmp, p);
}

export function newId(): string {
  return randomBytes(4).toString("hex");
}

export interface AddResult {
  ok: true;
  automation: Automation;
}

export function addAutomation(
  dir: string,
  input: Pick<Automation, "name" | "schedule" | "prompt" | "cwd"> & { now?: number; nextRunAt: number },
): AddResult {
  const state = loadState(dir);
  const automation: Automation = {
    id: newId(),
    name: input.name,
    schedule: input.schedule,
    prompt: input.prompt,
    cwd: resolve(input.cwd),
    enabled: true,
    createdAt: input.now ?? Date.now(),
    nextRunAt: input.nextRunAt,
  };
  state.automations.push(automation);
  saveState(dir, state);
  return { ok: true, automation };
}

export function removeAutomation(dir: string, id: string): boolean {
  const state = loadState(dir);
  const next = state.automations.filter((a) => a.id !== id);
  if (next.length === state.automations.length) return false;
  state.automations = next;
  saveState(dir, state);
  return true;
}

/** 返回 null = 找不到；否则返回切换后的启用态。 */
export function setEnabled(dir: string, id: string, enabled: boolean): boolean | null {
  const state = loadState(dir);
  const a = state.automations.find((x) => x.id === id);
  if (!a) return null;
  a.enabled = enabled;
  saveState(dir, state);
  return a.enabled;
}

export function recordRun(dir: string, run: AutomationRun): void {
  const state = loadState(dir);
  state.runs.unshift(run);
  if (state.runs.length > MAX_RUNS) state.runs = state.runs.slice(0, MAX_RUNS);
  saveState(dir, state);
}

/** 更新进度（如 running → ok）；找不到则补一条。 */
export function finishRun(dir: string, run: AutomationRun): void {
  const state = loadState(dir);
  const idx = state.runs.findIndex((r) => r.id === run.id);
  if (idx === -1) state.runs.unshift(run);
  else state.runs[idx] = run;
  if (state.runs.length > MAX_RUNS) state.runs = state.runs.slice(0, MAX_RUNS);
  saveState(dir, state);
}
