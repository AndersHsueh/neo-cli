/**
 * team/store.ts — Agent Teams（issue #92）的团队注册表 + 共享任务列表。
 *
 * 队友本身是普通 neo 会话：独立进程、独立 session id、走 mailbox 身份与 inbox。
 * 这里只存「哪几个会话属于哪支队伍」和「共享任务板」，不重复发明消息协议 ——
 * 队友之间、队长与队友之间的对话一律走现有 send_message / list_peers。
 *
 * 落盘在 ~/.neo/teams/<team-id>.json；NEO_TEAMS_DIR 是测试注入点
 * （与 NEO_SESSIONS_DIR / NEO_MAILBOX_DIR 同一惯例）。写入走原子替换，
 * 避免多进程同时改任务板时读到半截 JSON。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { writeJsonAtomic } from "../mailbox/state.ts";
import { fitAfterPrefix } from "../ui/theme.ts";

export type MemberStatus = "starting" | "working" | "idle" | "done" | "lost";

export interface TeamMember {
  /** mailbox / session id，send_message 用它寻址。 */
  session: string;
  name: string;
  role: string;
  /** 拉起时给的初始任务（纯文本）。 */
  assignment: string;
  status: MemberStatus;
  spawnedAt: string;
  /** 队友进程 pid；队长用它判 lost（进程没了但状态没更新）。 */
  pid?: number;
}

export type SharedTaskStatus = "open" | "claimed" | "done";

export interface SharedTask {
  id: string;
  title: string;
  status: SharedTaskStatus;
  /** 认领者的 session id（或显示名）。 */
  owner?: string;
  createdAt: string;
  finishedAt?: string;
}

export interface TeamFile {
  version: 1;
  id: string;
  leadSession: string;
  createdAt: string;
  updatedAt: string;
  members: TeamMember[];
  tasks: SharedTask[];
}

export function teamsDir(): string {
  const env = process.env["NEO_TEAMS_DIR"];
  if (env) return env;
  return join(homedir(), ".neo", "teams");
}

/** 队友运行日志目录（/team log 从这里读）。 */
export function teamLogsDir(): string {
  return join(teamsDir(), "logs");
}

/** 队友日志文件路径；name 清洗后才进路径，避免目录穿越/特殊字符。 */
export function teamLogPath(teamId: string, name: string): string {
  const safe = name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64) || "teammate";
  return join(teamLogsDir(), `${teamId}-${safe}.log`);
}

function teamPath(id: string): string {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) {
    throw new Error(`非法 team id：${id}（只允许字母数字、点、下划线、连字符，1~64 字符）`);
  }
  return join(teamsDir(), `${id}.json`);
}

function stamp(): string {
  return new Date().toISOString();
}

