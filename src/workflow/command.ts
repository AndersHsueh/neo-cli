/**
 * /workflows 与已保存命令。
 * /workflows 在静态命令表里（关着也打得出来，用来提示怎么开）。
 * 已保存的名字不进静态 COMMANDS，关着时不触发。
 */
import type { CommandContext } from "../cli/commandContext.ts";
import { decidePermission } from "../agent/policy.ts";
import { COMMANDS } from "../input/commands.ts";
import { discoverSkills, isValidSkillName } from "../skills.ts";
import { WORKFLOWS_OFF_HINT, workflowsEnabled, workflowsExposed } from "./flag.ts";
import { activeWorkflowRuntime, workflowRunningCount } from "./runtime.ts";
import { listSavedWorkflowNames, loadWorkflowFile, saveWorkflowFile } from "./store.ts";
import { WORKFLOW_API_VERSION, WORKFLOW_TOOL_NAME } from "./types.ts";
import { formatWorkflowLines } from "./view.ts";

let exitArmed = false;

export function disarmWorkflowExit(): void {
  exitArmed = false;
}

/** 有运行中的工作流时，第一次 /exit 只提示。没有则与原来一样直接退出。 */
export function blockWorkflowExit(ui: { warn: (message: string) => void }): boolean {
  const n = workflowRunningCount();
  if (n <= 0) {
    exitArmed = false;
    return false;
  }
  if (exitArmed) {
    exitArmed = false;
    return false;
  }
  exitArmed = true;
  ui.warn(
    `有 ${n} 个工作流未结束（暂停也算）。再执行一次 /exit 会退出进程并停掉它们。` +
      "若要先停：/workflows stop。Esc 不会停止或暂停工作流。",
  );
  return true;
}

export function workflowMenuEntries(cfg: CommandContext["cfg"], planning: boolean): { name: string; description: string }[] {
  if (!workflowsExposed(cfg, { nonInteractive: false, isSubagent: false, planning })) return [];
  return listSavedWorkflowNames().map((name) => ({
    name,
    description: "已保存的工作流（直接执行源码，无参）",
  }));
}

export async function handleWorkflowsCommand(arg: string, ctx: CommandContext): Promise<void> {
  const { ui, cfg } = ctx;
  const enabled = workflowsEnabled(cfg);
  const rt = activeWorkflowRuntime();
  const busy = rt?.list().filter((r) => r.status === "running" || r.status === "paused") ?? [];
  if (!enabled) {
    ui.warn(WORKFLOWS_OFF_HINT);
    const parts = arg.split(/\s+/).filter(Boolean);
    if ((parts[0] ?? "").toLowerCase() === "stop") {
      await stopWorkflow(parts.slice(1).join(" "), ctx);
      return;
    }
    if (busy.length === 0) return;
    ui.info("开关已关，但已在跑的工作流还在。可以用 /workflows stop；界面不会把它画成不存在。已保存的文件不会删除。");
    for (const line of formatWorkflowLines(busy)) ui.line(line);
    return;
  }
  const parts = arg.split(/\s+/).filter(Boolean);
  const sub = (parts[0] ?? "").toLowerCase();
  if (sub === "pause" || sub === "resume") {
    await setPaused(sub, parts.slice(1).join(" ").trim(), ctx);
    return;
  }
  if (sub === "stop") {
    await stopWorkflow(parts.slice(1).join(" ").trim(), ctx);
    return;
  }
  if (sub === "save") {
    saveWorkflow(parts.slice(1), ctx);
    return;
  }
  if (sub) {
    ui.warn("用法：/workflows · /workflows pause [id] · /workflows resume [id] · /workflows stop [id] · /workflows save <id> <name>");
    return;
  }
  const runs = rt?.list() ?? [];
  ui.blank();
  for (const line of formatWorkflowLines(runs, { controls: true })) ui.line(line);
  ui.blank();
}

async function setPaused(action: "pause" | "resume", idRaw: string, ctx: CommandContext): Promise<void> {
  const rt = activeWorkflowRuntime();
  if (!rt) {
    ctx.ui.warn("当前会话没有工作流运行时。");
    return;
  }
  const result = action === "pause" ? rt.pause(idRaw || undefined) : rt.resume(idRaw || undefined);
  if (!result.ok) {
    ctx.ui.warn(result.error);
    return;
  }
  if (action === "pause") {
    ctx.ui.success(`已暂停 ${result.id}。在飞的子代理会跑完，不再派新的；排队的还在。`);
    return;
  }
  ctx.ui.success(`已继续 ${result.id}。`);
}

async function stopWorkflow(idRaw: string, ctx: CommandContext): Promise<void> {
  const rt = activeWorkflowRuntime();
  if (!rt) {
    ctx.ui.warn("当前会话没有工作流运行时。");
    return;
  }
  const id = idRaw.trim();
  const result = rt.stop(id || undefined);
  if (!result.ok) {
    ctx.ui.warn(result.error);
    return;
  }
  ctx.ui.success(`已停止工作流 ${result.id}。这次不会把结果注入主会话。`);
}

