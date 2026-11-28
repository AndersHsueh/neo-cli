/**
 * /plugin 命令实现（issue #38）：插件包的安装管理入口。
 * 从 commandWorkspace.ts 转发进来，独立成文件避免继续膨胀那个大文件。
 */
import { join } from "node:path";

import {
  countAssets,
  installPlugin,
  listInstalled,
  readManifest,
  removePlugin,
  setPluginEnabled,
  updatePlugin,
} from "../plugins.ts";
import { c } from "../ui/theme.ts";

import type { CommandContext } from "./commandContext.ts";

function store(ctx: CommandContext): string {
  // cfg.pluginsStore 由 loadConfig 填好（默认 ~/.neo/plugins），测试注入沙箱路径。
  return ctx.cfg.pluginsStore ?? join(process.env["HOME"] ?? "", ".neo", "plugins");
}

const USAGE = [
  "插件包管理（issue #38）：一个 git 仓库打包技能 / hooks / MCP，一键安装分发。",
  "  /plugin                    列出已安装插件",
  "  /plugin install <git-url|本地路径>   安装插件",
  "  /plugin info <名称>        查看插件详情",
  "  /plugin enable <名称>      启用（重启生效）",
  "  /plugin disable <名称>     禁用（重启生效）",
  "  /plugin update <名称>      git pull 更新到最新",
  "  /plugin remove <名称>      卸载（删除目录与登记）",
].join("\n");

export async function handlePluginCommand(
  arg: string,
  ctx: CommandContext,
): Promise<boolean> {
  const { ui } = ctx;
  const s = store(ctx);
  const [sub, ...rest] = arg.split(/\s+/);
  const action = (sub ?? "").toLowerCase();
  const target = rest.join(" ").trim();

  if (action === "" || action === "list") {
    const plugins = listInstalled(s);
    ui.blank();
    if (plugins.length === 0) {
      ui.info("没有已安装插件。用 /plugin install <git-url|本地路径> 安装。");
    } else {
      ui.kv("已安装插件", String(plugins.length));
      for (const p of plugins) {
        const flag = p.enabled ? c.tool("●") : c.dim("○");
        const state = p.enabled ? "启用" : c.dim("禁用");
        ui.line(`  ${flag} ${p.name}　v${p.version}　[${state}]　${p.source}`);
      }
    }
    ui.blank();
    ui.info("改启用/禁用、装/卸插件后需重启 neo 才生效（与 hooks / MCP 一致）。");
    ui.blank();
    return true;
  }

  if (action === "install") {
    if (!target) {
      ui.error("缺少安装源。用法：/plugin install <git-url|本地路径>");
      return true;
    }
    ui.info(`正在安装 ${target} …`);
    const result = installPlugin(s, target);
    if (!result.ok) {
      ui.error(`安装失败：${result.error}`);
      return true;
    }
    const p = result.plugin!;
    ui.success(`已安装插件 ${p.name}（v${p.version}）。重启 neo 后生效。`);
    ui.info(`安装目录：${p.dir}`);
    return true;
  }

  if (action === "info") {
    if (!target) {
      ui.error("缺少插件名。用法：/plugin info <名称>");
      return true;
    }
    const hit = listInstalled(s).find((p) => p.name === target);
    if (!hit) {
      ui.error(`插件 "${target}" 未安装。`);
      return true;
    }
    const parsed = readManifest(hit.dir);
    ui.blank();
    ui.kv("名称", hit.name);
    ui.kv("版本", hit.version);
    ui.kv("来源", hit.source);
    ui.kv("状态", hit.enabled ? "启用" : "禁用");
    ui.kv("目录", hit.dir);
    ui.kv("安装时间", hit.installedAt || c.dim("未知"));
    if (hit.updatedAt) ui.kv("更新时间", hit.updatedAt);
    if (parsed.ok) {
      const counts = countAssets(hit.dir, parsed.manifest);
      ui.kv("技能 / hooks / MCP", `${counts.skills} / ${counts.hooks} / ${counts.mcp}`);
      if (parsed.manifest.description) ui.kv("说明", parsed.manifest.description);
      if (parsed.manifest.author) ui.kv("作者", parsed.manifest.author);
    } else {
      ui.warn(`清单读取失败：${parsed.error}`);
    }
    ui.blank();
    return true;
  }

  if (action === "enable" || action === "disable") {
    if (!target) {
      ui.error(`缺少插件名。用法：/plugin ${action} <名称>`);
      return true;
    }
    const result = setPluginEnabled(s, target, action === "enable");
    if (!result.ok) {
      ui.error(result.error!);
      return true;
    }
    ui.success(`插件 ${target} 已${action === "enable" ? "启用" : "禁用"}。重启 neo 后生效。`);
    return true;
  }

  if (action === "update") {
    if (!target) {
      ui.error("缺少插件名。用法：/plugin update <名称>");
      return true;
    }
    ui.info(`正在更新 ${target} …`);
    const result = updatePlugin(s, target);
    if (!result.ok) {
      ui.error(result.error!);
      return true;
    }
    ui.success(`插件 ${target} 已更新到 v${result.plugin!.version}。重启 neo 后生效。`);
    return true;
  }

  if (action === "remove") {
    if (!target) {
      ui.error("缺少插件名。用法：/plugin remove <名称>");
      return true;
    }
    const result = removePlugin(s, target);
    if (!result.ok) {
      ui.error(result.error!);
      return true;
    }
    ui.success(`插件 ${target} 已卸载。重启 neo 后生效。`);
    return true;
  }

  ui.info(USAGE);
  return true;
}