function taskId(): string {
  return `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

/** 新建队伍；已存在时直接返回现有文件（幂等，不覆盖既有成员/任务）。 */
export function createTeam(id: string, leadSession: string, nowMs: number = Date.now()): TeamFile {
  const path = teamPath(id);
  const existing = loadTeam(id);
  if (existing) return existing;
  const now = new Date(nowMs).toISOString();
  const data: TeamFile = {
    version: 1,
    id,
    leadSession,
    createdAt: now,
    updatedAt: now,
    members: [],
    tasks: [],
  };
  mkdirSync(teamsDir(), { recursive: true });
  writeJsonAtomic(path, data);
  return data;
}

/** 读取队伍；不存在或损坏返回 null（查询路径不因单个坏文件崩溃）。 */
export function loadTeam(id: string): TeamFile | null {
  const path = teamPath(id);
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<TeamFile>;
    if (raw.version !== 1 || raw.id !== id || !Array.isArray(raw.members) || !Array.isArray(raw.tasks)) return null;
    return {
      version: 1,
      id,
      leadSession: typeof raw.leadSession === "string" ? raw.leadSession : "",
      createdAt: raw.createdAt ?? "",
      updatedAt: raw.updatedAt ?? "",
      members: raw.members as TeamMember[],
      tasks: raw.tasks as SharedTask[],
    };
  } catch {
    return null;
  }
}

/** 列出所有队伍（按 updatedAt 倒序）。 */
export function listTeams(): TeamFile[] {
  const dir = teamsDir();
  if (!existsSync(dir)) return [];
  const out: TeamFile[] = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    const t = loadTeam(f.slice(0, -".json".length));
    if (t) out.push(t);
  }
  out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return out;
}

/** 原子改队；mutate 直接改传入对象，函数负责打时间戳并落盘。 */
export function updateTeam(id: string, mutate: (team: TeamFile) => void): TeamFile {
  const team = loadTeam(id);
  if (!team) throw new Error(`队伍 ${id} 不存在`);
  mutate(team);
  team.updatedAt = stamp();
  writeJsonAtomic(teamPath(id), team);
  return team;
}

export interface AddMemberInput {
  session: string;
  name: string;
  role?: string;
  assignment?: string;
  pid?: number;
}

export function addMember(id: string, input: AddMemberInput): TeamFile {
  return updateTeam(id, (t) => {
    // 按名字或 session 去重：队友自注册时用真实 session 替换队长拉起时的占位项。
    const existing = t.members.find((m) => m.session === input.session || m.name === input.name);
    if (existing) {
      existing.session = input.session;
      existing.name = input.name;
      existing.role = input.role ?? existing.role;
      existing.assignment = input.assignment ?? existing.assignment;
      existing.pid = input.pid ?? existing.pid;
      existing.status = "starting";
      return;
    }
    t.members.push({
      session: input.session,
      name: input.name,
      role: input.role ?? "teammate",
      assignment: input.assignment ?? "",
      status: "starting",
      spawnedAt: stamp(),
      pid: input.pid,
    });
  });
}

export function setMemberStatus(id: string, session: string, status: MemberStatus): TeamFile {
  return updateTeam(id, (t) => {
    const m = t.members.find((x) => x.session === session);
    if (m) m.status = status;
  });
}

/**
 * 把「进程已死但状态没更新」的成员标为 lost（复审项 2）。
 * isAlive(pid) 由调用方注入（生产用 process.kill(pid,0)）；done 是终态不回滚；
 * starting/working/idle 且 pid 已知、进程已不存在 → lost。返回本次变 lost 的 session。
 */
export function reconcileLostMembers(
  id: string,
  isAlive: (pid: number) => boolean,
): string[] {
  if (!loadTeam(id)) return [];
  const lost: string[] = [];
  updateTeam(id, (t) => {
    for (const m of t.members) {
      if (m.status === "done" || m.status === "lost") continue;
      if (typeof m.pid !== "number" || m.pid <= 0) continue;
      if (!isAlive(m.pid)) {
        m.status = "lost";
        lost.push(m.session);
      }
    }
  });
  return lost;
}

export function addTask(id: string, title: string): SharedTask {
  const task: SharedTask = { id: taskId(), title, status: "open", createdAt: stamp() };
  updateTeam(id, (t) => {
    t.tasks.push(task);
  });
  return task;
}

export function claimTask(id: string, taskIdValue: string, owner: string): SharedTask | null {
  let found: SharedTask | null = null;
  updateTeam(id, (t) => {
    const task = t.tasks.find((x) => x.id === taskIdValue);
    if (!task || task.status !== "open") return;
    task.status = "claimed";
    task.owner = owner;
    found = task;
  });
  return found;
}

export function completeTask(id: string, taskIdValue: string): SharedTask | null {
  let found: SharedTask | null = null;
  updateTeam(id, (t) => {
    const task = t.tasks.find((x) => x.id === taskIdValue);
    if (!task || task.status === "done") return;
    task.status = "done";
    task.finishedAt = stamp();
    found = task;
  });
  return found;
}

const STATUS_LABEL: Record<MemberStatus, string> = {
  starting: "启动中",
  working: "工作中",
  idle: "空闲",
  done: "已完成",
  lost: "已失联",
};

/** 人类可读的队伍快照（/team 命令与 team_status 工具共用口径）。任务文案按显示列截断。 */
export function formatTeam(team: TeamFile, width?: number): string {
  const lines = [`队伍 ${team.id}（队长 ${team.leadSession}）`, "成员："];
  if (team.members.length === 0) lines.push("  （无）");
  for (const m of team.members) {
    lines.push(`  - @${m.name} [${STATUS_LABEL[m.status] ?? m.status}] ${m.role} · ${m.session}`);
    if (m.assignment) {
      const prefix = "    任务：";
      lines.push(`${prefix}${fitAfterPrefix(prefix, m.assignment, width)}`);
    }
  }
  lines.push("共享任务：");
  if (team.tasks.length === 0) lines.push("  （无）");
  for (const t of team.tasks) {
    lines.push(`  - ${t.id} [${t.status}] ${t.title}${t.owner ? ` · 认领：${t.owner}` : ""}`);
  }
  return lines.join("\n");
}

/** 找某个 session 所在的队伍（队友自己查状态用；找不到返回 null）。 */
export function findTeamBySession(session: string): TeamFile | null {
  const teams = listTeams();
  // 复审项 1：队长通常不是成员，必须也按 leadSession 匹配，否则 /team 永远落到 default。
  return (
    teams.find((t) => t.members.some((m) => m.session === session)) ??
    teams.find((t) => t.leadSession === session) ??
    null
  );
}

/** 按名字或 session id 解析队友成员（/team log 用）。 */
export function findMember(team: TeamFile, target: string): TeamMember | undefined {
  const t = target.trim().replace(/^@/, "");
  return (
    team.members.find((m) => m.session === t) ??
    team.members.find((m) => m.name === t) ??
    team.members.find((m) => m.session.includes(t))
  );
}
