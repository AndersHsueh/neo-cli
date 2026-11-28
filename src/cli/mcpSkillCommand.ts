/**
 * MCP 技能斜杠分发（issue #106，SEP-2640）。
 *
 * 菜单限定名一律 `/<server>:<skill>`；本地技能仍是 `/<skill>`。
 * 优先级与 MCP prompts 一致：内置 > 本地技能 > MCP prompt > MCP skill。
 * 技能正文来自 `resources/read <skill://…/SKILL.md>`；附属文件只列 URI，
 * 让模型/用户按需用 `@server:uri` 引用，符合 Agent Skills 的渐进披露。
 */
import type { McpResourceReadResult, McpSkillInfo } from "../mcp/client.ts";
import { buildSkillSlashPrompt, normalizeDescription } from "../skills.ts";
import type { CommandContext } from "./commandContext.ts";

export type McpSkillEntry = McpSkillInfo & { server: string };

function skillList(ctx: CommandContext): McpSkillEntry[] {
  if (ctx.cfg.safeMode) return [];
  return ctx.mcpSkills?.() ?? [];
}

function norm(s: string): string {
  return s.toLowerCase();
}

/** 与 prompts 同款匹配：带 server 前缀则双段精确匹配，否则按名字找（多义交给调用方判）。 */
export function matchingMcpSkills(name: string, skills: McpSkillEntry[]): McpSkillEntry[] {
  const colon = name.indexOf(":");
  if (colon > 0) {
    const server = name.slice(0, colon);
    const skill = name.slice(colon + 1);
    if (!skill) return [];
    return skills.filter(
      (s) => norm(s.server) === norm(server) && norm(s.name) === norm(skill),
    );
  }
  return skills.filter((s) => norm(s.name) === norm(name));
}

/** 内置/本地技能抢走 `/name` 时，指出未触发的 MCP 技能限定名。 */
export function mcpSkillShadowNotice(name: string, skills: McpSkillEntry[]): string | null {
  const hits = matchingMcpSkills(name, skills);
  if (hits.length === 0) return null;
  const names = hits.map((s) => `/${s.server}:${s.name}`).join("、");
  return `/${name} 未触发 MCP 技能；要用这个技能请输入 ${names}。`;
}

/** 尝试把一行当成 MCP 技能处理。返回 true = 已处理（调用方不要再当未知命令）。 */
export async function tryDispatchMcpSkill(line: string, ctx: CommandContext): Promise<boolean> {
  const [nameRaw, ...rest] = line.slice(1).split(/\s+/);
  const name = (nameRaw ?? "").trim();
  if (!name) return false;
  const skills = skillList(ctx);
  if (skills.length === 0) return false;

  const hits = matchingMcpSkills(name, skills);
  if (hits.length === 0) {
    const colon = name.indexOf(":");
    if (colon > 0) {
      const serverPart = name.slice(0, colon);
      const skillPart = name.slice(colon + 1);
      const server = skills.find((s) => norm(s.server) === norm(serverPart))?.server;
      if (server && skillPart) {
        ctx.ui.warn(`MCP server "${server}" 没有技能 ${skillPart}。`);
        return true;
      }
    }
    return false;
  }
  if (hits.length > 1) {
    const names = hits.map((s) => `/${s.server}:${s.name}`).join("、");
    ctx.ui.warn(`MCP 技能 ${name} 有多个：${names}。请使用限定名，不要猜测。`);
    return true;
  }
  const skill = hits[0]!;
  const built = await buildMcpSkillText(skill, rest.join(" ").trim(), ctx);
  if (!built.ok) {
    ctx.ui.warn(built.error);
    return true;
  }
  if (!ctx.enqueueUserTurn) {
    ctx.ui.warn(`当前模式无法通过 /${skill.server}:${skill.name} 启动一轮。`);
    return true;
  }
  ctx.enqueueUserTurn(built.text);
  ctx.ui.success(`已调用 MCP 技能 /${skill.server}:${skill.name}，下一轮发送给模型。`);
  return true;
}

/** -p 路径：解析成可直接发给模型的文本，不依赖 enqueueUserTurn。 */
export async function resolveMcpSkillLine(
  line: string,
  ctx: CommandContext,
): Promise<{ handled: false } | { handled: true; ok: true; text: string } | { handled: true; ok: false; error: string }> {
  const [nameRaw, ...rest] = line.slice(1).split(/\s+/);
  const name = (nameRaw ?? "").trim();
  if (!name) return { handled: false };
  const skills = skillList(ctx);
  if (skills.length === 0) return { handled: false };
  const hits = matchingMcpSkills(name, skills);
  if (hits.length === 0) return { handled: false };
  if (hits.length > 1) {
    const names = hits.map((s) => `/${s.server}:${s.name}`).join("、");
    return { handled: true, ok: false, error: `MCP 技能 ${name} 有多个：${names}。请使用限定名，不要猜测。` };
  }
  const built = await buildMcpSkillText(hits[0]!, rest.join(" ").trim(), ctx);
  if (!built.ok) return { handled: true, ok: false, error: built.error };
  return { handled: true, ok: true, text: built.text };
}

async function buildMcpSkillText(
  skill: McpSkillEntry,
  args: string,
  ctx: CommandContext,
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  if (!ctx.mcpReadResource) {
    return { ok: false, error: `当前进程无法读取 MCP 技能 /${skill.server}:${skill.name} 的正文。` };
  }
  // skills/get 是可选的刷新：失败就退回 skills/list 的条目，不阻断加载。
  let entry = skill;
  if (ctx.mcpGetSkill) {
    try {
      const fresh = await ctx.mcpGetSkill(skill.server, skill.uri);
      if (fresh) entry = { ...fresh, server: skill.server };
    } catch {
      /* 刷新失败保留 list 条目 */
    }
  }
  let body = "";
  try {
    const read: McpResourceReadResult = await ctx.mcpReadResource(skill.server, entry.uri);
    body = read.text ?? "";
  } catch (e) {
    return { ok: false, error: `MCP 技能 /${skill.server}:${skill.name} 读取失败：${(e as Error).message}` };
  }
  if (!body.trim()) {
    return { ok: false, error: `MCP 技能 /${skill.server}:${skill.name} 的 SKILL.md 为空，未发送。` };
  }

  const prompt = buildSkillSlashPrompt({
    name: entry.name,
    body,
    args,
    sourceLine: `来源：MCP 技能 /${skill.server}:${entry.name}（${skill.server} / skill://）`,
  });
  // 附属文件只列 URI（渐进披露），模型/用户按需用 @server:uri 引用再读。
  const files = entry.files ?? [];
  if (files.length === 0) return { ok: true, text: prompt };

  const lines: string[] = [
    prompt,
    "",
    "---",
    `附属文件（位于 MCP server ${skill.server}，按需以 @${skill.server}:<uri> 引用读取）：`,
  ];
  for (const f of files) lines.push(`- @${skill.server}:${f}`);
  return { ok: true, text: lines.join("\n") };
}

/** 菜单描述用 token 预算裁剪，避免长 description 撑爆补全列表。 */
export function mcpSkillDescription(skill: McpSkillEntry): string {
  return normalizeDescription(skill.description, skill.name);
}
