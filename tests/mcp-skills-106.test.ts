/**
 * issue #106 —— MCP 技能（Skills over MCP，SEP-2640）。
 *
 * 全部用仓库内假 stdio server（tests/fixtures/mcp-skills-server.ts）或进程内桩：
 * 不连用户真实 MCP，不写 ~/.neo。
 *
 * 运行：bun test tests/mcp-skills-106.test.ts
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { dispatchCommand, wireCommands, type CommandContext } from "../src/cli/commands.ts";
import { mcpSkillShadowNotice, resolveMcpSkillLine } from "../src/cli/mcpSkillCommand.ts";
import type { Config, McpStdioServerConfig } from "../src/config.ts";
import type { CommandEntry } from "../src/input/completion.ts";
import { McpManager } from "../src/mcp/client.ts";
import {
  mcpSkillMenuEntries,
  normalizeSkillEntry,
  normalizeSkills,
  serverCapFlags,
  skillNameFromUri,
} from "../src/mcp/catalog.ts";
import { captureConsole } from "./helpers.ts";

const SANDBOX = mkdtempSync(join(tmpdir(), "neo-mcp-skills-106-"));
const FIXTURE = join(import.meta.dir, "fixtures", "mcp-skills-server.ts");
const TOOLS_FIXTURE = join(import.meta.dir, "fixtures", "mcp-server.ts");

afterAll(() => rmSync(SANDBOX, { recursive: true, force: true }));

function skillsServer(name: string, mode = "ok"): McpStdioServerConfig {
  return {
    name,
    transport: "stdio",
    command: process.execPath,
    args: [FIXTURE, `--name=${name}`, `--mode=${mode}`],
    env: {},
    enabled: true,
  };
}
function toolsOnlyServer(name: string): McpStdioServerConfig {
  return {
    name,
    transport: "stdio",
    command: process.execPath,
    args: [TOOLS_FIXTURE, "--mode=ok", `--name=${name}`],
    env: {},
    enabled: true,
  };
}

let managers: McpManager[] = [];
function track(m: McpManager): McpManager {
  managers.push(m);
  return m;
}
afterEach(() => {
  for (const m of managers) {
    try {
      m.closeAll();
    } catch {
      /* 已关闭 */
    }
  }
  managers = [];
});

function makeCmdCtx(
  ui: ReturnType<typeof captureConsole>["ui"],
  over: Partial<CommandContext> = {},
): CommandContext {
  return {
    agent: {} as CommandContext["agent"],
    ui,
    cfg: { cwd: SANDBOX, safeMode: false } as Config,
    memory: {} as CommandContext["memory"],
    classifier: {} as CommandContext["classifier"],
    meta: { id: "s1", model: "m", cwd: SANDBOX } as CommandContext["meta"],
    shutdown: () => {},
    selectDeps: { router: { on: () => () => {} }, isTTY: false } as CommandContext["selectDeps"],
    mailbox: null,
    checkpoints: null,
    ...over,
  };
}

/* ---------------- C1 纯函数 ---------------- */