function saveWorkflow(tokens: string[], ctx: CommandContext): void {
  const rt = activeWorkflowRuntime();
  if (!rt) {
    ctx.ui.warn("当前会话没有工作流运行时。");
    return;
  }
  const runs = rt.list();
  let id = "";
  let name = "";
  if (tokens.length === 1) {
    const done = runs.filter((r) => r.status === "done");
    if (done.length !== 1) {
      ctx.ui.warn("用法：/workflows save <id> <name>（有多个已完成的运行时必须写 id）");
      return;
    }
    id = done[0]!.id;
    name = tokens[0] ?? "";
  } else if (tokens.length >= 2) {
    id = tokens[0] ?? "";
    name = tokens[1] ?? "";
  } else {
    ctx.ui.warn("用法：/workflows save <id> <name>（无参；只保存已成功的运行）");
    return;
  }
  const run = runs.find((r) => r.id === id);
  if (!run) {
    ctx.ui.warn(`没有工作流 ${id}。`);
    return;
  }
  if (run.status !== "done") {
    ctx.ui.warn(`${id} 的状态是 ${run.status}，只有成功结束的运行可以保存。`);
    return;
  }
  if (!isValidSkillName(name)) {
    ctx.ui.warn(`名字 ${name} 不合法。要用小写字母、数字和连字符，且以字母或数字开头。`);
    return;
  }
  const taken = nameTaken(name, ctx);
  if (taken) {
    ctx.ui.warn(taken);
    return;
  }
  const source = rt.sourceFor(id);
  if (source === null) {
    ctx.ui.warn(`${id} 没有可保存的源码。`);
    return;
  }
  const saved = saveWorkflowFile({
    apiVersion: WORKFLOW_API_VERSION,
    name,
    source,
    savedAt: new Date().toISOString(),
  });
  if (!saved.ok) {
    ctx.ui.warn(saved.error);
    return;
  }
  ctx.ui.success(`已保存工作流 /${name} → ${saved.path}（API v${WORKFLOW_API_VERSION}，无参；再跑直接执行这份源码）。`);
}

function nameTaken(name: string, ctx: CommandContext): string | null {
  if (COMMANDS.some((c) => c.name === name)) return `/${name} 是内置命令，不能当作工作流名字。`;
  if (discoverSkills(ctx.cfg).some((s) => s.name === name)) {
    return `/${name} 与技能重名，已拒绝保存（不会让工作流盖住技能）。`;
  }
  if ((ctx.mcpPrompts?.() ?? []).some((p) => p.name === name)) {
    return `/${name} 与 MCP 提示词重名，已拒绝保存。`;
  }
  if ((ctx.mcpSkills?.() ?? []).some((s) => s.name === name)) {
    return `/${name} 与 MCP 技能重名，已拒绝保存。`;
  }
  return null;
}

/** 关着时返回 false，让原来的技能 / 未知路径继续走。 */
export async function tryRunSavedWorkflow(line: string, ctx: CommandContext): Promise<boolean> {
  const [nameRaw, ...rest] = line.slice(1).split(/\s+/);
  const name = (nameRaw ?? "").toLowerCase();
  if (!isValidSkillName(name)) return false;
  // 测试里的裸 ctx 可能没有 agent.opt。先安全读取；开关关着必须原样落到技能/未知路径。
  const agent = ctx.agent;
  if (!workflowsExposed(ctx.cfg, {
    nonInteractive: agent?.opt?.nonInteractive === true,
    isSubagent: agent?.opt?.isSubagent === true,
    planning: agent?.planning === true,
  })) {
    return false;
  }
  const loaded = loadWorkflowFile(name);
  if (!loaded.ok && loaded.missing) return false;
  if (discoverSkills(ctx.cfg).some((s) => s.name === name)) {
    ctx.ui.warn(`/${name} 与技能重名，不运行工作流。`);
    return false;
  }
  if ((ctx.mcpPrompts?.() ?? []).some((p) => p.name === name) || (ctx.mcpSkills?.() ?? []).some((s) => s.name === name)) {
    ctx.ui.warn(`/${name} 与 MCP 重名，不运行工作流。`);
    return false;
  }
  if (!loaded.ok) {
    ctx.ui.warn(loaded.error);
    return true;
  }
  const args = rest.join(" ").trim();
  if (args) {
    ctx.ui.warn(`工作流 /${name} 不接受参数。`);
    return true;
  }
  const decision = decidePermission(ctx.agent.mode, WORKFLOW_TOOL_NAME);
  if (!decision.allow) {
    if (decision.reason === "plan") {
      ctx.ui.warn("plan 模式不允许运行工作流脚本。");
      return true;
    }
    const question = `run_workflow — 是否允许运行已保存的工作流 /${name}（直接执行保存的源码，不经模型重写；不是 run_js）`;
    const rtForAsk = activeWorkflowRuntime();
    const ok = rtForAsk
      ? await rtForAsk.confirmShared(question)
      : await ctx.ui.confirm(question);
    if (!ok) {
      ctx.ui.info("已拒绝。");
      return true;
    }
  }
  const rt = activeWorkflowRuntime();
  if (!rt) {
    ctx.ui.warn("当前会话没有工作流运行时。");
    return true;
  }
  const started = rt.start({ source: loaded.workflow.source, origin: `/${name}` });
  ctx.ui.success(`已启动 ${started.id}（/${name}，直接执行保存的源码，不经模型重写）。`);
  return true;
}
