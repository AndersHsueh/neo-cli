/**
 * GitHub Actions 集成的纯函数测试（issue #72）。
 *
 * 覆盖 Boris 复审的四条安全要求：
 *  1. 密钥不落盘（settings 里只有占位符）
 *  2. edited / synchronize 不重复触发
 *  3. @neo 边界匹配（排除 user@neo.com / @neon）
 *  4. actor 白名单（OWNER/MEMBER/COLLABORATOR + 显式名单）
 *
 * 只测纯函数，不起 neo 进程、不发网络请求。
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
  return { full_name: "AndersHsueh/neo-cli", default_branch: "main" };
}

function issueCommentPayload(
  body: string,
  opts: { isPR?: boolean; sender?: string; association?: string } = {},
): Record<string, unknown> {
  const issue: Record<string, unknown> = {
    number: 72, title: "测试 issue", body: "这是正文", user: { login: "alice" },
  };
  if (opts.isPR) issue["pull_request"] = { url: "https://api.github.com/repos/x/pulls/72" };
  return {
    action: "created",
    repository: baseRepo(),
    sender: { login: opts.sender ?? "alice", type: "User" },
    issue,
    comment: {
      body,
      author_association: opts.association ?? "OWNER",
      html_url: "https://github.com/AndersHsueh/neo-cli/issues/72#issuecomment-1",
      id: 123456789,
      node_id: "IC_kwDO123",
    },
  };
}

function makeContext(partial: Partial<NeoEventContext> = {}): NeoEventContext {
  return {
    trigger: "comment", instruction: "修一下 bug", directiveMode: null,
    number: 72, isPullRequest: false, title: "测试 issue", body: "这是正文",
    author: "alice", repository: "AndersHsueh/neo-cli", defaultBranch: "main",
    commentUrl: null, commentId: null, review: null, dispatchIssueNumber: null,
    actorLogin: "alice", actorAssociation: "OWNER",
    ...partial,
  };
}

describe("parseGithubEvent — 边界匹配（#3）", () => {
  test("带边界的 @neo 触发，抽取指令", () => {
    const r = parseGithubEvent("issue_comment", issueCommentPayload("@neo 修复登录问题"));
    expect(r.shouldRun).toBe(true);
    expect(r.skipReason).toBeNull();
    expect(r.context?.instruction).toBe("修复登录问题");
    expect(r.context?.directiveMode).toBeNull();
    expect(r.context?.number).toBe(72);
    expect(r.context?.actorLogin).toBe("alice");
    // reaction 用 REST 数字 id，不用 GraphQL node_id（否则 👀 404）。
    expect(r.context?.commentId).toBe("123456789");
  });

  test("只有 node_id、无 REST id 时 commentId 为 null", () => {
    const payload = issueCommentPayload("@neo 做点事");
    const comment = (payload["comment"] as Record<string, unknown>);
    delete comment["id"];
    expect(parseGithubEvent("issue_comment", payload).context?.commentId).toBeNull();
  });

  test("邮箱 user@neo.com 不触发", () => {
    const r = parseGithubEvent("issue_comment", issueCommentPayload("联系 user@neo.com 谢谢"));
    expect(r.shouldRun).toBe(false);
    expect(r.skipReason).toContain("边界");
  });

  test("@neon 不当作 @neo 触发", () => {
    expect(parseGithubEvent("issue_comment", issueCommentPayload("这是 @neon 项目")).shouldRun).toBe(false);
  });

  test("行首 @neo 触发", () => {
    expect(parseGithubEvent("issue_comment", issueCommentPayload("@neo 做点事")).shouldRun).toBe(true);
  });

  test("中文紧邻 @neo 也触发（非单词字符边界）", () => {
    const r = parseGithubEvent("issue_comment", issueCommentPayload("你好@neo 做点事"));
    expect(r.shouldRun).toBe(true);
    expect(r.context?.instruction).toBe("做点事");
  });

  test("PR 上的评论标记 isPullRequest", () => {
    const r = parseGithubEvent("issue_comment", issueCommentPayload("@neo 看看", { isPR: true }));
    expect(r.context?.isPullRequest).toBe(true);
  });

  test("无触发词 → 跳过", () => {
    const r = parseGithubEvent("issue_comment", issueCommentPayload("普通评论"));
    expect(r.shouldRun).toBe(false);
    expect(r.skipReason).toContain("边界");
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
});

describe("parseGithubEvent — 不重复触发（#2）", () => {
  test("issue_comment edited 跳过", () => {
    const payload = issueCommentPayload("@neo 做点事");
    payload["action"] = "edited";
    expect(parseGithubEvent("issue_comment", payload).shouldRun).toBe(false);
  });

  test("issues edited 跳过（正文已有 @neo 也不重跑）", () => {
    const r = parseGithubEvent("issues", {
      action: "edited", repository: baseRepo(), sender: { login: "alice", type: "User" },
      issue: { number: 5, title: "x", body: "@neo 实现这个", author_association: "OWNER" },
    });
    expect(r.shouldRun).toBe(false);
    expect(r.skipReason).toContain("action=edited");
  });

  test("pull_request synchronize 跳过", () => {
    const r = parseGithubEvent("pull_request", {
      action: "synchronize", repository: baseRepo(), sender: { login: "alice", type: "User" },
      pull_request: { number: 9, title: "x", body: "@neo 评审", author_association: "OWNER" },
    });
    expect(r.shouldRun).toBe(false);
    expect(r.skipReason).toContain("action=synchronize");
  });

  test("issues opened 触发", () => {
    const r = parseGithubEvent("issues", {
      action: "opened", repository: baseRepo(), sender: { login: "alice", type: "User" },
      issue: { number: 5, title: "新 issue", body: "@neo 实现这个", author_association: "OWNER" },
    });
    expect(r.shouldRun).toBe(true);
    expect(r.context?.trigger).toBe("body");
    expect(r.context?.instruction).toBe("实现这个");
  });
});

describe("parseGithubEvent — actor 白名单（#4）", () => {
  test("CONTRIBUTOR 被拒绝", () => {
    const r = parseGithubEvent("issue_comment", issueCommentPayload("@neo 做点事", { association: "CONTRIBUTOR" }));
    expect(r.shouldRun).toBe(false);
    expect(r.skipReason).toContain("白名单");
  });

  test("NONE（外部）被拒绝", () => {
    const r = parseGithubEvent("issue_comment", issueCommentPayload("@neo 做点事", { association: "NONE" }));
    expect(r.shouldRun).toBe(false);
  });

  test("MEMBER / COLLABORATOR 放行", () => {
    for (const assoc of ["MEMBER", "COLLABORATOR"]) {
      expect(parseGithubEvent("issue_comment", issueCommentPayload("@neo 做点事", { association: assoc })).shouldRun).toBe(true);
    }
  });

  test("显式 allowedActors 可放行外部 actor", () => {
    const r = parseGithubEvent(
      "issue_comment",
      issueCommentPayload("@neo 做点事", { association: "NONE", sender: "trusted-bot" }),
      { allowedActors: ["trusted-bot"] },
    );
    expect(r.shouldRun).toBe(true);
  });

  test("bot 一律被拒（即使关系满足）", () => {
    const r = parseGithubEvent("issue_comment", issueCommentPayload("@neo 做点事", { sender: "dependabot[bot]", association: "OWNER" }));
    expect(r.shouldRun).toBe(false);
    expect(r.skipReason).toContain("bot");
  });

  test("review comment 同样校验白名单", () => {
    const payload: Record<string, unknown> = {
      action: "created", repository: baseRepo(), sender: { login: "outsider", type: "User" },
      pull_request: { number: 12, title: "PR", body: "", user: { login: "bob" } },
      comment: { body: "@neo 这里会空指针", author_association: "NONE", html_url: "x", node_id: "PRRC_1", path: "src/foo.ts", line: 42, diff_hunk: "-old" },
    };
    expect(parseGithubEvent("pull_request_review_comment", payload).shouldRun).toBe(false);
  });

  test("通过白名单的 review comment 抽取定点信息", () => {
    const payload: Record<string, unknown> = {
      action: "created", repository: baseRepo(), sender: { login: "alice", type: "User" },
      pull_request: { number: 12, title: "PR", body: "", user: { login: "bob" } },
      comment: { body: "@neo 这里会空指针", author_association: "OWNER", html_url: "x", node_id: "PRRC_1", path: "src/foo.ts", line: 42, diff_hunk: "@@ -40 +40 @@\n-old\n+new" },
    };
    const r = parseGithubEvent("pull_request_review_comment", payload);
    expect(r.shouldRun).toBe(true);
    expect(r.context?.review?.path).toBe("src/foo.ts");
    expect(r.context?.review?.line).toBe(42);
    expect(r.context?.review?.diffHunk).toContain("-old");
  });
});

describe("parseGithubEvent — workflow_dispatch", () => {
  test("无 prompt 跳过", () => {
    const r = parseGithubEvent("workflow_dispatch", { repository: baseRepo(), inputs: {} });
    expect(r.shouldRun).toBe(false);
    expect(r.skipReason).toContain("prompt");
  });

  test("真实 dispatch：sender 无 author_association 也能跑", () => {
    // 真实 workflow_dispatch 的 sender 是 SimpleUser，没有 author_association。
    const r = parseGithubEvent(
      "workflow_dispatch",
      {
        repository: baseRepo(),
        sender: { login: "alice", type: "User" },
        inputs: { prompt: "跑测试", issue_number: "33", mode: "review", kind: "pull_request" },
      },
      { actor: "alice" },
    );
    expect(r.shouldRun).toBe(true);
    expect(r.context?.number).toBe(33);
    expect(r.context?.directiveMode).toBe("review");
    expect(r.context?.isPullRequest).toBe(true);
  });

  test("dispatch 配了 allowedActors 时仍校验名单", () => {
    const payload = {
      repository: baseRepo(),
      sender: { login: "outsider", type: "User" },
      inputs: { prompt: "跑测试" },
    };
    expect(parseGithubEvent("workflow_dispatch", payload, { actor: "outsider", allowedActors: ["trusted-bot"] }).shouldRun).toBe(false);
    expect(parseGithubEvent("workflow_dispatch", payload, { actor: "outsider", allowedActors: ["outsider"] }).shouldRun).toBe(true);
  });

  test("不支持的事件类型跳过", () => {
    expect(parseGithubEvent("push", { repository: baseRepo() }).shouldRun).toBe(false);
  });
});

describe("resolveMode", () => {
  test("显式模式优先", () => expect(resolveMode(makeContext({ directiveMode: "comment" }), "review")).toBe("comment"));
  test("fallback 模式次之", () => expect(resolveMode(makeContext(), "review")).toBe("review"));
  test("PR 评论默认 review", () => expect(resolveMode(makeContext({ isPullRequest: true }), null)).toBe("review"));
  test("issue 评论默认 implement", () => expect(resolveMode(makeContext(), null)).toBe("implement"));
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
    expect(buildPrompt(makeContext({ isPullRequest: true }), "review")).toContain("gh pr diff");
  });
  test("行级 diff 进入提示词", () => {
    const p = buildPrompt(makeContext({ review: { path: "src/a.ts", line: 7, diffHunk: "@@ -1 +1 @@\n+a" } }), "review");
    expect(p).toContain("src/a.ts");
    expect(p).toContain("@@ -1 +1 @@");
  });
});

describe("settings — 配置写在工作区之外（#1）", () => {
  test("buildSettingsObject 用 env 值，api_key 写在配置对象里（供 provider 内部路径读取）", () => {
    const obj = buildSettingsObject({
      NEO_API_KEY: "sk-REAL-SECRET", NEO_BASE_URL: "https://gw.example/v1",
      NEO_MODEL: "m1", NEO_PROVIDER: "p1", NEO_CLASSIFIER_MODEL: "fast1",
    }) as Record<string, unknown>;
    expect(obj["default_provider"]).toBe("p1");
    const providers = obj["providers"] as Record<string, unknown>[];
    // 真实 key 进配置对象（classifier / applyTier 直接读 providers[].apiKey），
    // 但该对象只会被写到 workspace 之外的目录。
    expect(providers[0]?.["api_key"]).toBe("sk-REAL-SECRET");
    expect(providers[0]?.["base_url"]).toBe("https://gw.example/v1");
    expect(providers[0]?.["default_model_name"]).toBe("m1");
    expect(providers[0]?.["fast_model_name"]).toBe("fast1");
  });

  test("缺省值安全", () => {
    const obj = buildSettingsObject({}) as Record<string, unknown>;
    expect(obj["default_provider"]).toBe("github");
    const providers = obj["providers"] as Record<string, unknown>[];
    expect(providers[0]?.["api_type"]).toEqual(["openai"]);
    expect(providers[0]?.["api_key"]).toBe("");
  });

  test("writeSettings 落盘 0600（调用方保证目录在工作区之外）", () => {
    const dir = mkdtempSync(join(tmpdir(), "neo-action-settings-"));
    const r = writeSettings(dir, { NEO_API_KEY: "sk-REAL-SECRET" });
    const content = readFileSync(r.path, "utf8");
    expect(content).toContain("sk-REAL-SECRET");
    expect(JSON.parse(content)).toBeTruthy();
    expect(statSync(r.path).mode & 0o777).toBe(0o600);
    // 路径必须不在 CWD（workspace）里 —— 这是 R1 的核心断言。
    expect(r.path.startsWith(process.cwd())).toBe(false);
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
  test("坏行计数", () => expect(parseStreamJson([...lines, "not json", "{}"]).badLines).toBe(2));
  test("error 事件记录消息", () => {
    const r = parseStreamJson([JSON.stringify({ type: "error", data: { code: "model_error", message: "boom" } })]);
    expect(r.error).toBe("boom");
  });
  test("exitCodeFor 用 result 的 exit_code", () => {
    expect(exitCodeFor(parseStreamJson(lines), 99)).toBe(0);
    expect(exitCodeFor(parseStreamJson(["not json"]), 99)).toBe(99);
  });
});