describe("C1 catalog 纯函数", () => {
  test("serverCapFlags 从 capabilities.extensions 识别 skills 扩展", () => {
    expect(serverCapFlags({ tools: {} })).toEqual({ tools: true, resources: false, prompts: false, skills: false });
    expect(serverCapFlags({ extensions: { "io.modelcontextprotocol/skills": {} } }).skills).toBe(true);
    expect(serverCapFlags(null).skills).toBe(false);
    // 未声明扩展的 server：其余能力不受影响
    expect(serverCapFlags({ tools: {}, extensions: { "other/ext": {} } }).skills).toBe(false);
  });

  test("skillNameFromUri 从 URI 末段取名字（含前缀与嵌套）", () => {
    expect(skillNameFromUri("skill://git-workflow/SKILL.md")).toBe("git-workflow");
    expect(skillNameFromUri("skill://acme/billing/refunds/SKILL.md")).toBe("refunds");
    expect(skillNameFromUri("skill://acme/billing/refunds")).toBe("refunds"); // 目录 URI
    // 附属文件 URI 无法推断嵌套层级，best-effort 返回末段；真实条目以 frontmatter.name 为准
    expect(skillNameFromUri("skill://pdf-processing/references/FORMS.md")).toBe("FORMS.md");
  });

  test("normalizeSkills 丢弃脏条目并以 uri 去重", () => {
    const raw = [
      { uri: "skill://a/x/SKILL.md", frontmatter: { name: "x", description: "描述X" }, resources: [] },
      { uri: "skill://a/x/SKILL.md", frontmatter: { name: "x" }, resources: [] },
      { uri: "", frontmatter: {} },
      { nope: true },
    ];
    const list = normalizeSkills(raw);
    expect(list.length).toBe(1);
    expect(list[0]!.name).toBe("x");
    expect(list[0]!.description).toBe("描述X");
  });

  test("normalizeSkillEntry 处理 resources=dynamic 与附属文件", () => {
    const e = normalizeSkillEntry({
      uri: "skill://s/a/SKILL.md",
      frontmatter: { name: "a", description: "d" },
      resources: "dynamic",
    });
    expect(e!.dynamic).toBe(true);
    expect(e!.files).toEqual([]);
    const e2 = normalizeSkillEntry({
      uri: "skill://s/b/SKILL.md",
      frontmatter: { name: "b" },
      resources: [{ uri: "skill://s/b/SKILL.md" }, { uri: "skill://s/b/ref.md" }],
    });
    expect(e2!.files).toEqual(["skill://s/b/ref.md"]); // 排除 SKILL.md 自身
  });

  test("mcpSkillMenuEntries 生成 server:skill 菜单名", () => {
    const entries: CommandEntry[] = mcpSkillMenuEntries([
      { server: "shop", name: "refunds", description: "退款流程", uri: "skill://shop/refunds/SKILL.md" },
    ]);
    expect(entries[0]!.name).toBe("shop:refunds");
    expect(entries[0]!.description).toContain("shop");
    expect(entries[0]!.description).toContain("退款流程");
  });
});

/* ---------------- C2 McpManager 协议层 ---------------- */

describe("C2 McpManager 发现技能", () => {
  test("声明扩展的 server：skills/list 被发现，工具仍可用", async () => {
    const m = track(new McpManager([skillsServer("shop")]));
    await m.connectAll();
    const skills = m.connectedSkills();
    expect(skills.some((s) => s.server === "shop" && s.name === "store-design")).toBe(true);
    expect(skills.some((s) => s.server === "shop" && s.name === "refunds")).toBe(true);
    expect(m.statuses()[0]!.status).toBe("connected");
  });

  test("未声明扩展的 server：不出现技能、不报错、行为与现在一致", async () => {
    const m = track(new McpManager([toolsOnlyServer("plain")]));
    await m.connectAll();
    expect(m.connectedSkills().length).toBe(0);
    expect(m.statuses()[0]!.status).toBe("connected");
    expect(m.statuses()[0]!.tools.length).toBeGreaterThan(0);
  });

  test("skills/list 失败是非致命的：工具与连接不受影响", async () => {
    const m = track(new McpManager([skillsServer("broken", "fail")]));
    await m.connectAll();
    expect(m.connectedSkills().length).toBe(0);
    expect(m.statuses()[0]!.status).toBe("connected");
  });

  test("skills/get 与 resources/read 能取到技能正文", async () => {
    const m = track(new McpManager([skillsServer("shop")]));
    await m.connectAll();
    const skill = m.connectedSkills().find((s) => s.name === "store-design")!;
    const fresh = await m.getSkill(skill.server, skill.uri);
    expect(fresh!.name).toBe("store-design");
    const read = await m.readResource(skill.server, skill.uri);
    expect(read.text).toContain("整店设计");
  });
});

/* ---------------- C3 斜杠分发与菜单 ---------------- */

