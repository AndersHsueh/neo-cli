/**
 * issue #182 复核：关键词检索必须覆盖会话目录里的全部历史会话，而不是最近 N 个。
 *
 * 改前：filterSessionsByQuery 先 listSessions(max(limit*4, 50))，按更新时间截断。
 *  - /resume 选择器 limit 50 → 只看最近 200 个
 *  - /sessions <关键词> limit 15 → 只看最近 60 个
 * 选择器里键入搜索只过滤打开时放进 allOptions 的最近一批。
 */
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { mkdirSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { filterSessionsByQuery } from "../src/cli/sessionSearch.ts";
import {
  buildResumeSelectOptions,
  filterOptionsByQueryIds,
  resolveResumeSearchOptions,
} from "../src/cli/resumePicker.ts";
import { printSessions } from "../src/cli/sessions.ts";
import { saveSession, createSession, listSessions } from "../src/session.ts";
import { captureConsole } from "./helpers.ts";
import type { Message } from "../src/llm.ts";

const SANDBOX = join(tmpdir(), `neo-session-search-182-all-${Date.now()}`);
const TOKEN = "zephyr-old-needle-182";
let oldId = "";

function msg(role: Message["role"], content: string): Message {
  return { role, content };
}

beforeAll(() => {
  process.env["NEO_SESSIONS_DIR"] = SANDBOX;
  mkdirSync(SANDBOX, { recursive: true });
  const old = createSession("m", "/proj/a");
  saveSession([msg("user", `很久以前讨论过 ${TOKEN} 的方案`), msg("assistant", "好的")], old.meta);
  const past = new Date(Date.now() - 90 * 24 * 3600 * 1000);
  utimesSync(old.meta.path, past, past);
  oldId = old.meta.id;
  // 之后再造 230 个更新的会话，把旧会话挤出最近 200 / 60 的窗口
  for (let i = 0; i < 230; i++) {
    const s = createSession("m", "/proj/a");
    saveSession([msg("user", `近期会话 ${i}`), msg("assistant", "ok")], s.meta);
  }
});

afterAll(() => {
  delete process.env["NEO_SESSIONS_DIR"];
  rmSync(SANDBOX, { recursive: true, force: true });
});

describe("#182 关键词检索覆盖全部历史会话", () => {
  test("前置：旧会话确实不在最近 200 个里", () => {
    const recent = listSessions(200).map((s) => s.id);
    expect(recent).not.toContain(oldId);
    expect(listSessions(1000).length).toBe(231);
  });

  test("/resume 选择器口径（limit 50）：关键词只在更早会话里也能找回", () => {
    const hit = filterSessionsByQuery({
      query: TOKEN,
      currentCwd: "/proj/a",
      scope: "project",
      excludeIds: new Set(),
      runningIds: new Set(),
      limit: 50,
    });
    expect(hit.map((s) => s.id)).toEqual([oldId]);
  });

  test("/sessions <关键词> 口径（limit 15）：关键词只在更早会话里也能找回", () => {
    const hit = filterSessionsByQuery({
      query: TOKEN,
      currentCwd: "/proj/a",
      scope: "project",
      excludeIds: new Set(),
      runningIds: new Set(),
      limit: 15,
    });
    expect(hit.map((s) => s.id)).toEqual([oldId]);
  });

  test("/sessions <关键词> 输出列出更早的匹配会话", () => {
    const cap = captureConsole();
    printSessions(cap.ui, { query: TOKEN, cwd: "/proj/a", root: join(SANDBOX, "mailbox") });
    expect(cap.out()).toContain(oldId);
  });

  test("选择器无搜索词时仍只列最近一批；键入搜索词后在全部会话里找", () => {
    const base = {
      cwd: "/proj/a",
      currentId: "none",
      runningIds: new Set<string>(),
      scope: "project" as const,
    };
    const opened = buildResumeSelectOptions(base);
    expect(opened.map((o) => o.value)).not.toContain(oldId);
    expect(opened.length).toBeLessThanOrEqual(50);
    // 键入筛选：applySelectFilter 经 onSearch 调 resolveResumeSearchOptions
    const typed = resolveResumeSearchOptions(opened, TOKEN, base);
    // 清空搜索词回到最近一批
    expect(resolveResumeSearchOptions(opened, "", base).map((o) => o.value)).toEqual(opened.map((o) => o.value));
    // /resume <关键词> 入口
    const argHit = filterOptionsByQueryIds(opened, TOKEN, base.cwd, base.currentId, base.runningIds);
    expect({ typed: typed.map((o) => o.value), argHit: argHit.map((o) => o.value) }).toEqual({ typed: [oldId], argHit: [oldId] });
  });

  test("更早的运行中会话：检索也不列出", () => {
    const hit = filterSessionsByQuery({
      query: TOKEN,
      currentCwd: "/proj/a",
      scope: "all",
      excludeIds: new Set(),
      runningIds: new Set([oldId]),
      limit: 50,
    });
    expect(hit.map((s) => s.id)).not.toContain(oldId);
  });
});
