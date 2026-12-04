/**
 * 工具、协作、目标与任务命令
 */
import {
  detectAndRecordModelWindow,
  formatCapabilityGapHint,
  formatModelWindowLines,
  resolveAndApplyModelWindow,
} from "../env/modelWindows.ts";
import { loadEnv } from "../env/probe.ts";
import { formatEnvForCli } from "../env/render.ts";
import { syncEnvPage } from "../env/wiki.ts";
import type { RewindMode } from "../rewind.ts";
import type { DriveSpec } from "../drive.ts";
import { decidePermission } from "../agent/policy.ts";
import { formatInterval, parseLoopCommand } from "../loop.ts";
import { handleAutomation } from "../automation/handle.ts";
import { parseMonitorCommand } from "../monitor.ts";
import { parseWatchCommand } from "../watchFiles.ts";
import { formatShellJobs } from "../tools/backgroundShell.ts";
import { ensureScopeLayout } from "../memory/layout.ts";
import { renameSession } from "../mailbox/identity.ts";
import * as mailboxState from "../mailbox/state.ts";
import { HOOK_EVENTS, describeHook } from "../hooks/index.ts";
import { renderMarkdown } from "../ui/render.ts";
import { makeListPeersTool } from "../tools/mailbox.ts";
import { agentTeamsEnabled } from "../team/flag.ts";
import { findTeamBySession, formatTeam, loadTeam, reconcileLostMembers } from "../team/store.ts";
import { openTeammateTranscript } from "../team/transcript.ts";
import { mainToolNames, toolNames } from "../tools/index.ts";
import { CODE_MODE_TOOL_NAME, codeModeExposed } from "../tools/codeMode.ts";
import { workflowsExposed } from "../workflow/flag.ts";
import { handleWorkflowsCommand } from "../workflow/command.ts";
import { WORKFLOW_TOOL_NAME } from "../workflow/types.ts";
import { formatTodos } from "../tools/todo.ts";
import type { ToolCtx } from "../tools/types.ts";
import { c, displayWidth, fitPrompt } from "../ui/theme.ts";
import { handleVoiceCommand } from "./voiceCommand.ts";

import type { CommandContext } from "./commandContext.ts";
import { SAFE_MODE_NOTICE } from "./safeMode.ts";
import { formatDoctorReport, runDoctorCheckup } from "./doctor.ts";

