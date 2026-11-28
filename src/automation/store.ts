/**
 * issue #103：本地定时任务的 JSON 持久化（原子写 + 跨进程互斥，路径可注入）。
 *
 * 目录默认 ~/.neo/automations；测试用 NEO_AUTOMATIONS_DIR 或显式 dir 指向沙箱。
 * 不碰真实 ~/.neo/settings.json。
 *
 * 评审项 4：所有「读-改-写」都走 mutateState —— 同一把锁覆盖 tick 推进、
 * recordRun/finishRun 与 CLI 的增删改；文件损坏时抛错且**绝不写回**，
 * 避免一次解析失败把全部任务抹掉。
 */
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync,
  statSync, unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";

import { emptyState, isStateShapeValid, MAX_RUNS, normalizeState, type Automation, type AutomationRun, type AutomationState } from "./types.ts";

export function defaultAutomationsDir(): string {
  const fromEnv = process.env["NEO_AUTOMATIONS_DIR"];
  return resolve(fromEnv && fromEnv.trim() ? fromEnv : join(homedir(), ".neo", "automations"));
}

export function statePath(dir: string): string {
  return join(dir, "automations.json");
}

function lockPath(dir: string): string {
  return join(dir, ".state.lock");
}

const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 2_000;

function tryLock(dir: string): boolean {
  mkdirSync(dir, { recursive: true });
  try {
    const fd = openSync(lockPath(dir), "wx");
    try {
      writeSync(fd, String(Date.now()));
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    try {
      if (Date.now() - statSync(lockPath(dir)).mtimeMs > LOCK_STALE_MS) {
        unlinkSync(lockPath(dir));
        return tryLock(dir);
      }
    } catch {
      /* 锁文件刚被释放：下一轮再抢 */
    }
    return false;
  }
}

/** 跨进程互斥区。fn 必须同步（不 await），这样进程内也不会交错。 */
export function withStateLock<T>(dir: string, fn: () => T): T {
  const sab = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    if (tryLock(dir)) {
      try {
        return fn();
      } finally {
        try {
          unlinkSync(lockPath(dir));
        } catch {
          /* best-effort：残留锁由 staleMs 自愈 */
        }
      }
    }
    if (Date.now() >= deadline) throw new Error("等待 automation 状态锁超时");
    Atomics.wait(sab, 0, 0, 5);
  }
}

/** 文件损坏：停止写入以保护已有任务。 */
export class StateCorruptError extends Error {
  override name = "StateCorruptError";
}

/** 只读路径（列表 / runs 展示）用：损坏时回落空状态，不写盘。 */
export function loadState(dir: string): AutomationState {
  const p = statePath(dir);
  if (!existsSync(p)) return emptyState();
  try {
    return normalizeState(JSON.parse(readFileSync(p, "utf8")));
  } catch {
    return emptyState();
  }
}

/** 原子写：先写临时文件再 rename。仅由 mutateState 在锁内调用。 */
function writeState(dir: string, state: AutomationState): void {
  mkdirSync(dir, { recursive: true });
  const p = statePath(dir);
  const tmp = `${p}.tmp-${process.pid}-${randomBytes(3).toString("hex")}`;
  writeFileSync(tmp, `${JSON.stringify(normalizeState(state), null, 2)}\n`, "utf8");
  renameSync(tmp, p);
}

/**
 * 唯一的写入口：加锁 → 读 → 改 → 写。文件存在但解析失败时抛 StateCorruptError，
 * 不执行 fn、不写盘 —— 这是「失败不能写丢任务」的关键。
 */
export function mutateState<T>(dir: string, fn: (state: AutomationState) => T): T {
  return withStateLock(dir, () => {
    const p = statePath(dir);
    let state: AutomationState;
    if (!existsSync(p)) {
      state = emptyState();
    } else {
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(p, "utf8"));
      } catch {
        throw new StateCorruptError(`automations.json 无法解析，已停止写入以保护现有任务：${p}`);
      }
      // JSON 能 parse 但结构非法（如版本不符、automations 不是数组）时，
      // normalizeState 会回落空状态 —— 绝不能把这份空状态写回去抹掉任务。
      if (!isStateShapeValid(parsed)) {
        throw new StateCorruptError(`automations.json 结构非法，已停止写入以保护现有任务：${p}`);
      }
      state = normalizeState(parsed);
    }
    const result = fn(state);
    writeState(dir, state);
    return result;
  });
}

/** 整份替换（测试/迁移用）；同样在锁内写，避免与 tick/recordRun 交错。 */
export function saveState(dir: string, state: AutomationState): void {
  withStateLock(dir, () => writeState(dir, state));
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
  return mutateState(dir, (state) => {
    state.automations.push(automation);
    return { ok: true, automation };
  });
}

export function removeAutomation(dir: string, id: string): boolean {
  return mutateState(dir, (state) => {
    const next = state.automations.filter((a) => a.id !== id);
    if (next.length === state.automations.length) return false;
    state.automations = next;
    return true;
  });
}

/** 返回 null = 找不到；否则返回切换后的启用态。 */
export function setEnabled(dir: string, id: string, enabled: boolean): boolean | null {
  return mutateState(dir, (state) => {
    const a = state.automations.find((x) => x.id === id);
    if (!a) return null;
    a.enabled = enabled;
    return a.enabled;
  });
}

export function recordRun(dir: string, run: AutomationRun): void {
  mutateState(dir, (state) => {
    state.runs.unshift(run);
    if (state.runs.length > MAX_RUNS) state.runs = state.runs.slice(0, MAX_RUNS);
  });
}

/** 更新进度（如 running → ok）；找不到则补一条。 */
export function finishRun(dir: string, run: AutomationRun): void {
  mutateState(dir, (state) => {
    const idx = state.runs.findIndex((r) => r.id === run.id);
    if (idx === -1) state.runs.unshift(run);
    else state.runs[idx] = run;
    if (state.runs.length > MAX_RUNS) state.runs = state.runs.slice(0, MAX_RUNS);
  });
}
