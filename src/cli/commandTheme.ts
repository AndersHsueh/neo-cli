/**
 * /theme 斜杠命令：切换 TUI 配色主题（暖炭陶墨 / 曜石微光 / 日光纸白）。
 *
 * 独立文件：commandSystem / commandSession 已近行数上限。
 */
import { select } from "../ui/select.ts";
import {
  THEME_LIST,
  c,
  getTheme,
  normalizeThemeName,
  persistThemeSetting,
  setTheme,
  themeMeta,
  type ThemeName,
} from "../ui/theme.ts";
import { userSettingsPath } from "../config/settingsPath.ts";
import type { CommandContext } from "./commandContext.ts";

function formatThemeLine(name: ThemeName, current: ThemeName): string {
  const meta = themeMeta(name);
  const marker = name === current ? c.accent("● ") : "  ";
  const badge = name === current ? c.muted("（当前）") : "";
  return `${marker}${c.bold(c.text(meta.label))} ${c.muted(`(${meta.name})`)}  ${c.dim(meta.description)}${badge}`;
}

function printThemes(ctx: CommandContext): void {
  const { ui } = ctx;
  const cur = getTheme();
  ui.blank();
  ui.kv("当前主题", `${c.bold(c.accent(themeMeta(cur).label))} ${c.muted(`(${cur})`)}`);
  for (const t of THEME_LIST) {
    ui.line(formatThemeLine(t.name, cur));
  }
  ui.line(c.muted("用法：/theme carbon|obsidian|daylight（也支持中文名：暖炭陶墨 / 曜石微光 / 日光纸白）"));
  ui.blank();
}

function applyThemeChoice(
  ctx: CommandContext,
  next: ThemeName,
  persist = true,
  settingsPath?: string,
): void {
  const applied = setTheme(next);
  ctx.cfg.theme = applied;
  // issue #167：写回启动时实际载入的那份 settings.json；显式传入的 settingsPath（测试）优先。
  const target = settingsPath ?? ctx.cfg.settingsPath ?? userSettingsPath();
  let written: string | null = null;
  if (persist) {
    try {
      persistThemeSetting(applied, target);
      written = target;
    } catch (e) {
      ctx.ui.warn("写回 settings.theme 失败：" + (e instanceof Error ? e.message : String(e)));
    }
  }
  const meta = themeMeta(applied);
  const swatch = `${c.accent("■")} ${c.ok("■")} ${c.info("■")} ${c.violet("■")} ${c.warn("■")}`;
  // 只有写盘成功才写明路径；失败告警时不误报「已写入」。
  const where = written ? `  ${c.muted(`已写入 ${written}`)}` : "";
  ctx.ui.success(`已切换主题：${meta.label}（${meta.name}）  ${swatch}${where}`);
}

export async function handleThemeCommand(
  arg: string,
  ctx: CommandContext,
  settingsPath?: string,
): Promise<void> {
  const { ui, selectDeps } = ctx;
  const token = arg.trim();

  if (token === "" || token.toLowerCase() === "list") {
    if ((!process.stdin.isTTY && !selectDeps?.present) || token.toLowerCase() === "list") {
      printThemes(ctx);
      return;
    }
    ui.stopSpinner();
    ui.blank();
    const cur = getTheme();
    const options = THEME_LIST.map((t) => ({
      label: `${t.label} (${t.name})`,
      hint: t.name === cur ? `当前 · ${t.description}` : t.description,
      value: t.name,
    }));
    const initial = Math.max(0, options.findIndex((o) => o.value === cur));
    const choice = await select("选择 TUI 配色主题", options, { ...selectDeps, initial });
    if (!choice) {
      ui.info("已取消。");
      return;
    }
    applyThemeChoice(ctx, choice, true, settingsPath);
    return;
  }

  if (token.toLowerCase() === "status") {
    printThemes(ctx);
    return;
  }

  const normalized = normalizeThemeName(token);
  if (!normalized) {
    ui.warn(`未知主题「${token}」。可选：carbon（暖炭陶墨）、obsidian（曜石微光）、daylight（日光纸白）。`);
    return;
  }

  applyThemeChoice(ctx, normalized, true, settingsPath);
}
