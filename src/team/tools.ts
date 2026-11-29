/**
 * team/tools.ts — Agent Teams 的模型工具（issue #92）。
 *
 * team_spawn 拉起独立 neo 队友进程；team_status / team_task 看队伍与共享任务板。
 * 队友之间的对话仍走 send_message / list_peers —— 这里不复制消息协议。
 */
import { mkdirSync, openSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Config } from "../config/types.ts";
import { openTeammateTranscript } from "./transcript.ts";
import { ToolError, type ToolImpl, type ToolCtx } from "../tools/types.ts";
import {
  addMember,
  addTask,
  claimTask,
  completeTask,
  createTeam,
  findTeamBySession,
  loadTeam,
  reconcileLostMembers,
  setMemberStatus,
  teamLogPath,
  teamLogsDir,
  type TeamFile,
} from "./store.ts";

export interface TeamDeps {
  cfg: Config;
  /** 当前队长 session id（队友也用它定位自己所在队伍）。 */
  sessionId: string;
  cwd: string;
  /**
   * 拉起队友进程。单独注入便于测试；缺省用真实 Bun.spawn。
   * 返回 pid。
   */
  spawnWorker?: (opts: {
    teamId: string;
    name: string;
    role: string;
    assignment: string;
    cwd: string;
  }) => number;
  /** lost 检测的进程存活判定；缺省 process.kill(pid,0)，测试可注入。 */
  isAlive?: (pid: number) => boolean;
}

import { formatTeam } from "./store.ts";

function resolveTeam(deps: TeamDeps, idArg: unknown): TeamFile {
  const explicit = typeof idArg === "string" ? idArg.trim() : "";
  const team = explicit ? loadTeam(explicit) : findTeamBySession(deps.sessionId) ?? loadTeam("default");
  if (!team) throw new ToolError(explicit ? `队伍 ${explicit} 不存在` : "当前会话不属于任何队伍；先用 team_spawn 建队");
  return team;
}

/** 真实拉起：独立进程跑 `neo --team-worker`，日志落 ~/.neo/teams/logs/。 */
function realSpawnWorker(opts: {
  teamId: string;
  name: string;
  role: string;
  assignment: string;
  cwd: string;
}): number {
  const logPath = teamLogPath(opts.teamId, opts.name);
  mkdirSync(teamLogsDir(), { recursive: true });
  // name/role/assignment 走环境变量，不进 argv：否则以 "-" 或 "/" 开头的 assignment
  // 会被 --help / -p / --resume 当成启动旗标，名字里的特殊字符也会破坏参数解析。
  const proc = Bun.spawn(
    [process.execPath, fileURLToPath(new URL("../index.ts", import.meta.url)), "--team-worker", opts.teamId],
    {
      cwd: opts.cwd,
      stdout: openLog(logPath),
      stderr: openLog(logPath),
      // team id 已按 [A-Za-z0-9._-] 校验，绝不以 "-" 开头，作为唯一 flag 安全。
      env: {
        ...process.env,
        NEO_TEAM_NAME: opts.name,
        NEO_TEAM_ROLE: opts.role,
        NEO_TEAM_ASSIGNMENT: opts.assignment,
      },
    },
  );
  proc.unref?.();
  return proc.pid;
}

/** stdout/stderr 各开一个 fd 指向同一日志（追加），避免共享 fd 的写入交错。 */
function openLog(path: string): number {
  // eslint 不需要：openSync 来自 node:fs，这里局部引入避免顶层再列一个名字。
  return openSync(path, "a");
}