export async function handleSystemCommands(cmd: string, arg: string, rest: string[], ctx: CommandContext): Promise<boolean> {
  const {
    agent, ui, cfg, meta, mailbox,
    injectMailbox, onNameChange, loop, tasks, shells, monitors, rewind, drive,
    watchFiles,
  } = ctx;
  const memoryMode = ctx.memoryMode ?? "interactive";
  switch (cmd) {
    case "voice":
      await handleVoiceCommand(arg, ctx);
      return true;

    case "tools": {
      // 规划态控制工具只在规划态可见（issue #14），平时不列出来 ——
      // 否则用户会以为现在就能调 submit_plan。
      const baseNames = agent.planning ? toolNames(cfg) : mainToolNames(cfg);
      // issue #71：Code Mode 只在交互 TUI 且实验开关打开时暴露。
      // 不能只靠 CONDITIONAL_TOOL_NAMES —— mainToolNames 会把它滤掉。
      const expose = {
        nonInteractive: agent.opt.nonInteractive === true,
        isSubagent: agent.opt.isSubagent === true,
        planning: agent.planning,
      };
      const codeModeOn = codeModeExposed(cfg, expose);
      const workflowsOn = workflowsExposed(cfg, expose);
      let names = codeModeOn
        ? (baseNames.includes(CODE_MODE_TOOL_NAME) ? baseNames : [...baseNames, CODE_MODE_TOOL_NAME])
        : baseNames.filter((n) => n !== CODE_MODE_TOOL_NAME);
      names = workflowsOn
        ? (names.includes(WORKFLOW_TOOL_NAME) ? names : [...names, WORKFLOW_TOOL_NAME])
        : names.filter((n) => n !== WORKFLOW_TOOL_NAME);
      // issue #68：MCP 延迟加载下，注册表里的 MCP 工具分两种命运 ——
      // 带完整 schema 进请求（已装入 / alwaysLoad），或只出现在系统提示的目录短节里。
      // 混在一行里列出来会让人以为「列了就能调」，所以分两段显示。
      const inCtx = new Set(agent.toolSpecsFor().map((s) => s.function.name));
      const loadedMcp = names.filter((n) => n.startsWith("mcp__") && inCtx.has(n));
      const catalogOnly = names.filter((n) => n.startsWith("mcp__") && !inCtx.has(n));
      const plain = names.filter((n) => !n.startsWith("mcp__"));
      ui.blank();
      ui.kv("可用工具", String(names.length));
      for (const t of plain) ui.line(`  ${c.tool("⚡")} ${c.text(t)}`);
      if (loadedMcp.length > 0) {
        ui.line(
          `  ${c.tool("⚡")} ${c.text("MCP")} ${c.dim(`已装入上下文 ${loadedMcp.length} 个（带完整 schema）`)}`,
        );
        for (const t of loadedMcp) ui.line(`    ${c.text(t)}`);
      }
      if (catalogOnly.length > 0) {
        ui.line(
          `  ${c.dim("◇")} ${c.text("MCP")} ${c.dim(`仅目录 ${catalogOnly.length} 个（只有名字与简述，没有 schema）`)}`,
        );
        for (const t of catalogOnly) ui.line(`    ${c.dim(t)}`);
        ui.line(c.dim(`  未装入的工具用 tool_search 搜索装入，或直接点名调用（照走审批并自动装入）。`));
      }
      if (agent.planning) {
        ui.line(c.dim("  当前在规划态：只读工具 + submit_plan / exit_plan_mode"));
      } else {
        ui.line(c.dim("  规划态（/plan）会额外出现 submit_plan / exit_plan_mode"));
      }
      ui.blank();
      return true;
    }

    case "hooks": {
      // issue #3：一眼看清「配了哪些生命周期 hook、哪条写错了被丢弃」。
      // hooks 不是权限系统 —— 这里刻意不展示任何「放行/拒绝」策略，
      // 免得用户误以为它是 #4 那种 allow/deny 规则表。
      if (cfg.safeMode) {
        ui.blank();
        ui.kv("hooks", c.dim("未加载"));
        ui.info(SAFE_MODE_NOTICE);
        ui.blank();
        return true;
      }
      const h = cfg.hooks;
      const total = HOOK_EVENTS.reduce((n, ev) => n + h.hooks[ev].length, 0);
      ui.blank();
      ui.kv("hooks", h.enabled ? c.ok("已启用") : c.dim("未启用"));
      ui.kv("来源", "settings.json 顶层 hooks 段（会话启动时加载，改配置需重启）");
      if (total === 0) {
        ui.info("没有配置任何 hook。");
      } else {
        for (const ev of HOOK_EVENTS) {
          const list = h.hooks[ev];
          if (list.length === 0) continue;
          ui.line(`  ${c.accent(ev)} ${c.dim(`${list.length} 条`)}`);
          for (const hook of list) {
            ui.line(`    ${c.dim("·")} ${hook.command}`);
            ui.line(`      ${c.dim(describeHook(hook))}`);
          }
        }
      }
      if (h.warnings.length > 0) {
        ui.blank();
        ui.warn(`配置告警 ${h.warnings.length} 条（写错的条目已丢弃，不影响启动）：`);
        for (const w of h.warnings) ui.line(`  ${c.dim("·")} ${w}`);
      }
      ui.blank();
      ui.line(
        c.dim(
          "  plan 模式下 hook 一律不执行（只读承诺优先）；子代理的工具调用同样触发 Pre/PostToolUse，" +
            "TurnEnd 只在主代理回合结束触发。Notification 按 reason 过滤（permission_prompt / turn_end），" +
            "在弹审批框之前与轮末触发，恒不阻断。" +
            "SessionStart 在会话开始（new / resume / clear / fork）触发一次，失败只诊断；" +
            "UserPromptSubmit 只对真实用户输入触发（-p 一次 / ACP 每次 prompt / 交互每条输入），exit 2 阻断该输入；" +
            "Stop 在模型正常终止后触发，只有 JSON decision:block + 非空 reason 才续跑，每条用户输入最多一次；" +
            "PreCompact 在任何破坏历史的动作之前触发（matcher 匹配 trigger=manual/auto），exit 2 拒绝本次压缩。" +
            "SubagentStart / SubagentStop 在父会话上下文于子代理真正派出后与结束时触发（matcher 只认 agent_type=task）；" +
            "Start 不可阻断、失败只诊断，本切不向子代理注入 additionalContext；" +
            "Stop 的 reason 为 completed / error / cancelled，不续跑、不做 prevent-stop；" +
            "/tasks chat 续跑不打第二次 Start，该次结束仍打 Stop（这次 Stop 可能没有成对的 Start）。",
        ),
      );
      ui.blank();
      return true;
    }

    case "mcp": {
      // issue #2：一眼看清「接了哪些外部 server、连上没有、各贡献几个工具、错在哪」。
      if (cfg.safeMode) {
        ui.blank();
        ui.kv("mcp", c.dim("未加载"));
        ui.info(SAFE_MODE_NOTICE);
        ui.blank();
        return true;
      }
      if (ctx.mcpRefresh) {
        try {
          await ctx.mcpRefresh();
        } catch {
          /* 刷新失败保留上次成功清单，下面仍按快照展示 */
        }
      }
      const states = ctx.mcp?.();
      if (!states) {
        ui.warn("当前进程没有接入 MCP（未配置 mcpServers，或不在主循环里）。");
        ui.info("在 settings.json 顶层加 mcpServers 段后重启 neo；/help 里有示例。");
        return true;
      }
      if (states.length === 0) {
        ui.info("没有配置 MCP server。在 settings.json 顶层加 mcpServers 段（stdio）后重启。");
        return true;
      }
      ui.blank();
      const connected = states.filter((s) => s.status === "connected");
      const tools = connected.reduce((n, s) => n + s.tools.length, 0);
      const resources = connected.reduce((n, s) => n + (s.resources?.length ?? 0), 0);
      const prompts = connected.reduce((n, s) => n + (s.prompts?.length ?? 0), 0);
      const rejected = states.reduce((n, s) => n + (s.rejected?.length ?? 0), 0);
      ui.kv(
        "MCP server",
        `${states.length} 个（已连接 ${connected.length}，工具 ${tools} 个，资源 ${resources} 个，提示词 ${prompts} 个` +
          (rejected > 0 ? `，注册失败 ${rejected} 个）` : "）"),
      );
      for (const s of states) {
        const tag =
          s.status === "connected"
            ? c.ok("已连接")
            : s.status === "error"
              ? c.err("失败")
              : s.status === "disabled"
                ? c.dim("已禁用")
                : c.warn("未连接");
        const meta =
          s.status === "connected"
            ? `${s.tools.length} 个工具 · ${s.resources?.length ?? 0} 个资源 · ${s.prompts?.length ?? 0} 个提示词`
            : "";
        // issue #29：传输类型一眼可见（stdio 本地进程 / http 远程端点）。
        const transport = s.transport ? c.dim(`  [${s.transport}]`) : "";
        ui.line(`  ${c.tool("⚡")} ${c.text(s.name)}${transport}  ${tag}${meta ? c.dim(`  ${meta}`) : ""}`);
        if (s.status === "connected") {
          // 只列**注册成功**的工具：注册失败的既不在模型工具清单里，也不该在这里
          // 显示成可用 —— 否则用户会以为能调，模型却根本看不见。
          for (const t of s.tools) {
            const remote = s.toolEntries?.find((e) => e.name === t)?.remote;
            ui.line(`      ${c.dim(t)}${remote && remote !== t ? c.dim(`  ← ${remote}`) : ""}`);
          }
          for (const r of s.rejected ?? []) {
            ui.line(
              `      ${c.warn("✖")} ${c.warn(r.name)} ${c.dim(`← ${r.remote}`)}  ${c.warn("不可用")}` +
                `  ${c.dim(r.reason)}`,
            );
          }
        } else if (s.error) {
          ui.line(`      ${c.warn(s.error)}`);
        }
      }
      ui.line(c.dim("  MCP 工具名形如 mcp__<server>__<tool>，调用前需审批，plan 模式下不可执行。"));
      if (rejected > 0) {
        ui.line(c.dim("  标 ✖ 的工具注册失败（重名等），模型看不到也调不到；改名或停用冲突的 server 后重启。"));
      }
      ui.blank();
      return true;
    }

    case "doctor":
    case "checkup": {
      const report = runDoctorCheckup({
        cwd: cfg.cwd,
        safeMode: cfg.safeMode === true,
        mcpStates: ctx.mcp ? ctx.mcp() : [],
      });
      ui.blank();
      ui.line(formatDoctorReport(report));
      ui.blank();
      return true;
    }

    case "env": {
      const refresh = arg === "refresh";
      const loaded = loadEnv({ cfg, persist: memoryMode === "interactive", force: refresh });
      if (!loaded) {
        ui.warn("环境探测已关闭（settings.env.enabled=false 或 NEO_ENV_DISABLE=1）");
        return true;
      }
      ui.blank();
      ui.line(
        formatEnvForCli(loaded.snapshot, {
          snapshotPath: loaded.snapshotPath,
          fromCache: loaded.fromCache,
          probeMs: loaded.probeMs,
          persisted: loaded.persisted,
        }),
      );
      // A2：refresh 时顺带探测当前模型窗口；平时展示 env 里已有的事实。
      if (refresh) {
        const info = await detectAndRecordModelWindow(cfg);
        resolveAndApplyModelWindow(cfg);
        if (info?.contextWindow) {
          ui.info(`已探测 ${cfg.model} 上下文窗口：${info.contextWindow.toLocaleString()} tokens`);
        } else {
          ui.info("未能从 /models 探测到窗口元数据（不影响会话，溢出错误会自动学习）。");
        }
      }
      const windowLines = formatModelWindowLines(cfg);
      if (windowLines.length > 0) {
        ui.line(c.dim("模型能力（env 事实 + settings 手写）："));
        for (const line of windowLines) ui.line(`  ${line}`);
      }
      const gap = formatCapabilityGapHint(cfg);
      if (gap) ui.info(gap);
      if (memoryMode === "interactive" && cfg.env?.wikiPage !== false) {
        try {
          const layout = ensureScopeLayout("user", cfg.cwd, cfg.memory.userWikiDir);
          const r = syncEnvPage(layout, loaded.snapshot);
          ui.info(
            r.action === "unchanged"
              ? `环境页已是最新 ${r.pagePath}`
              : `环境页已${r.action === "created" ? "创建" : "更新"} ${r.pagePath}${r.logged ? "（已记 log）" : ""}`,
          );
        } catch (e) {
          ui.warn(`环境页写入失败：${(e as Error).message}`);
        }
      }
      ui.blank();
      return true;
    }

    // issue #109：会话通道（聊天桥）——启用 / 停用 / 配对 / 白名单。
    case "channel": {
      const ctl = ctx.channels;
      if (!ctl) {
        ui.warn("会话通道不可用（本入口未装配通道：-p / 非交互模式）");
        return true;
      }
      const [subRaw, ...subRest] = arg.split(/\s+/).filter(Boolean);
      const sub = (subRaw ?? "").toLowerCase();
      const kindRaw = (subRest[0] ?? "telegram").toLowerCase();
      const kind = kindRaw === "telegram" ? "telegram" : null;
      if (sub === "" || sub === "list" || sub === "status") {
        for (const line of ctl.status()) ui.line(line);
        return true;
      }
      if (sub === "pair") {
        if (!kind) { ui.warn("未知通道；当前支持：telegram"); return true; }
        const r = ctl.pair(kind);
        ui.blank();
        ui.success(`通道 ${kind} 配对码：${r.code}`);
        ui.line(c.dim(`在 ${kind} 里把这条配对码发给 bot（${Math.round((r.expiresAt - Date.now()) / 1000)}s 内有效，一次性）。`));
        ui.warn("配对码等于授权：只在你本人控制的聊天里发送，不要转发。配对成功后该发送者进入白名单。");
        ui.blank();
        return true;
      }
      if (sub === "start" || sub === "enable") {
        if (!kind) { ui.warn("未知通道；当前支持：telegram"); return true; }
        ctl.enable(kind);
        ui.success(`已启用通道 ${kind}（未授权发送者仍需配对）`);
        return true;
      }
      if (sub === "stop" || sub === "disable") {
        if (!kind) { ui.warn("未知通道；当前支持：telegram"); return true; }
        ui.success(ctl.disable(kind) ? `已停用通道 ${kind}，入口已切断` : `通道 ${kind} 本就未启用`);
        return true;
      }
      if (sub === "allow" || sub === "deny") {
        const senderId = (subRest[1] ?? "").trim();
        if (!kind || !senderId) {
          ui.warn(`用法：/channel ${sub} <kind> <sender-id>；例如 /channel allow telegram 12345678`);
          return true;
        }
        const allow = sub === "allow";
        ui.success(ctl.setAllow(kind, senderId, allow) ? `已${allow ? "加入" : "移出"}白名单：${senderId}` : `${senderId} 状态未变化`);
        return true;
      }
      if (sub === "relay") {
        const v = (subRest[0] ?? "").toLowerCase();
        if (v !== "on" && v !== "off") { ui.warn("用法：/channel relay on|off（一轮结束后是否自动把正文回写原聊天）"); return true; }
        ctl.setAutoRelay(v === "on");
        ui.success(`自动回写已${v === "on" ? "开启" : "关闭"}`);
        return true;
      }
      ui.warn("用法：/channel [list] · /channel pair telegram · /channel start|stop telegram · /channel allow|deny telegram <sender-id> · /channel relay on|off");
      return true;
    }

    case "peers": {
      if (!mailbox) {
        ui.warn("跨会话信箱未启用（-p / 非交互模式不参与协作）");
        return true;
      }
      const out = await makeListPeersTool({ mailbox }).execute(arg ? { target: arg } : {}, {} as ToolCtx);
      ui.line(typeof out === "string" ? out : out.text);
      return true;
    }

    case "team": {
      if (!agentTeamsEnabled(cfg)) {
        ui.warn("Agent Teams 未开启：设置 experimental.agent_teams=true 或 NEO_EXPERIMENTAL_AGENT_TEAMS=1（默认关闭）");
        return true;
      }
      if (!mailbox) {
        ui.warn("跨会话信箱未启用，无法使用 Agent Teams（-p / 非交互模式不参与）");
        return true;
      }
      const [subRaw, ...subRest] = arg.split(/\s+/).filter(Boolean);
      const sub = (subRaw ?? "").toLowerCase();
      const teamIdArg = sub === "send" || sub === "log" || sub === "transcript"
        ? subRest.find((x) => x.includes("="))?.split("=")[1] ?? ""
        : arg.trim();
      const effectiveTeamId = teamIdArg || findTeamBySession(meta.id)?.id || "default";

      if (sub === "send") {
        const [target, ...rest] = subRest.filter((x) => !x.startsWith("team_id="));
        const body = rest.join(" ").trim();
        if (!target || !body) {
          ui.warn("用法：/team send <队友名|session-id> <正文>");
          return true;
        }
        try {
          mailbox.send(target, body);
          ui.success(`已直接发给 ${target}（不经过队长转发）`);
        } catch (e) {
          ui.error(`发送失败：${(e as Error).message}`);
        }
        return true;
      }
      if (sub === "log" || sub === "transcript") {
        const team = loadTeam(effectiveTeamId);
        if (!team) {
          ui.warn(`队伍 ${effectiveTeamId} 不存在`);
          return true;
        }
        const target = subRest.filter((x) => !x.startsWith("team_id=")).join(" ").trim();
        if (!target) {
          ui.warn(`用法：/team ${sub} <队友名|session-id>（可用 /team 看成员）`);
          return true;
        }
        const r = openTeammateTranscript(team, target);
        ui.line(r.header || r.body);
        if (r.header) ui.line(r.body);
        return true;
      }
      const team = loadTeam(effectiveTeamId);
      if (!team) {
        ui.info(`队伍 ${effectiveTeamId} 还不存在。让模型用 team_spawn 拉起队友，或先建队。`);
        return true;
      }
      // 复审项 2：显示前刷新 lost 状态（进程已死但没走到退出钩子的成员）。
      try {
        reconcileLostMembers(team.id, (pid) => {
          try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
        });
      } catch {
        // 刷新失败不阻塞查看
      }
      ui.line(formatTeam(loadTeam(team.id) ?? team, ui.width));
      return true;
    }

    case "inbox": {
      if (!mailbox) {
        ui.warn("跨会话信箱未启用（-p / 非交互模式不参与协作）");
        return true;
      }
      const [subRaw, ...subRest] = arg.split(/\s+/).filter(Boolean);
      const sub = (subRaw ?? "").toLowerCase();
      if (sub === "release") {
        const id = subRest.join(" ").trim();
        if (!id) {
          ui.warn("用法：/inbox release <消息 id>");
          return true;
        }
        const env = mailbox.release(id);
        if (!env) {
          ui.warn(`未找到 held 消息 ${id}`);
          return true;
        }
        ui.success(`已放行 ${id}`);
        // 放行等价于一次正常投递：补记回执 / last_inbound / 消账，保证回信 exec 与状态机一致
        try {
          mailboxState.recordReceipt(
            mailbox.root,
            mailbox.sessionId,
            { message_id: env.id, from: env.from.session, received_at: new Date().toISOString() },
            cfg.mailbox.receiptMax,
          );
          mailboxState.noteInbound(mailbox.root, mailbox.sessionId, {
            from: env.from.session,
            message_id: env.id,
          });
          mailboxState.resolveDelegation(mailbox.root, mailbox.sessionId, {
            reply_to: env.reply_to ?? null,
            from: env.from.session,
          });
        } catch {
          // 状态记录失败不影响放行
        }
        injectMailbox?.(env);
        return true;
      }
      const held = mailbox.heldIds();
      ui.blank();
      if (held.length === 0) {
        ui.info("没有 held 消息。");
        ui.blank();
        return true;
      }
      ui.kv("held 消息", String(held.length));
      for (const id of held) ui.line(`  ${c.accent(id)} ${c.dim(`（/inbox release ${id}）`)}`);
      ui.blank();
      return true;
    }

    // 目标锚（2026-10-26）：只由人写，模型只读。
    // 无参数 = 查看当前目标；/goal clear = 清除。
    case "goal": {
      if (!mailbox) {
        ui.warn("跨会话信箱未启用（-p / 非交互模式不参与协作）");
        return true;
      }
      const text = arg.trim();
      try {
        if (!text) {
          const g = mailboxState.readGoal(mailbox.root, mailbox.sessionId);
          if (!g) {
            ui.info("本会话尚未设置目标锚。用法：/goal <一句话目标>");
          } else {
            ui.kv("目标", g.text);
            ui.kv("设定", `${g.set_at}（${g.set_by}）`);
          }
          ui.blank();
          return true;
        }
        if (text === "clear") {
          mailboxState.setGoal(mailbox.root, mailbox.sessionId, "");
          ui.success("目标锚已清除。");
          return true;
        }
        const s = mailboxState.setGoal(mailbox.root, mailbox.sessionId, text, { by: "user" });
        ui.success(`目标锚已设置：${s.goal?.text ?? ""}`);
        ui.line(c.dim("每轮请求前会把它连同工具预算一起告诉模型；模型不能改写它。"));
        ui.blank();
      } catch (e) {
        ui.warn(`设置目标失败：${(e as Error).message}`);
      }
      return true;
    }

    // 定时 / 自节奏循环提示（issue #25）：时钟驱动，与 /goal（条件驱动）正交。
    case "loop": {
      if (!loop) {
        ui.warn("循环提示仅在交互会话可用（-p / 非交互模式不支持）。");
        return true;
      }
      const parsed = parseLoopCommand(arg);
      if (parsed.kind === "error") {
        ui.warn(parsed.message);
        return true;
      }
      if (parsed.kind === "stop") {
        loop.stop();
        ui.success("已停止循环。");
        return true;
      }
      if (parsed.kind === "start") {
        if (parsed.warning) ui.warn(parsed.warning);
        loop.start(parsed.spec);
        const modeText =
          parsed.spec.mode === "self" ? "自节奏（上一轮结束后）" : `每 ${formatInterval(parsed.spec.intervalMs)}`;
        ui.success(`已启动循环：${modeText}`);
        for (const line of loop.status(ui.width)) ui.line(c.dim(`  ${line}`));
        ui.line(c.dim("  /loop 看状态 · /loop stop 停止 · 忙碌时该拍会被丢弃"));
        return true;
      }
      // status
      for (const line of loop.status(ui.width)) ui.line(line);
      return true;
    }

    // 持久化本地定时任务（issue #103）：会话关闭后仍按 cron / 间隔执行。
    case "automation": {
      await handleAutomation(arg, ui, cfg);
      return true;
    }

    // 目标驱动自动续跑（issue #24 / #50）：检查命令 exit 0 = 已验证；--judge 走模型判断。
    case "drive": {
      if (!drive) {
        ui.warn("当前会话不支持自动续跑（未接线；-p 单次模式不可用）。");
        return true;
      }
      const text = arg.trim();
      if (text === "" || text === "status") {
        for (const line of drive.status(ui.width)) ui.line(line);
        ui.line(
          c.dim(
            "用法：/drive <检查命令> -- <提示> [--max N] · /drive --judge \"<完成标准>\" -- <提示> · /drive stop。" +
              "例：/drive bun test -- 把测试修到全绿（检查命令 exit 0 = 已验证）；" +
              "/drive --judge \"README 可读性已改好\" -- 改 README（模型判断，来源标注为模型判断）",
          ),
        );
        return true;
      }
      if (text === "stop") {
        drive.stop();
        ui.success("已停止自动续跑。");
        return true;
      }
      // 语法：/drive [--max N] [--judge "<标准>"] [<检查命令>] -- <提示>
      // 分隔符允许出现在行首（`-- 提示`，此时完成条件为空 → 走「两者都缺」的用法错误）。
      const sep = text.startsWith("-- ") ? 0 : text.indexOf(" -- ");
      if (sep === -1) {
        ui.warn("缺少 `--` 分隔符。用法：/drive [--max N] [--judge \"<标准>\"] [<检查命令>] -- <提示>");
        return true;
      }
      let left = text.slice(0, sep).trim();
      const right = text.slice(sep + 4).trim();
      // 完成条件在 `--` 之前：空着就是两者都缺。
      if (left === "") {
        ui.warn("缺少完成条件：给检查命令（exit 0 = 已验证）或 --judge \"<标准>\"（模型判断）。");
        return true;
      }
      const maxMatch = /^--max\s+(\d+)\s+(.*)$/.exec(left);
      if (maxMatch) left = (maxMatch[2] ?? "").trim();
      // --judge "<标准>"：可出现在检查命令前后；引号可省（取到行尾），标准里允许空格。
      let criteria = "";
      const judgeQuoted = /--judge\s+"([^"]*)"\s*/.exec(left);
      if (judgeQuoted) {
        criteria = (judgeQuoted[1] ?? "").trim();
        left = `${left.slice(0, judgeQuoted.index)} ${left.slice(judgeQuoted.index + judgeQuoted[0].length)}`.trim();
      } else {
        const judgeBare = /--judge\s+(.+)$/.exec(left);
        if (judgeBare) {
          criteria = (judgeBare[1] ?? "").trim();
          left = left.slice(0, judgeBare.index).trim();
        }
      }
      const check = left.trim();
      if (check === "" && criteria === "") {
        ui.warn("缺少完成条件：给检查命令（exit 0 = 已验证）或 --judge \"<标准>\"（模型判断）。");
        return true;
      }
      const spec: DriveSpec = {
        check,
        ...(criteria !== "" ? { judge: { criteria } } : {}),
        prompt: right,
        maxRounds: maxMatch ? Number(maxMatch[1]) : 5,
      };
      const r = drive.start(spec);
      if (!r.ok) {
        ui.warn(r.error);
        return true;
      }
      const parts: string[] = [];
      if (spec.check !== "") parts.push(`检查命令 \`${spec.check}\`（exit 0 = 已验证）`);
      if (spec.judge) parts.push(`模型判断（标准：${spec.judge.criteria}）`);
      ui.success(`已启动自动续跑：${parts.join(" + ")}，最多 ${spec.maxRounds} 轮`);
      for (const line of drive.status(ui.width)) ui.line(c.dim(`  ${line}`));
      ui.line(c.dim("  每轮结束先跑检查（有的话），未过再问模型判断；通过/到上限/连续空转/`/drive stop` 时停"));
      return true;
    }

    // 按轮次回滚（issue #27）：/rewind（列表）· /rewind <n|last> [code|conversation|both]
    case "rewind": {
      if (!rewind) {
        ui.warn("当前会话不支持按轮次回滚（未接线）。");
        return true;
      }
      const parts = arg.split(/\s+/).filter((x) => x !== "");
      const sub = parts[0] ?? "";
      if (sub === "" || sub === "list") {
        const turns = rewind.list();
        if (turns.length === 0) {
          ui.info("还没有可回滚的轮次（每个用户轮次会自动记一个检查点，含当轮写过的文件）。");
        } else {
          ui.blank();
          for (const t of turns) {
            const time = t.at.slice(11, 19);
            const files = t.checkpointSeqs.length > 0 ? ` · ${t.checkpointSeqs.length} 个文件检查点` : "";
            const prefix = `  [${t.index}] ${time}  `;
            const cols = ui.width > 20 ? ui.width : 80;
            const prompt = fitPrompt(t.prompt, Math.max(4, cols - displayWidth(prefix) - displayWidth(files)));
            ui.line(`  [${t.index}] ${c.dim(time)}  ${c.text(prompt)}${c.dim(files)}`);
          }
          ui.line(
            c.dim(
              "  /rewind <n|last> [code|conversation|both] 回到该轮之前；默认 both（代码+对话）；" +
                "只覆盖 write_file/edit_file 写过的文件，shell 改的不跟踪",
            ),
          );
        }
        return true;
      }
      const target = sub === "last" ? ("last" as const) : Number(sub);
      if (target !== "last" && (!Number.isInteger(target) || target < 0)) {
        ui.warn(`轮次写法不对："${sub}"（用数字或 last）`);
        return true;
      }
      const modeRaw = parts[1] ?? "both";
      const mode: RewindMode = modeRaw === "code" || modeRaw === "conversation" ? modeRaw : "both";
      if (modeRaw !== mode && modeRaw !== "both") {
        ui.warn(`模式 "${modeRaw}" 不认识，按 both 处理（可选 code / conversation / both）`);
      }
      const r = rewind.apply(target, mode);
      if (r.turnsRemoved === 0) {
        for (const note of r.notes) ui.warn(note);
        return true;
      }
      ui.success(
        `已回滚 ${r.turnsRemoved} 轮（code+conversation=${mode}）：` +
          `对话 -${r.messagesRemoved} 条，文件恢复 ${r.filesRestored} 处` +
          (r.filesSkipped > 0 ? `，跳过 ${r.filesSkipped} 处（快照缺失/过大）` : ""),
      );
      for (const note of r.notes) ui.line(c.dim(`  ${note}`));
      return true;
    }

    // 事件驱动监视（issue #87）：用户可独立启/列/停，不要只能靠问模型。
    // #58：编辑器 AI 注释监视（AI! 改码 / AI? 提问）。
    case "watch": {
      if (!watchFiles) {
        ui.warn("当前会话不支持文件监视（未接线，-p / 非交互模式不可用）。");
        return true;
      }
      const parsed = parseWatchCommand(arg);
      if (parsed.kind === "error") {
        ui.warn(parsed.message);
        return true;
      }
      if (parsed.kind === "status") {
        ui.line(watchFiles.status());
        return true;
      }
      if (parsed.kind === "stop") {
        watchFiles.stop();
        ui.success("已停止文件监视，无残留监听。");
        return true;
      }
      // start：plan 只读闸门下不启动（它会写文件移除注释）。
      const mode = agent.effectiveMode ?? agent.mode;
      if (mode === "plan") {
        ui.warn("plan 模式禁止启动文件监视（改码后会移除注释，属于写操作）。");
        return true;
      }
      if (watchFiles.running()) {
        ui.info("文件监视已在运行。");
        return true;
      }
      watchFiles.start();
      ui.success("已开启文件监视：保存含 AI! / AI? 注释的文件即触发一轮。");
      return true;
    }

    case "monitor": {
      if (!monitors) {
        ui.warn("当前会话不支持监视（未接线）。");
        return true;
      }
      const parsed = parseMonitorCommand(arg);
      if (parsed.kind === "error") {
        ui.warn(parsed.message);
        return true;
      }
      if (parsed.kind === "stop") {
        const n = monitors.stop(parsed.id);
        if (parsed.id === "all") {
          if (n > 0) ui.success(`已取消 ${n} 条监视。`);
          else ui.info("没有可取消的监视。");
        } else if (n > 0) ui.success(`已取消监视 ${parsed.id}。`);
        else ui.info(`没有正在运行的监视 ${parsed.id}。`);
        return true;
      }
      if (parsed.kind === "list") {
        for (const line of monitors.listLines(ui.width)) ui.line(line);
        return true;
      }
      // start：plan 拒；ask 走与 shell 同款确认。
      const mode = agent.effectiveMode ?? agent.mode;
      const decision = decidePermission(mode, "monitor");
      if (!decision.allow && decision.reason === "plan") {
        ui.warn(`plan 模式禁止执行 shell：${parsed.command}`);
        return true;
      }
      if (!decision.allow) {
        const ok = await ui.confirm(`monitor — 监视: ${parsed.command}`);
        if (!ok) {
          ui.info("已拒绝。");
          return true;
        }
      }
      const started = monitors.start({ command: parsed.command, timeoutMs: parsed.timeoutMs });
      if (!started.ok) {
        ui.warn(started.error);
        return true;
      }
      // 成功行由 MonitorTable.onUserVisible 打出（与工具启动同一条文案）。
      return true;
    }

    // 后台长驻 shell（issue #28）：列表 / 停止。发起权在模型的 shell 工具（background: true）。
    case "ps": {
      if (!shells) {
        ui.warn("当前会话不支持后台 shell（未接线）。");
        return true;
      }
      const sub = arg.split(/\s+/).filter((x) => x !== "")[0] ?? "";
      if (sub === "kill") {
        const target = arg.split(/\s+/).filter((x) => x !== "")[1] ?? "all";
        const n = shells.kill(target);
        if (n > 0) ui.success(`已停止 ${n} 个后台命令。`);
        else ui.info("没有可停止的运行中命令。");
        return true;
      }
      for (const line of formatShellJobs(shells.list(), ui.width)) ui.line(line);
      return true;
    }

    // 旁支提问（issue #61）：基于当前上下文回答一个独立问题，**不入历史、不调工具**。
    case "btw": {
      const question = arg.trim();
      if (!question) {
        ui.warn("用法：/btw <问题>（基于当前上下文回答，不写入对话历史）");
        return true;
      }
      // -p 一次性模式没有「当前会话上下文」可言，也不该在无人值守时发旁支请求。
      if (memoryMode === "oneshot") {
        ui.warn("/btw 仅交互会话可用（-p 单次模式没有可持续的会话上下文）。");
        return true;
      }
      const r = await agent.askSide(question);
      if (!r.ok) {
        ui.warn(`/btw 失败：${r.error}`);
        return true;
      }
      ui.blank();
      ui.line(renderMarkdown(r.answer, Number.isFinite(ui.width) ? ui.width : 100));
      ui.blank();
      return true;
    }

    // 动态工作流（issue #129）。关着也进这里，用来提示怎么开，而不是报未知命令。
    case "workflows": {
      await handleWorkflowsCommand(arg, ctx);
      return true;
    }

    // 后台子代理任务（issue #16）：列表 / 取消。发起权在模型的 task 工具（background: true）。
    case "tasks": {
      if (!tasks) {
        ui.warn("当前会话不支持后台子代理（未接线）。");
        return true;
      }
      const sub = arg.split(/\s+/).filter((x) => x !== "")[0] ?? "";
      if (sub === "cancel") {
        const target = arg.split(/\s+/).filter((x) => x !== "")[1] ?? "all";
        const n = tasks.cancel(target);
        if (n > 0) ui.success(`已取消 ${n} 个后台任务。`);
        else ui.info("没有可取消的运行中任务。");
        return true;
      }
      // issue #48：/tasks chat <id> <消息> —— 给已完成的任务追加一条消息并继续该子代理。
      if (sub === "chat") {
        const parts = arg.split(/\s+/).filter((x) => x !== "");
        const id = parts[1] ?? "";
        const text = parts.slice(2).join(" ").trim();
        if (!id || !text) {
          ui.warn("用法：/tasks chat <id> <消息>（先 /tasks 看 id）");
          return true;
        }
        if (!tasks.chat) {
          ui.warn("当前会话不支持续聊（未接线）。");
          return true;
        }
        ui.info(`继续子代理 ${id}…`);
        const r = await tasks.chat(id, text);
        if (!r.ok) {
          ui.warn(r.error);
          return true;
        }
        if (r.notice) ui.warn(r.notice);
        ui.blank();
        ui.line(r.reply);
        ui.blank();
        return true;
      }
      const list = tasks.list();
      if (list.length === 0) {
        ui.info("没有后台任务。模型可用 task（background: true）发起，命令跑完会自动把结果注入会话。");
        return true;
      }
      ui.blank();
      for (const t of list) {
        const status =
          t.status === "running"
            ? c.warn("运行中")
            : t.status === "done"
              ? c.ok("已完成")
              : t.status === "error"
                ? c.err("失败")
                : t.status === "interrupted"
                  ? c.warn("中断")
                  : c.dim("已取消");
        const secs = Math.max(0, Math.round(t.elapsedMs / 1000));
        // issue #53：后台 wiki 维护在任务表里可见，但用 [wiki] 标出它不是用户发起的子代理。
        // #36：命名子代理要带上 agent 名。
        const tags = [
          ...(t.kind === "wiki" ? [`${c.dim("[wiki]")}`] : []),
          ...(t.agent ? [`${c.dim("[agent:" + t.agent + "]")}`] : []),
        ].join(" ");
        const tag = tags ? `  ${tags}` : "";
        const prefix = `  ${c.text(t.id)}${tag}  ${status}  ${c.dim(`${secs}s`)}  `;
        const cols = ui.width > 20 ? ui.width : 80;
        const prompt = fitPrompt(t.prompt, Math.max(4, cols - displayWidth(prefix)));
        ui.line(`${prefix}${c.dim(prompt)}`);
        if (t.error) ui.line(`      ${c.warn(t.error)}`);
      }
      ui.line(c.dim("  /tasks cancel 取消全部 · /tasks cancel <id> 取消单个 · /tasks chat <id> <消息> 继续该子代理"));
      ui.blank();
      return true;
    }

    // 结构化待办（issue #10）：只读查看。写入只走 todo_write 工具（模型侧整表替换）。
    case "todos": {
      const items = ctx.todos?.() ?? meta.todos ?? [];
      const body = formatTodos(items);
      if (body === "") {
        ui.info("暂无待办。长任务里模型会用 todo_write 建清单。");
        return true;
      }
      for (const l of body.split("\n")) ui.line(l);
      ui.blank();
      return true;
    }

    case "rename": {
      if (!mailbox) {
        ui.warn("跨会话信箱未启用（-p / 非交互模式不参与协作）");
        return true;
      }
      const name = arg.trim();
      if (!name) {
        ui.warn("用法：/rename <name>");
        return true;
      }
      try {
        const p = renameSession(mailbox.root, mailbox.sessionId, name, {
          deadAfterMs: cfg.mailbox.deadAfterMs,
        });
        onNameChange?.(p.name ?? "");
        ui.success(`本会话名字 → ${p.name}`);
      } catch (e) {
        ui.warn(`改名字失败：${(e as Error).message}`);
      }
      return true;
    }

    default:
      return false;
  }
}
