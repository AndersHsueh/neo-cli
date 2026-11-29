/**
 * team/tools.ts — Agent Teams 的模型工具（issue #92）。
 *
 * team_spawn 拉起独立 neo 队友进程；team_status / team_task 看队伍与共享任务板。
 * 队友之间的对话仍走 send_message / list_peers —— 这里不复制消息协议。
 */
import { mkdirSync, openSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Config } from "../config/types.ts";
import { ToolError, type ToolImpl, type ToolCtx } from "../tools/types.ts";
import {
  addMember,
  addTask,
  claimTask,
  completeTask,
  createTeam,
  findTeamBySession,
  loadTeam,
  setMemberStatus,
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
  const logDir = process.env["NEO_TEAMS_DIR"] ? `${process.env["NEO_TEAMS_DIR"]}/logs` : `${process.env["HOME"] ?? ""}/.neo/teams/logs`;
  mkdirSync(logDir, { recursive: true });
  const log = openSync(`${logDir}/${opts.teamId}-${opts.name}.log`, "a");
  const proc = Bun.spawn(
    [process.execPath, fileURLToPath(new URL("../index.ts", import.meta.url)), "--team-worker", opts.teamId, "--name", opts.name, "--team-role", opts.role, opts.assignment],
    { cwd: opts.cwd, stdout: log, stderr: log, env: { ...process.env } },
  );
  proc.unref?.();
  return proc.pid;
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
          "可用 send_message 与它直接对话。返回队友名字与 session id（拿到后先用 team_status 查 id）。" +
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
      // session id 由队友进程自己分配，注册时先用 pid 占位；队友启动后会用 team_join 更新。
      addMember(teamId, { session: `worker-${pid}`, name, role, assignment });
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
      return formatTeam(resolveTeam(deps, args["team_id"]));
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

  return [spawnTool, statusTool, taskTool];
}

export { setMemberStatus };
