/**
 * GitHub Actions 集成的纯函数测试（issue #72）。
 *
 * 只覆盖 src/github/*.ts 的确定性逻辑，不起 neo 进程、不发网络请求。
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseGithubEvent, resolveMode } from "../src/github/parseEvent.ts";
import { buildPrompt } from "../src/github/prompt.ts";
import { buildSettingsObject, writeSettings } from "../src/github/settings.ts";
import { parseStreamJson, exitCodeFor } from "../src/github/result.ts";
import type { NeoEventContext } from "../src/github/types.ts";

function baseRepo(): Record<string, unknown> {
  return {
    full_name: "AndersHsueh/neo-cli",
    default_branch: "main",
  };
}

function issueCommentPayload(body: string, opts: { isPR?: boolean; sender?: string } = {}): Record<string, unknown> {
  const issue: Record<string, unknown> = {
    number: 72,
    title: "测试 issue",
    body: "这是正文",
    user: { login: "alice" },
  };
  if (opts.isPR) issue["pull_request"] = { url: "https://api.github.com/repos/x/pulls/72" };
  return {
    action: "created",
    repository: baseRepo(),
    sender: { login: opts.sender ?? "alice" },
    issue,
    comment: {
      body,
      html_url: "https://github.com/AndersHsueh/neo-cli/issues/72#issuecomment-1",
      node_id: "IC_kwDO123",
    },
  };
}

function makeContext(partial: Partial<NeoEventContext> = {}): NeoEventContext {
  return {
    trigger: "comment",
    instruction: "修一下 bug",
    directiveMode: null,
    number: 72,
    isPullRequest: false,
    title: "测试 issue",
    body: "这是正文",
    author: "alice",
    repository: "AndersHsueh/neo-cli",
    defaultBranch: "main",
    commentUrl: null,
    commentId: null,
    review: null,
    dispatchIssueNumber: null,
    ...partial,
  };
}

describe("parseGithubEvent", () => {
  test("issue_comment：含 @neo 触发，抽取指令", () => {
    const r = parseGithubEvent("issue_comment", issueCommentPayload("@neo 修复登录问题"));
    expect(r.shouldRun).toBe(true);
    expect(r.skipReason).toBeNull();
    expect(r.context?.instruction).toBe("修复登录问题");
    expect(r.context?.directiveMode).toBeNull();
    expect(r.context?.number).toBe(72);
    expect(r.context?.commentId).toBe("IC_kwDO123");
    expect(r.context?.isPullRequest).toBe(false);
  });

  test("issue_comment：PR 上的评论标记 isPullRequest", () => {
    const r = parseGithubEvent("issue_comment", issueCommentPayload("@neo 看看", { isPR: true }));
    expect(r.context?.isPullRequest).toBe(true);
  });

  test("issue_comment：无触发词 → 跳过", () => {
    const r = parseGithubEvent("issue_comment", issueCommentPayload("普通评论"));
    expect(r.shouldRun).toBe(false);
    expect(r.skipReason).toContain("未包含触发词");
  });

  test("issue_comment：bot 不触发", () => {
    const r = parseGithubEvent("issue_comment", issueCommentPayload("@neo 做点事", { sender: "dependabot[bot]" }));
    expect(r.shouldRun).toBe(false);
    expect(r.skipReason).toContain("bot");
  });

  test("issue_comment：非 created 动作跳过", () => {
    const payload = issueCommentPayload("@neo 做点事");
    payload["action"] = "deleted";
    const r = parseGithubEvent("issue_comment", payload);
    expect(r.shouldRun).toBe(false);
  });

  test("评论内 /review 显式模式", () => {
    const r = parseGithubEvent("issue_comment", issueCommentPayload("@neo /review 重点看 auth"));
    expect(r.context?.directiveMode).toBe("review");
    expect(r.context?.instruction).toBe("重点看 auth");
  });

  test("评论内 /implement 显式模式", () => {
    const r = parseGithubEvent("issue_comment", issueCommentPayload("@neo /implement 修 bug"));
    expect(r.context?.directiveMode).toBe("implement");
    expect(r.context?.instruction).toBe("修 bug");
  });

  test("pull_request_review_comment：抽取定点信息", () => {
    const payload: Record<string, unknown> = {
      action: "created",
      repository: baseRepo(),
      sender: { login: "alice" },
      pull_request: { number: 12, title: "PR", body: "", user: { login: "bob" } },
      comment: {
        body: "@neo 这里会空指针",
        html_url: "https://github.com/x/pull/12#discussion_r1",
        node_id: "PRRC_1",
        path: "src/foo.ts",
        line: 42,
        diff_hunk: "@@ -40,3 +40,3 @@\n-old\n+new",
      },
    };
    const r = parseGithubEvent("pull_request_review_comment", payload);
    expect(r.shouldRun).toBe(true);
    expect(r.context?.isPullRequest).toBe(true);
    expect(r.context?.review?.path).toBe("src/foo.ts");
    expect(r.context?.review?.line).toBe(42);
    expect(r.context?.review?.diffHunk).toContain("-old");
  });

  test("issues opened：正文触发", () => {
    const payload: Record<string, unknown> = {
      action: "opened",
      repository: baseRepo(),
      sender: { login: "alice" },
      issue: { number: 5, title: "新 issue", body: "@neo 实现这个", user: { login: "alice" } },
    };
    const r = parseGithubEvent("issues", payload);
    expect(r.shouldRun).toBe(true);
    expect(r.context?.trigger).toBe("body");
    expect(r.context?.instruction).toBe("实现这个");
  });

  test("workflow_dispatch：无 prompt 跳过", () => {
    const r = parseGithubEvent("workflow_dispatch", {
      repository: baseRepo(),
      inputs: {},
    });
    expect(r.shouldRun).toBe(false);
    expect(r.skipReason).toContain("prompt");
  });

  test("workflow_dispatch：prompt + 编号", () => {
    const r = parseGithubEvent("workflow_dispatch", {
      repository: baseRepo(),
      inputs: { prompt: "跑测试", issue_number: "33", mode: "review", kind: "pull_request" },
    });
    expect(r.shouldRun).toBe(true);
    expect(r.context?.number).toBe(33);
    expect(r.context?.dispatchIssueNumber).toBe(33);
    expect(r.context?.directiveMode).toBe("review");
    expect(r.context?.isPullRequest).toBe(true);
  });

  test("不支持的事件类型跳过", () => {
    const r = parseGithubEvent("push", { repository: baseRepo() });
    expect(r.shouldRun).toBe(false);
    expect(r.skipReason).toContain("不支持");
  });
});

describe("resolveMode", () => {
  test("显式模式优先", () => {
    expect(resolveMode(makeContext({ directiveMode: "comment" }), "review")).toBe("comment");
  });
  test("fallback 模式次之", () => {
    expect(resolveMode(makeContext(), "review")).toBe("review");
  });
  test("PR 评论默认 review", () => {
    expect(resolveMode(makeContext({ isPullRequest: true }), null)).toBe("review");
  });
  test("issue 评论默认 implement", () => {
    expect(resolveMode(makeContext(), null)).toBe("implement");
  });
});

describe("buildPrompt", () => {
  test("包含上下文、任务、硬约束与 NEO_DONE", () => {
    const p = buildPrompt(makeContext({ instruction: "修登录" }), "implement");
    expect(p).toContain("AndersHsueh/neo-cli");
    expect(p).toContain("#72");
    expect(p).toContain("修登录");
    expect(p).toContain("gh pr create");
    expect(p).toContain("NEO_DONE:");
    expect(p).toContain("不得 force push");
  });
  test("review 模式不改码", () => {
    const p = buildPrompt(makeContext({ isPullRequest: true }), "review");
    expect(p).toContain("gh pr diff");
    expect(p).toContain("不要");
  });
  test("行级 diff 进入提示词", () => {
    const p = buildPrompt(
      makeContext({ review: { path: "src/a.ts", line: 7, diffHunk: "@@ -1 +1 @@\n+a" } }),
      "review",
    );
    expect(p).toContain("src/a.ts");
    expect(p).toContain("@@ -1 +1 @@");
  });
});

describe("settings", () => {
  test("buildSettingsObject 用 env 值", () => {
    const obj = buildSettingsObject({
      NEO_API_KEY: "sk-test",
      NEO_BASE_URL: "https://gw.example/v1",
      NEO_MODEL: "m1",
      NEO_PROVIDER: "p1",
      NEO_CLASSIFIER_MODEL: "fast1",
    }) as Record<string, unknown>;
    expect(obj["default_provider"]).toBe("p1");
    const providers = obj["providers"] as Record<string, unknown>[];
    expect(providers[0]?.["api_key"]).toBe("sk-test");
    expect(providers[0]?.["base_url"]).toBe("https://gw.example/v1");
    expect(providers[0]?.["default_model_name"]).toBe("m1");
    expect(providers[0]?.["fast_model_name"]).toBe("fast1");
  });
  test("缺省值安全", () => {
    const obj = buildSettingsObject({}) as Record<string, unknown>;
    expect(obj["default_provider"]).toBe("github");
    const providers = obj["providers"] as Record<string, unknown>[];
    expect(providers[0]?.["api_type"]).toEqual(["openai"]);
  });
  test("writeSettings 落盘 0600", () => {
    const dir = mkdtempSync(join(tmpdir(), "neo-action-settings-"));
    const r = writeSettings(dir, { NEO_API_KEY: "sk-secret" });
    const content = readFileSync(r.path, "utf8");
    expect(content).toContain("sk-secret");
    expect(JSON.parse(content)).toBeTruthy();
    // macOS / Linux 上 mode & 0o777 应为 0600。
    expect(statSync(r.path).mode & 0o777).toBe(0o600);
  });
});

describe("parseStreamJson", () => {
  const lines = [
    JSON.stringify({ schema_version: "1.0", type: "init", session_id: "s1", seq: 1, timestamp: "", data: { provider: "p", model: "m" } }),
    JSON.stringify({ schema_version: "1.0", type: "assistant_message", session_id: "s1", seq: 2, timestamp: "", data: { content: "NEO_DONE: 已修复 #72，PR #80" } }),
    JSON.stringify({ schema_version: "1.0", type: "result", session_id: "s1", seq: 3, timestamp: "", data: { status: "completed", exit_code: 0, provider: "p", model: "m", usage: {} } }),
  ];
  test("取 result 终态与摘要", () => {
    const r = parseStreamJson(lines);
    expect(r.status).toBe("completed");
    expect(r.exitCode).toBe(0);
    expect(r.summary).toBe("NEO_DONE: 已修复 #72，PR #80");
    expect(r.badLines).toBe(0);
  });
  test("坏行计数", () => {
    const r = parseStreamJson([...lines, "not json", "{}"]);
    expect(r.badLines).toBe(2);
  });
  test("error 事件记录消息", () => {
    const r = parseStreamJson([
      JSON.stringify({ type: "error", data: { code: "model_error", message: "boom" } }),
    ]);
    expect(r.error).toBe("boom");
  });
  test("exitCodeFor 用 result 的 exit_code", () => {
    expect(exitCodeFor(parseStreamJson(lines), 99)).toBe(0);
    expect(exitCodeFor(parseStreamJson(["not json"]), 99)).toBe(99);
  });
});
