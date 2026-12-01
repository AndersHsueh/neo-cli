/**
 * 已保存的工作流脚本。只写用户级 ~/.neo/workflows/，不写 settings.json。
 * 关掉开关不删这些文件。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { WORKFLOW_API_VERSION } from "./types.ts";

export interface SavedWorkflow {
  apiVersion: number;
  name: string;
  source: string;
  savedAt: string;
}

export function workflowsDir(): string {
  const home = process.env["HOME"] || process.env["USERPROFILE"] || homedir();
  return join(home, ".neo", "workflows");
}

function filePath(name: string): string {
  return join(workflowsDir(), `${name}.json`);
}

export function saveWorkflowFile(workflow: SavedWorkflow): { ok: true; path: string } | { ok: false; error: string } {
  if (workflow.apiVersion !== WORKFLOW_API_VERSION) {
    return { ok: false, error: `不能保存 API 版本 ${workflow.apiVersion}（当前只写 ${WORKFLOW_API_VERSION}）` };
  }
  const path = filePath(workflow.name);
  if (existsSync(path)) {
    return { ok: false, error: `已存在同名工作流 ${workflow.name}（${path}）。本刀不覆盖。` };
  }
  mkdirSync(workflowsDir(), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(workflow, null, 2), { encoding: "utf8", mode: 0o600 });
  return { ok: true, path };
}

export type LoadWorkflowResult =
  | { ok: true; workflow: SavedWorkflow }
  | { ok: false; missing: true }
  | { ok: false; missing?: false; error: string };

export function loadWorkflowFile(name: string): LoadWorkflowResult {
  const path = filePath(name);
  if (!existsSync(path)) return { ok: false, missing: true };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    return { ok: false, error: `工作流 ${name} 无法读取：${(e as Error).message}` };
  }
  if (!raw || typeof raw !== "object") {
    return { ok: false, error: `工作流 ${name} 的文件不是对象` };
  }
  const obj = raw as Record<string, unknown>;
  const apiVersion = obj["apiVersion"];
  if (apiVersion !== WORKFLOW_API_VERSION) {
    return {
      ok: false,
      error:
        `工作流 /${name} 的 API 版本 ${String(apiVersion)} 与当前 ${WORKFLOW_API_VERSION} 不兼容，已拒绝执行。` +
        "不会将就跑旧脚本。",
    };
  }
  if (obj["name"] !== name) {
    return { ok: false, error: `工作流文件名是 ${name}，内容里的 name 是 ${String(obj["name"])}，已拒绝执行。` };
  }
  if (typeof obj["source"] !== "string" || obj["source"].trim() === "") {
    return { ok: false, error: `工作流 /${name} 没有可执行的源码，已拒绝。` };
  }
  return {
    ok: true,
    workflow: {
      apiVersion: WORKFLOW_API_VERSION,
      name,
      source: obj["source"],
      savedAt: typeof obj["savedAt"] === "string" ? obj["savedAt"] : "",
    },
  };
}

export function listSavedWorkflowNames(): string[] {
  const dir = workflowsDir();
  if (!existsSync(dir)) return [];
  const names: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith(".json")) continue;
    names.push(entry.slice(0, -".json".length));
  }
  names.sort();
  return names;
}
