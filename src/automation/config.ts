/**
 * issue #103 / 评审项 3：本地定时任务总开关。
 *
 * 不写进 Config（避免与 #111 在 config.ts 的行数守卫上撞车）：直接读 settings.json
 * 顶层 `automations`。交互命令与常驻进程都调用同一个函数 —— 关掉后 daemon 也不工作。
 * 缺省 true；文件缺失 / 读坏一律按开启处理，不让配置故障变成「任务静默消失」。
 */
import { existsSync, readFileSync } from "node:fs";
import { findSettingsPath } from "../config/settingsPath.ts";

/** 拉起 daemon 时把交互会话解析到的 settings 路径传下去，避免两边 cwd 不同看到不同文件。 */
export const SETTINGS_PATH_ENV = "NEO_AUTOMATIONS_SETTINGS_PATH";

export function automationsEnabled(opts: { settingsPath?: string | null } = {}): boolean {
  let p = opts.settingsPath;
  if (p === undefined) {
    const inherited = process.env[SETTINGS_PATH_ENV];
    p = inherited && inherited.trim() ? inherited : findSettingsPath();
  }
  if (!p || !existsSync(p)) return true;
  try {
    const raw = JSON.parse(readFileSync(p, "utf8"));
    return !raw || typeof raw !== "object" || (raw as Record<string, unknown>)["automations"] !== false;
  } catch {
    return true;
  }
}
