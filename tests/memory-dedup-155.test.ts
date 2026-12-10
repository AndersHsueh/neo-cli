/**
 * issue #155：去重（deduped）不再被计为已写入。
 *
 * 覆盖 issue 列出的 4 个用例：
 *  1. 同一 op 连续两轮：第二轮审计 applied=0、deduped 单独计数、不发提示、额度不涨；
 *  2. max_pages_per_session：N 个不同的页被去重后，真正的新内容不被「已达上限」跳过；
 *  3. remember 同正文两次：第二次回执明确「重复，未写入」；
 *  4. 推断标记：inferred:false 的用户级 op 不标「含推断」，inferred:true 才标。
 * 全部用 fake streamFn，不触网。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadConfig, type Config } from "../src/config.ts";
import type { Message, StreamResult } from "../src/llm.ts";
import { CaptureEngine } from "../src/memory/capture.ts";
import { MemoryBridge } from "../src/memory/bridge.ts";
import { ensureScopeLayout } from "../src/memory/layout.ts";
import { readAudit } from "../src/memory/journal.ts";
import { todayStamp } from "../src/wiki/write.ts";

let SANDBOX = "";
let CWD = "";
let USER_ROOT = "";
let JOURNAL = "";

const USER_PAGE = "偏好-沟通.md";

function makeCfg(over: { quiet?: boolean; maxPages?: number } = {}): Config {
  const cfg = loadConfig();
  cfg.cwd = CWD;
  cfg.memory = {
    ...cfg.memory,
    enabled: true,
    quiet: over.quiet ?? true,
    userWikiDir: USER_ROOT,
    journalDir: JOURNAL,
    userLevelDir: join(SANDBOX, "legacy-memorys"),
    autoCapture: {
      ...cfg.memory.autoCapture,
      enabled: true,
      mode: "boundary",
      maxOpsPerTurn: 2,
      maxPagesPerSession: over.maxPages ?? 8,
      minConfidence: 0.65,
      minInferredConfidence: 0.75,
      journalRetentionDays: 7,
      flushTimeoutMs: 3000,
    },
  };
  return cfg;
}

function jsonOps(ops: unknown[]): StreamResult {
  return { content: JSON.stringify({ ops }), reasoning: "", toolCalls: [], finishReason: "stop", usage: null, raw: {} };
}

const turnMessages = (): Message[] => [
  { role: "user", content: "我们决定采用方案 B 并修改了实现" },
  { role: "assistant", content: "已按方案 B 修改 src/agent.ts。" },
];

function projectOp(page: string, body: string, action: "create" | "append" = "create") {
  return {
    scope: "project",
    action,
    page,
    summary: "去重测试摘要",
    body,
    confidence: 0.9,
    inferred: false,
    evidence: "我们决定采用方案 B",
  };
}

function engineWith(
  streamFn: () => StreamResult,
  over: { quiet?: boolean; maxPages?: number } = {},
): { engine: CaptureEngine; notices: string[]; appliedCalls: string[][] } {
  const notices: string[] = [];
  const appliedCalls: string[][] = [];
  const engine = new CaptureEngine({
    cfg: makeCfg(over),
    cwd: CWD,
    sessionId: "sess-155",
    scopeMode: "both",
    streamFn: async () => streamFn(),
    onNotice: (msg) => notices.push(msg),
    onApplied: (_rec, applied) => appliedCalls.push(applied.map((a) => `${a.scope}/${a.page}:${a.status}`)),
    now: () => new Date("2026-10-20T10:00:00.000Z"),
  });
  return { engine, notices, appliedCalls };
}

function pagesTouched(engine: CaptureEngine): number {
  return (engine as unknown as { pagesTouched: Set<string> }).pagesTouched.size;
}

beforeAll(() => {
  SANDBOX = mkdtempSync(join(tmpdir(), "neo-dedup155-"));
  JOURNAL = join(SANDBOX, "memory", "journal");
  USER_ROOT = join(SANDBOX, "user-wiki");
  mkdirSync(join(SANDBOX, "memory"), { recursive: true });
});

afterAll(() => {
  rmSync(SANDBOX, { recursive: true, force: true });
});

beforeEach(() => {
  const dir = mkdtempSync(join(SANDBOX, "case-"));
  CWD = join(dir, "proj");
  rmSync(JOURNAL, { recursive: true, force: true });
  mkdirSync(JOURNAL, { recursive: true });
  ensureScopeLayout("project", CWD);
  const user = ensureScopeLayout("user", CWD, USER_ROOT);
  writeFileSync(
    join(user.pagesDir, USER_PAGE),
    `# 偏好-沟通\n\n## 摘要\n\n沟通偏好\n\n> 最后更新:${todayStamp()}\n\n## 事实（用户明确表达）\n\n- 中文回答\n\n## 推断（待确认）\n\n`,
    "utf8",
  );
});

describe("#155 去重不计为已写入", () => {
  test("#155 T1 同一 op 连续两轮：第二轮 applied=0、deduped=1、不提示、不回调、额度不涨", async () => {
    const body = "同一段需要去重的内容，长度足够通过校验并且稳定。";
    let n = 0;
    const { engine, notices, appliedCalls } = engineWith(
      () => jsonOps([projectOp("决策-去重155.md", body, n++ === 0 ? "create" : "append")]),
      { quiet: false },
    );
    engine.capture({ kind: "turn", messages: turnMessages(), turn: 1 });
    await engine.flush(3000);
    expect(notices.length).toBe(1);
    expect(appliedCalls.length).toBe(1);
    const touchedAfterFirst = pagesTouched(engine);
    expect(touchedAfterFirst).toBe(1);

    engine.capture({ kind: "turn", messages: turnMessages(), turn: 2 });
    await engine.flush(3000);
    const second = readAudit(JOURNAL, 10).at(-1);
    expect(second?.turn).toBe(2);
    expect(second?.applied).toBe(0);
    expect(second?.deduped).toBe(1);
    expect(second?.status).not.toBe("applied");
    expect(second?.status).not.toBe("partial");
    expect(notices.length).toBe(1);
    expect(appliedCalls.length).toBe(1);
    expect(pagesTouched(engine)).toBe(touchedAfterFirst);
    const text = readFileSync(join(ensureScopeLayout("project", CWD).pagesDir, "决策-去重155.md"), "utf8");
    expect(text.split("同一段需要去重的内容").length - 1).toBe(1);
  });

  test("#155 T2 max_pages_per_session：N 个不同的页被去重后，新内容不被「已达上限」跳过", async () => {
    const N = 3;
    const project = ensureScopeLayout("project", CWD);
    const bodies: string[] = [];
    for (let k = 0; k < N; k++) {
      const body = `第${k}页已有的结论正文，内容足够长，用于触发去重判定。`;
      bodies.push(body);
      writeFileSync(
        join(project.pagesDir, `踩坑-已有${k}.md`),
        `# 踩坑-已有${k}\n\n## 摘要\n\n已有${k}\n\n> 最后更新:${todayStamp()}\n\n## 正文\n\n${body}\n`,
        "utf8",
      );
    }
    let turn = 0;
    const { engine } = engineWith(
      () =>
        turn < N
          ? jsonOps([projectOp(`踩坑-已有${turn}.md`, bodies[turn]!, "append")])
          : jsonOps([projectOp("决策-真正新内容.md", "这是一条真正的新记忆内容，之前从未写入过任何页面。")]),
      { maxPages: N },
    );
    for (turn = 0; turn < N; turn++) {
      engine.capture({ kind: "turn", messages: turnMessages(), turn: turn + 1 });
      await engine.flush(3000);
    }
    const dedupAudits = readAudit(JOURNAL, 20);
    expect(dedupAudits.length).toBe(N);
    expect(dedupAudits.every((a) => a.applied === 0 && a.deduped === 1)).toBe(true);
    expect(pagesTouched(engine)).toBe(0);

    engine.capture({ kind: "turn", messages: turnMessages(), turn: N + 1 });
    await engine.flush(3000);
    const last = readAudit(JOURNAL, 20).at(-1);
    expect(last?.status).toBe("applied");
    expect(last?.applied).toBe(1);
    expect(last?.reasons.join()).not.toContain("上限");
  });

  test("#155 T3 remember 同正文两次：第二次回执「重复，未写入」", async () => {
    const bridge = new MemoryBridge({
      cfg: makeCfg(),
      cwd: CWD,
      sessionId: "s155",
      mode: "interactive",
      captureEnabled: true,
      streamFn: async () => jsonOps([projectOp("决策-记住155.md", "以后发布前必须先跑 verify.sh 全量闸门，不能跳过。")]),
    });
    const first = await bridge.remember("以后发布前必须先跑 verify.sh 全量闸门，不能跳过", "project");
    expect(first).toContain("已写入");
    const second = await bridge.remember("以后发布前必须先跑 verify.sh 全量闸门，不能跳过", "project");
    expect(second).toContain("重复，未写入");
    expect(second).not.toContain("已写入");
    // 重复不算本阶段落页
    expect(bridge.takePhaseSignals().touchedPages).toEqual(["决策-记住155.md"]);
  });

  test("#155 T4 推断标记：inferred:false 不标「含推断」，inferred:true 才标", async () => {
    const userOp = (body: string, inferred: boolean) => ({
      scope: "user",
      action: "append",
      page: USER_PAGE,
      summary: "沟通偏好",
      body,
      confidence: 0.9,
      inferred,
      evidence: "我们决定采用方案 B",
    });
    let n = 0;
    const { engine, notices } = engineWith(
      () =>
        n++ === 0
          ? jsonOps([userOp("用户偏好先给结论再给依据，回答保持简洁直接。", false)])
          : jsonOps([userOp("用户可能更喜欢表格形式的对比，推断依据是多次要求对比。", true)]),
      { quiet: false },
    );
    engine.capture({ kind: "turn", messages: turnMessages(), turn: 1 });
    await engine.flush(3000);
    expect(notices.length).toBe(1);
    expect(notices[0]).toContain("用户 +1");
    expect(notices[0]).not.toContain("含推断");

    engine.capture({ kind: "turn", messages: turnMessages(), turn: 2 });
    await engine.flush(3000);
    expect(notices.length).toBe(2);
    expect(notices[1]).toContain("含推断");
  });
});
