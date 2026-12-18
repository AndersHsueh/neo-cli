/**
 * 把 /provider、/tier 的显式选择写回 settings.json。
 *
 * 目标与 #167 方案 A 一致：启动时实际载入的那份 settings.json（cfg.settingsPath），
 * 一份 settings.json 都不存在时才落到用户级 ~/.neo/settings.json。
 * 只改传入的那一个键，其余键原样保留。
 * 目标文件已存在但读不出、JSON 解析失败、或顶层不是纯对象时抛错且不覆盖，由调用方告警。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { userSettingsPath } from "./settingsPath.ts";

export type PersistedDefaultKey = "default_provider" | "default_model_tier";

export function persistTargetPath(settingsPath: string | null | undefined): string {
  return settingsPath ? settingsPath : userSettingsPath();
}

export function persistSettingsKey(path: string, key: PersistedDefaultKey, value: string): void {
  let raw: Record<string, unknown> = {};
  if (existsSync(path)) {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (e) {
      throw new Error(path + " 无法读取（" + (e instanceof Error ? e.message : String(e)) + "），未覆盖原文件");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch (e) {
      throw new Error(path + " 不是合法 JSON（" + (e instanceof Error ? e.message : String(e)) + "），未覆盖原文件");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(path + " 的顶层不是 JSON 对象，未覆盖原文件");
    }
    raw = parsed as Record<string, unknown>;
  }
  raw[key] = value;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(raw, null, 2) + "\n", "utf8");
}