describe("C3 斜杠分发", () => {
  wireCommands();

  function skillsCtx(
    ui: ReturnType<typeof captureConsole>["ui"],
    enqueued: string[],
    mgr: McpManager,
  ): CommandContext {
    return makeCmdCtx(ui, {
      enqueueUserTurn: (t) => enqueued.push(t),
      mcpSkills: () => mgr.connectedSkills(),
      mcpGetSkill: (server, uri) => mgr.getSkill(server, uri),
      mcpReadResource: (server, uri) => mgr.readResource(server, uri),
    });
  }

  test("/server:skill 加载 SKILL.md 正文并入队下一轮", async () => {
    const m = track(new McpManager([skillsServer("shop")]));
    await m.connectAll();
    const cap = captureConsole();
    const enqueued: string[] = [];
    await dispatchCommand("/shop:store-design 换季陈列", skillsCtx(cap.ui, enqueued, m));
    expect(enqueued.length).toBe(1);
    expect(enqueued[0]).toContain("整店设计");
    expect(enqueued[0]).toContain("换季陈列"); // $ARGUMENTS 被替换
    expect(enqueued[0]).toContain("references/layout.md"); // 附属文件清单
    expect(cap.out()).toContain("已调用 MCP 技能");
  });

  test("同名本地技能/builtin 抢 /name 时给出限定名提示", async () => {
    const m = track(new McpManager([skillsServer("shop")]));
    await m.connectAll();
    const notice = mcpSkillShadowNotice("store-design", m.connectedSkills());
    expect(notice).toContain("/shop:store-design");
    // 无同名时不打扰
    expect(mcpSkillShadowNotice("tools", m.connectedSkills())).toBeNull();
  });

  test("限定名的 server 存在但 skill 不存在时给明确警告", async () => {
    const m = track(new McpManager([skillsServer("shop")]));
    await m.connectAll();
    const cap = captureConsole();
    const enqueued: string[] = [];
    await dispatchCommand("/shop:no-such-skill", skillsCtx(cap.ui, enqueued, m));
    expect(enqueued.length).toBe(0);
    expect(cap.out()).toContain("没有技能 no-such-skill");
  });

  test("读取失败只警告，不影响其它 server 的工具", async () => {
    const m = track(new McpManager([skillsServer("shop")]));
    await m.connectAll();
    const cap = captureConsole();
    const enqueued: string[] = [];
    const ctx = skillsCtx(cap.ui, enqueued, m);
    ctx.mcpReadResource = async () => {
      throw new Error("boom");
    };
    await dispatchCommand("/shop:refunds", ctx);
    expect(enqueued.length).toBe(0);
    expect(cap.out()).toContain("读取失败");
    expect(m.statuses()[0]!.status).toBe("connected");
  });

  test("safeMode 下技能不出现、不分发", async () => {
    const m = track(new McpManager([skillsServer("shop")]));
    await m.connectAll();
    const cap = captureConsole();
    const enqueued: string[] = [];
    const ctx = skillsCtx(cap.ui, enqueued, m);
    ctx.cfg = { cwd: SANDBOX, safeMode: true } as Config;
    await dispatchCommand("/shop:store-design", ctx);
    expect(enqueued.length).toBe(0);
  });

  test("同一 server 同时发布 prompts 与 skills：/server:skill 不被提示词分发误吞", async () => {
    const m = track(new McpManager([skillsServer("shop", "both")]));
    await m.connectAll();
    expect(m.connectedPrompts().some((p) => p.name === "greet")).toBe(true);
    expect(m.connectedSkills().some((s) => s.name === "store-design")).toBe(true);
    const cap = captureConsole();
    const enqueued: string[] = [];
    await dispatchCommand("/shop:store-design", skillsCtx(cap.ui, enqueued, m));
    expect(enqueued.length).toBe(1);
    expect(enqueued[0]).toContain("整店设计");
    expect(cap.out()).not.toContain("没有提示词");
  });

  test("-p resolveMcpSkillLine 产出可直接发送的文本", async () => {
    const m = track(new McpManager([skillsServer("shop")]));
    await m.connectAll();
    const ctx = skillsCtx(captureConsole().ui, [], m);
    const r = await resolveMcpSkillLine("/shop:refunds", ctx);
    expect(r.handled).toBe(true);
    if (r.handled && r.ok) expect(r.text).toContain("退款流程");
  });
});
