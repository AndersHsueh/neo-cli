/**
 * 把已启用插件的资产合并进 Config（issue #38）。
 *
 * 从 config.ts 抽出，避免那个文件继续膨胀。只依赖 types 与 plugins.ts 的纯函数，
 * 不 import config.ts 本身（无运行时循环依赖）。
 */
import type { Config, McpServerConfig } from "./config/types.ts";
import { parseHooksConfig } from "./hooks/types.ts";
import { collectEnabledPluginAssets, defaultPluginsStore } from "./plugins.ts";

/** parseMcpServers 由 config.ts 注入，避免 pluginMerge ↔ config 运行时循环依赖。 */
export type ParseMcpServers = (raw: unknown) => { servers: McpServerConfig[]; warnings: string[] };

/**
 * 就地合并插件资产到 cfg。调用点：loadConfig 构造 cfg 之后。
 *
 * - skills：追加到 skillsExtraPaths（discoverSkills 已只读扫描）。
 * - hooks：逐插件 parseHooksConfig，把每条 hook 追加到对应事件并标注来源；
 *   任一启用插件的 hooks.enabled=true → 整体启用。
 * - mcp：逐插件 parseMcpServers，本地配置优先（同名 server 插件让位）。
 */
export function mergePluginsIntoConfig(
  cfg: Config,
  parseMcpServers: ParseMcpServers,
  settingsPluginsStore?: unknown,
): Config {
  // 优先级：overrides 注入 > settings.json 的 plugins_store > 默认 ~/.neo/plugins。
  // 在此设置而非 config.ts 对象字面量里，避免那个文件越过 1000 行守卫。
  if (cfg.pluginsStore === undefined) {
    cfg.pluginsStore = typeof settingsPluginsStore === "string" && settingsPluginsStore.trim() !== ""
      ? settingsPluginsStore.trim()
      : defaultPluginsStore();
  }
  const assets = collectEnabledPluginAssets({
    store: cfg.pluginsStore ?? defaultPluginsStore(),
    safeMode: cfg.safeMode,
  });
  if (assets.skillsExtraPaths.length === 0 && assets.hooksRaw.length === 0 && assets.mcpServersRaw.length === 0) {
    return cfg;
  }

  if (assets.skillsExtraPaths.length > 0) {
    cfg.skillsExtraPaths = [...(cfg.skillsExtraPaths ?? []), ...assets.skillsExtraPaths];
  }

  for (const raw of assets.hooksRaw) {
    const parsed = parseHooksConfig(raw);
    if (parsed.enabled) cfg.hooks.enabled = true;
    cfg.hooks.warnings.push(...parsed.warnings);
    for (const event of Object.keys(cfg.hooks.hooks) as Array<keyof Config["hooks"]["hooks"]>) {
      const incoming = parsed.hooks[event] ?? [];
      for (const hook of incoming) {
        cfg.hooks.hooks[event].push({
          ...hook,
          origin: hook.origin ? `plugin: ${hook.origin}` : "plugin",
        });
      }
    }
  }

  for (const raw of assets.mcpServersRaw) {
    const parsed = parseMcpServers(raw);
    const existing = new Set((cfg.mcpServers ?? []).map((s) => s.name));
    for (const server of parsed.servers as McpServerConfig[]) {
      if (existing.has(server.name)) continue;
      existing.add(server.name);
      cfg.mcpServers = [...(cfg.mcpServers ?? []), server];
    }
  }

  return cfg;
}