export function makeTeamTools(deps: TeamDeps): ToolImpl[] {
  const spawnWorker = deps.spawnWorker ?? realSpawnWorker;

  const spawnTool: ToolImpl = {
    sensitive: true,
    kind: "capability",
    spec: {
      type: "function",
      function: {
        name: "team_spawn",
        description:
          "拉起一名队友：独立 neo 会话/进程（不是 task 子代理），有自己的上下文与信箱身份，" +
          "可用 send_message 与它直接对话。返回队友名字与 pid；队友的真实 session id 在它启动后" +
          "用 team_status 查（初始为 worker-<pid> 占位，随后自动替换为真实 id）。" +
          "同一队伍反复调用会加入同一支队伍。默认队伍 id 为 default。",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string", description: "队友名字（跨会话寻址用；撞名自动加后缀）" },
            assignment: { type: "string", description: "给队友的初始任务（纯文本）" },
            role: { type: "string", description: "可选：角色说明，如 backend / researcher" },
            team_id: { type: "string", description: "可选：队伍 id，缺省 default" },
          },
          required: ["name", "assignment"],
        },
      },
    },
    execute(args, _ctx: ToolCtx) {
      const name = String(args["name"] ?? "").trim();
      const assignment = typeof args["assignment"] === "string" ? args["assignment"].trim() : "";
      if (!name) throw new ToolError("name 不能为空");
      if (!assignment) throw new ToolError("assignment 不能为空");
      const teamId = String(args["team_id"] ?? "default").trim() || "default";
      const role = String(args["role"] ?? "teammate").trim() || "teammate";
      createTeam(teamId, deps.sessionId);
      const pid = spawnWorker({ teamId, name, role, assignment, cwd: deps.cwd });
      // session id 由队友进程自己分配并写回；这里记 pid（供 lost 检测）和 worker-<pid> 占位 session。
      addMember(teamId, { session: `worker-${pid}`, name, role, assignment, pid });
      return (
        `已拉起队友 @${name}（pid ${pid}），加入队伍 ${teamId}。\n` +
        `队友跑完会用 send_message 把结果发回本会话；共享任务板用 team_task 管理。`
      );
    },
  };

  const statusTool: ToolImpl = {
    sensitive: false,
    kind: "neither",
    parallelizable: true,
    spec: {
      type: "function",
      function: {
        name: "team_status",
        description: "查看队伍成员（含状态）与共享任务列表。队友之间、用户直接对话用 send_message；这里只看队伍。",
        parameters: {
          type: "object",
          properties: { team_id: { type: "string", description: "可选：队伍 id，缺省当前会话所在队伍" } },
          required: [],
        },
      },
    },
    execute(args, _ctx: ToolCtx) {
      const team = resolveTeam(deps, args["team_id"]);
      // 复审项 2：显示前 reconcile —— 进程已死但状态未更新的成员标 lost。
      try {
        reconcileLostMembers(team.id, deps.isAlive ?? processAlive);
      } catch {
        // 状态刷新失败不影响查询
      }
      return formatTeam(loadTeam(team.id) ?? team);
    },
  };

  const transcriptTool: ToolImpl = {
    sensitive: false,
    kind: "neither",
    parallelizable: true,
    spec: {
      type: "function",
      function: {
        name: "team_transcript",
        description:
          "查看某队友的 transcript（优先会话对话记录，读不到则回退进程日志）。" +
          "target 用队友名字或 session id；不传 target 时列出成员名。用于队长/用户点开某个队友看过程。",
        parameters: {
          type: "object",
          properties: {
            target: { type: "string", description: "队友名字或 session id" },
            team_id: { type: "string", description: "可选：队伍 id，缺省当前会话所在队伍" },
          },
          required: [],
        },
      },
    },
    execute(args, _ctx: ToolCtx) {
      const team = resolveTeam(deps, args["team_id"]);
      const target = String(args["target"] ?? "").trim();
      if (!target) {
        return `可查看的队友：${team.members.map((m) => `@${m.name}`).join(", ") || "（无）"}\n用 team_transcript(target="<队友名>") 查看。`;
      }
      const r = openTeammateTranscript(team, target);
      return `${r.header}\n${r.body}`.trim();
    },
  };

  const taskTool: ToolImpl = {
    sensitive: true,
    kind: "capability",
    spec: {
      type: "function",
      function: {
        name: "team_task",
        description:
          "共享任务板：add <标题> 新增；claim <任务id> [队友名] 认领；done <任务id> 完成；list 查看。" +
          "认领/完成对所有成员可见。",
        parameters: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["list", "add", "claim", "done"], description: "操作" },
            title: { type: "string", description: "add 时的任务标题" },
            task_id: { type: "string", description: "claim/done 时的任务 id" },
            owner: { type: "string", description: "claim 时的认领者，缺省当前会话" },
            team_id: { type: "string", description: "可选：队伍 id" },
          },
          required: ["action"],
        },
      },
    },
    execute(args, _ctx: ToolCtx) {
      const team = resolveTeam(deps, args["team_id"]);
      const action = String(args["action"] ?? "list").trim();
      if (action === "list") return formatTeam(team);
      if (action === "add") {
        const title = String(args["title"] ?? "").trim();
        if (!title) throw new ToolError("title 不能为空");
        const t = addTask(team.id, title);
        return `已新增任务 ${t.id}：${t.title}`;
      }
      const tid = String(args["task_id"] ?? "").trim();
      if (!tid) throw new ToolError(`${action} 需要 task_id`);
      if (action === "claim") {
        const t = claimTask(team.id, tid, String(args["owner"] ?? deps.sessionId));
        if (!t) throw new ToolError(`任务 ${tid} 不存在或已被认领`);
        return `已认领 ${t.id}：${t.title}`;
      }
      if (action === "done") {
        const t = completeTask(team.id, tid);
        if (!t) throw new ToolError(`任务 ${tid} 不存在或已完成`);
        return `已完成 ${t.id}：${t.title}`;
      }
      throw new ToolError(`未知 action：${action}`);
    },
  };

  return [spawnTool, statusTool, taskTool, transcriptTool];
}

/** 生产环境的 pid 存活判定（ESRCH=不存在；EPERM=存在但无权限，视为活）。 */
function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export { setMemberStatus };
