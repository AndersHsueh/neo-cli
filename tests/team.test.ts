/**
 * team.test.ts — issue #92 Agent Teams：团队注册表 / 共享任务 / 工具 / 开关。
 * 队友对话本身复用 mailbox（见 mailbox.test.ts 系列），这里只测新增的 team 层。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  addMember, addTask, claimTask, completeTask, createTeam, findTeamBySession,
  loadTeam, setMemberStatus, reconcileLostMembers, teamLogPath,
} from "../src/team/store.ts";
import { makeTeamTools } from "../src/team/tools.ts";
import { agentTeamsEnabled } from "../src/team/flag.ts";
import { openTeammateTranscript, formatTeammateTranscript } from "../src/team/transcript.ts";
import type { Config } from "../src/config/types.ts";

let dir: string;
const saved = process.env["NEO_TEAMS_DIR"];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "neo-team-"));
  process.env["NEO_TEAMS_DIR"] = dir;
});
afterEach(() => {
  if (saved === undefined) delete process.env["NEO_TEAMS_DIR"];
  else process.env["NEO_TEAMS_DIR"] = saved;
  rmSync(dir, { recursive: true, force: true });
});

describe("T1 团队注册表", () => {
  test("createTeam 幂等，重复调用不覆盖成员", () => {
    const t = createTeam("alpha", "lead-1");
    expect(t.members).toEqual([]);
    addMember("alpha", { session: "s1", name: "Ada" });
    const again = createTeam("alpha", "lead-2");
    expect(again.leadSession).toBe("lead-1");
    expect(again.members).toHaveLength(1);
  });

  test("addMember 按 session 或 name 去重（队友自注册替换占位项）", () => {
    createTeam("t", "lead");
    addMember("t", { session: "worker-123", name: "Bob", role: "dev" });
    addMember("t", { session: "real-session", name: "Bob" });
    const t = loadTeam("t")!;
    expect(t.members).toHaveLength(1);
    expect(t.members[0]!.session).toBe("real-session");
    expect(t.members[0]!.role).toBe("dev");
  });

  test("状态变更与按 session 反查队伍", () => {
    createTeam("t", "lead");
    addMember("t", { session: "s1", name: "Ada" });
    setMemberStatus("t", "s1", "working");
    expect(loadTeam("t")!.members[0]!.status).toBe("working");
    expect(findTeamBySession("s1")!.id).toBe("t");
    expect(findTeamBySession("nope")).toBeNull();
  });

  test("非法 team id 被拒（防目录穿越）", () => {
    expect(() => createTeam("../evil", "lead")).toThrow();
  });
});

describe("T2 共享任务列表", () => {
  test("新增 / 认领 / 完成，状态对用户可见", () => {
    createTeam("t", "lead");
    const task = addTask("t", "并行调研 X");
    expect(task.status).toBe("open");
    expect(claimTask("t", task.id, "Ada")!.status).toBe("claimed");
    expect(claimTask("t", task.id, "Bob")).toBeNull(); // 已被认领
    expect(completeTask("t", task.id)!.status).toBe("done");
    expect(loadTeam("t")!.tasks[0]!.owner).toBe("Ada");
  });
});

describe("T3 模型工具", () => {
  test("team_spawn 用注入的 spawnWorker 拉起队友并登记成员", () => {
    const cfg = { experimental: { agentTeams: true } } as unknown as Config;
    const spawned: unknown[] = [];
    const tools = makeTeamTools({
      cfg, sessionId: "lead-1", cwd: "/tmp",
      spawnWorker: (o) => { spawned.push(o); return 4242; },
    });
    const spawn = tools.find((t) => t.spec.function.name === "team_spawn")!;
    const out = spawn.execute({ name: "Ada", assignment: "查 A", role: "researcher" }, {} as never) as string;
    expect(out).toContain("Ada");
    expect(spawned).toHaveLength(1);
    expect(loadTeam("default")!.members).toHaveLength(1);
    const taskTool = tools.find((t) => t.spec.function.name === "team_task")!;
    expect((taskTool.execute({ action: "add", title: "写报告" }, {} as never) as string)).toContain("写报告");
  });

  test("team_task claim/done 参数校验", () => {
    const cfg = {} as Config;
    const tools = makeTeamTools({ cfg, sessionId: "lead", cwd: "/tmp" });
    const taskTool = tools.find((t) => t.spec.function.name === "team_task")!;
    createTeam("default", "lead");
    expect(() => taskTool.execute({ action: "claim" }, {} as never)).toThrow();
    expect(() => taskTool.execute({ action: "bogus" }, {} as never)).toThrow();
  });
});

describe("T5 复审项 1：队长按 leadSession 找到非 default 队伍", () => {
  test("createTeam(alpha, lead)+addMember 后，按 lead 查是 alpha，不是 null/default", () => {
    createTeam("gamma", "some-other-lead");
    createTeam("alpha", "lead-xyz");
    addMember("alpha", { session: "worker-1", name: "Ada" });
    // 队长本人不是成员，必须靠 leadSession 命中
    expect(findTeamBySession("lead-xyz")?.id).toBe("alpha");
    // 成员照旧能查到
    expect(findTeamBySession("worker-1")?.id).toBe("alpha");
    expect(findTeamBySession("totally-unknown")).toBeNull();
    // resolveTeam 走同一个函数：team_status 的 sessionId=队长也能定位 alpha
    const tools = makeTeamTools({ cfg: {} as Config, sessionId: "lead-xyz", cwd: "/tmp" });
    const status = tools.find((t) => t.spec.function.name === "team_status")!;
    expect((status.execute({}, {} as never) as string)).toContain("队伍 alpha");
  });
});

describe("T6 复审项 2：成员状态 working/lost 真实反映", () => {
  test("setMemberStatus 写 working 后可见；进程已死的 starting/working/idle 标 lost，done 不回滚", () => {
    createTeam("t", "lead");
    addMember("t", { session: "s1", name: "Ada", pid: 111 });
    addMember("t", { session: "s2", name: "Bob", pid: 222 });
    addMember("t", { session: "s3", name: "Cid", pid: 333 });
    setMemberStatus("t", "s1", "working");
    setMemberStatus("t", "s3", "done");
    expect(loadTeam("t")!.members.find((m) => m.session === "s1")!.status).toBe("working");

    // 只有 pid 111、222 死；333 已 done 不该被翻成 lost
    const lost = reconcileLostMembers("t", (pid) => pid !== 111 && pid !== 222);
    expect(new Set(lost)).toEqual(new Set(["s1", "s2"]));
    const t = loadTeam("t")!;
    expect(t.members.find((m) => m.session === "s1")!.status).toBe("lost");
    expect(t.members.find((m) => m.session === "s3")!.status).toBe("done");
    // formatTeam 显示中文状态标签（用户可见）
    expect(formatTeamText(t)).toContain("已失联");
  });
});

// 局部引入 formatTeam，避免改动顶部 import 列表造成重复
import { formatTeam as formatTeamText } from "../src/team/store.ts";

describe("T7 复审项 3：打开队友 transcript / 日志", () => {
  test("有 session transcript 时读出对话内容；读不到回退日志；未知队友给可读提示", () => {
    createTeam("t", "lead");
    addMember("t", { session: "worker", name: "Ada" });
    mkdirSync(teamLogPath("t", "Ada").replace(/\/[^/]+$/, ""), { recursive: true });
    writeFileSync(teamLogPath("t", "Ada"), "line-from-log\n");

    // 无 transcript → 回退日志
    const fromLog = openTeammateTranscript(loadTeam("t")!, "Ada");
    expect(fromLog.ok).toBe(true);
    expect(fromLog.source).toBe("log");
    expect(fromLog.body).toContain("line-from-log");

    // 按名字解析（不是只认 session id）
    expect(openTeammateTranscript(loadTeam("t")!, "@Ada").ok).toBe(true);
    // 未知队友
    expect(openTeammateTranscript(loadTeam("t")!, "nobody").ok).toBe(false);

    // 纯函数：把消息渲染成可读 transcript（assistant 文本可见，工具折叠计数）
    const rendered = formatTeammateTranscript({
      version: 1,
      meta: {} as never,
      messages: [
        { role: "user", content: "做 X" },
        { role: "assistant", content: "好的，我在做" },
        { role: "tool", content: "res", tool_call_id: "1" },
      ] as never,
    });
    expect(rendered).toContain("做 X");
    expect(rendered).toContain("好的，我在做");
    expect(rendered).toContain("1 条工具消息");
  });

  test("team_transcript 工具列出队友并读取（target 必填时给名字清单）", () => {
    createTeam("t", "lead");
    addMember("t", { session: "worker", name: "Ada" });
    const tools = makeTeamTools({ cfg: {} as Config, sessionId: "lead", cwd: "/tmp" });
    const tt = tools.find((x) => x.spec.function.name === "team_transcript")!;
    expect((tt.execute({}, {} as never) as string)).toContain("@Ada");
  });
});

describe("T4 实验开关", () => {
  test("默认关闭；env=1 打开、env=0 强制关；仅用户级 settings 可开", () => {
    const base = { experimental: { agentTeams: true }, settingsPath: join(process.env["HOME"]!, ".neo", "settings.json") } as unknown as Config;
    const savedEnv = process.env["NEO_EXPERIMENTAL_AGENT_TEAMS"];
    try {
      delete process.env["NEO_EXPERIMENTAL_AGENT_TEAMS"];
      expect(agentTeamsEnabled(base)).toBe(true);
      process.env["NEO_EXPERIMENTAL_AGENT_TEAMS"] = "0";
      expect(agentTeamsEnabled(base)).toBe(false);
      process.env["NEO_EXPERIMENTAL_AGENT_TEAMS"] = "1";
      expect(agentTeamsEnabled({ experimental: {} } as Config)).toBe(true);
      delete process.env["NEO_EXPERIMENTAL_AGENT_TEAMS"];
      expect(agentTeamsEnabled({ experimental: { agentTeams: true }, settingsPath: join(dir, "settings.json") } as unknown as Config)).toBe(false);
      expect(agentTeamsEnabled({ experimental: {} } as Config)).toBe(false);
    } finally {
      if (savedEnv === undefined) delete process.env["NEO_EXPERIMENTAL_AGENT_TEAMS"];
      else process.env["NEO_EXPERIMENTAL_AGENT_TEAMS"] = savedEnv;
    }
  });
});
