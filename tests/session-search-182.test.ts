/**
 * issue #182：历史会话关键词检索。
 *
 * 口径：
 *  - 匹配字段：会话 id、cwd、用户/助手正文、首条用户消息；压缩摘要（<对话摘要>）若仍在会话文件里也纳入
 *  - 大小写不敏感子串；多词要求全部出现（实现选择，官方文档未写明）
 *  - 默认只看当前项目（cwd）；可扩到全部
 *  - 运行中的会话不列出（沿用既有裁决）
 *  - 不给模型加检索工具
 *
 * Claude Code 官方文档确认了选择器按键（/ 或可打印字符进入搜索、Space 预览、Ctrl+A 全部项目），
 * 但未写明搜索是否匹配消息正文 —— 正文匹配是本实现为补上 #182 缺口的选择，不是已确认的 CC 行为。
 */
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  buildSessionSearchText,
  matchSessionQuery,
  filterSessionsByQuery,
} from "../src/cli/sessionSearch.ts";
import { saveSession, createSession } from "../src/session.ts";
import type { Message } from "../src/llm.ts";

const SANDBOX = join(tmpdir(), `neo-session-search-182-${Date.now()}`);

beforeAll(() => {
  process.env["NEO_SESSIONS_DIR"] = SANDBOX;
  mkdirSync(SANDBOX, { recursive: true });
});

afterAll(() => {
  delete process.env["NEO_SESSIONS_DIR"];
  rmSync(SANDBOX, { recursive: true, force: true });
});

function msg(role: Message["role"], content: string): Message {
  return { role, content };
}

describe("#182 matchSessionQuery", () => {
  test("空查询恒真；大小写不敏感子串", () => {
    expect(matchSessionQuery("Hello World", "")).toBe(true);
    expect(matchSessionQuery("Hello World", "hello")).toBe(true);
    expect(matchSessionQuery("Hello World", "WORLD")).toBe(true);
    expect(matchSessionQuery("Hello World", "xyz")).toBe(false);
  });

  test("多词要求全部出现（AND）", () => {
    expect(matchSessionQuery("alpha beta gamma", "alpha gamma")).toBe(true);
    expect(matchSessionQuery("alpha beta gamma", "alpha delta")).toBe(false);
  });
});

describe("#182 buildSessionSearchText + filterSessionsByQuery", () => {
  test("按用户/助手正文与压缩摘要找回", () => {
    const a = createSession("m", "/proj/a");
    saveSession(
      [
        msg("system", "sys"),
        msg("user", "如何配置 postgres 连接池"),
        msg("assistant", "用 pgBouncer 或内置池"),
      ],
      a.meta,
    );
    const b = createSession("m", "/proj/b");
    saveSession(
      [
        msg("system", "sys"),
        msg("user", `<对话摘要>\n讨论过 redis 缓存失效\n</对话摘要>\n\n（较早的 4 条消息已压缩）`),
        msg("assistant", "继续"),
      ],
      b.meta,
    );
    const c = createSession("m", "/proj/a");
    saveSession([msg("system", "sys"), msg("user", "无关话题")], c.meta);

    const textA = buildSessionSearchText({
      meta: a.meta,
      messages: [
        msg("system", "sys"),
        msg("user", "如何配置 postgres 连接池"),
        msg("assistant", "用 pgBouncer 或内置池"),
      ],
    });
    expect(matchSessionQuery(textA, "postgres")).toBe(true);
    expect(matchSessionQuery(textA, "pgBouncer")).toBe(true);

    const hit = filterSessionsByQuery({
      query: "redis 缓存",
      currentCwd: "/proj/a",
      scope: "all",
      excludeIds: new Set(),
      runningIds: new Set(),
      limit: 50,
    });
    expect(hit.map((s) => s.id)).toContain(b.meta.id);
    expect(hit.map((s) => s.id)).not.toContain(a.meta.id);

    const projectOnly = filterSessionsByQuery({
      query: "postgres",
      currentCwd: "/proj/a",
      scope: "project",
      excludeIds: new Set(),
      runningIds: new Set(),
      limit: 50,
    });
    expect(projectOnly.map((s) => s.id)).toContain(a.meta.id);
    expect(projectOnly.map((s) => s.id)).not.toContain(b.meta.id);
  });

  test("运行中的会话不进入结果", () => {
    const s = createSession("m", "/proj/a");
    saveSession([msg("user", "unique-running-token-xyz")], s.meta);
    const hit = filterSessionsByQuery({
      query: "unique-running-token-xyz",
      currentCwd: "/proj/a",
      scope: "all",
      excludeIds: new Set(),
      runningIds: new Set([s.meta.id]),
      limit: 50,
    });
    expect(hit.map((x) => x.id)).not.toContain(s.meta.id);
  });
});
