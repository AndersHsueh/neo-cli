/**
 * 把 GitHub webhook payload 解析成 NeoEventContext。
 *
 * 支持：issue_comment / pull_request_review_comment / issues / pull_request /
 * workflow_dispatch。纯函数，不读文件、不发请求。
 */
import type {
  NeoEventContext,
  NeoMode,
  ParsedGithubEvent,
  ParseOptions,
} from "./types.ts";

const DEFAULT_TRIGGER = "@neo";

/** 从文本里取触发词之后的指令，并识别 /review 之类的显式模式。 */
function parseInstruction(
  text: string,
  triggerWord: string,
): { instruction: string; directiveMode: NeoMode | null } {
  const idx = text.indexOf(triggerWord);
  let rest = idx < 0 ? "" : text.slice(idx + triggerWord.length);
  // 吃掉紧跟触发词的一个冒号 / 逗号 / 空格。
  rest = rest.replace(/^[\s:,，]+/, "");
  let directiveMode: NeoMode | null = null;
  const modeMatch = /^\/(review|implement|comment)\b[\s:,，]*/.exec(rest);
  if (modeMatch) {
    directiveMode = modeMatch[1] as NeoMode;
    rest = rest.slice(modeMatch[0].length);
  }
  return { instruction: rest.trim(), directiveMode };
}

function isBot(login: string | undefined): boolean {
  if (!login) return false;
  return login.endsWith("[bot]") || login === "neo" || login === "neo-cli";
}

function repoFullName(payload: Record<string, unknown>): string {
  const repo = payload["repository"] as Record<string, unknown> | undefined;
  if (repo && typeof repo["full_name"] === "string") return repo["full_name"];
  return "";
}

function defaultBranch(payload: Record<string, unknown>): string {
  const repo = payload["repository"] as Record<string, unknown> | undefined;
  if (repo && typeof repo["default_branch"] === "string") return repo["default_branch"];
  return "main";
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function skip(reason: string): ParsedGithubEvent {
  return { shouldRun: false, skipReason: reason, context: null };
}

/**
 * 解析 webhook 事件。
 *
 * 判定顺序（重要）：动作类型 → 触发词 → 非 bot。先看动作能省掉绝大多数无关事件。
 */
export function parseGithubEvent(
  eventName: string,
  payload: Record<string, unknown>,
  options: ParseOptions = {},
): ParsedGithubEvent {
  const triggerWord = options.triggerWord ?? DEFAULT_TRIGGER;
  const action = str(payload["action"]);
  const repository = repoFullName(payload);
  const branch = defaultBranch(payload);
  const actor = (payload["sender"] as Record<string, unknown> | undefined) ?? {};
  const actorLogin = str(actor["login"]);

  if (eventName === "issue_comment") {
    // 只在新建评论时触发；edited/deleted 忽略。
    if (action !== "created") return skip(`issue_comment action=${action || "(none)"}`);
    const issue = (payload["issue"] as Record<string, unknown> | undefined) ?? {};
    const comment = (payload["comment"] as Record<string, unknown> | undefined) ?? {};
    const commentBody = str(comment["body"]);
    if (!commentBody.includes(triggerWord)) return skip("comment 未包含触发词");
    if (isBot(actorLogin)) return skip(`actor=${actorLogin} 是 bot`);
    const { instruction, directiveMode } = parseInstruction(commentBody, triggerWord);
    const prUrl = issue["pull_request"] as Record<string, unknown> | undefined;
    const context: NeoEventContext = {
      trigger: "comment",
      instruction,
      directiveMode,
      number: num(issue["number"]),
      isPullRequest: prUrl !== undefined && prUrl !== null,
      title: str(issue["title"]),
      body: str(issue["body"]),
      author: str(issue["user"] && (issue["user"] as Record<string, unknown>)["login"]),
      repository,
      defaultBranch: branch,
      commentUrl: str(comment["html_url"]) || null,
      commentId: str(comment["node_id"]) || null,
      review: null,
      dispatchIssueNumber: null,
    };
    return { shouldRun: true, skipReason: null, context };
  }

  if (eventName === "pull_request_review_comment") {
    if (action !== "created") return skip(`pull_request_review_comment action=${action || "(none)"}`);
    const comment = (payload["comment"] as Record<string, unknown> | undefined) ?? {};
    const pr = (payload["pull_request"] as Record<string, unknown> | undefined) ?? {};
    const commentBody = str(comment["body"]);
    if (!commentBody.includes(triggerWord)) return skip("review comment 未包含触发词");
    if (isBot(actorLogin)) return skip(`actor=${actorLogin} 是 bot`);
    const { instruction, directiveMode } = parseInstruction(commentBody, triggerWord);
    const context: NeoEventContext = {
      trigger: "comment",
      instruction,
      directiveMode,
      number: num(pr["number"]),
      isPullRequest: true,
      title: str(pr["title"]),
      body: str(pr["body"]),
      author: str(pr["user"] && (pr["user"] as Record<string, unknown>)["login"]),
      repository,
      defaultBranch: branch,
      commentUrl: str(comment["html_url"]) || null,
      commentId: str(comment["node_id"]) || null,
      review: {
        path: str(comment["path"]),
        line: num(comment["line"]) ?? num(comment["original_line"]),
        diffHunk: str(comment["diff_hunk"]),
      },
      dispatchIssueNumber: null,
    };
    return { shouldRun: true, skipReason: null, context };
  }

  if (eventName === "issues") {
    if (action !== "opened" && action !== "edited") return skip(`issues action=${action || "(none)"}`);
    const issue = (payload["issue"] as Record<string, unknown> | undefined) ?? {};
    const body = str(issue["body"]);
    if (!body.includes(triggerWord)) return skip("issue 正文未包含触发词");
    if (isBot(actorLogin)) return skip(`actor=${actorLogin} 是 bot`);
    const { instruction, directiveMode } = parseInstruction(body, triggerWord);
    const context: NeoEventContext = {
      trigger: "body",
      instruction,
      directiveMode,
      number: num(issue["number"]),
      isPullRequest: false,
      title: str(issue["title"]),
      body,
      author: str(issue["user"] && (issue["user"] as Record<string, unknown>)["login"]),
      repository,
      defaultBranch: branch,
      commentUrl: null,
      commentId: null,
      review: null,
      dispatchIssueNumber: null,
    };
    return { shouldRun: true, skipReason: null, context };
  }

  if (eventName === "pull_request") {
    if (action !== "opened" && action !== "edited" && action !== "synchronize") {
      return skip(`pull_request action=${action || "(none)"}`);
    }
    const pr = (payload["pull_request"] as Record<string, unknown> | undefined) ?? {};
    const body = str(pr["body"]);
    if (!body.includes(triggerWord)) return skip("PR 正文未包含触发词");
    if (isBot(actorLogin)) return skip(`actor=${actorLogin} 是 bot`);
    const { instruction, directiveMode } = parseInstruction(body, triggerWord);
    const context: NeoEventContext = {
      trigger: "body",
      instruction,
      directiveMode,
      number: num(pr["number"]),
      isPullRequest: true,
      title: str(pr["title"]),
      body,
      author: str(pr["user"] && (pr["user"] as Record<string, unknown>)["login"]),
      repository,
      defaultBranch: branch,
      commentUrl: null,
      commentId: null,
      review: null,
      dispatchIssueNumber: null,
    };
    return { shouldRun: true, skipReason: null, context };
  }

  if (eventName === "workflow_dispatch") {
    const inputs = (payload["inputs"] as Record<string, unknown> | undefined) ?? {};
    const prompt = str(inputs["prompt"]) || str(inputs["instruction"]);
    if (!prompt) return skip("workflow_dispatch 缺少 prompt 输入");
    const rawMode = str(inputs["mode"]);
    const directiveMode =
      rawMode === "review" || rawMode === "implement" || rawMode === "comment"
        ? (rawMode as NeoMode)
        : null;
    const rawNum = str(inputs["issue_number"]);
    const parsedNum = rawNum ? Number.parseInt(rawNum, 10) : Number.NaN;
    const context: NeoEventContext = {
      trigger: "dispatch",
      instruction: prompt,
      directiveMode,
      number: Number.isFinite(parsedNum) ? parsedNum : null,
      isPullRequest: str(inputs["kind"]) === "pull_request",
      title: str(inputs["title"]),
      body: prompt,
      author: actorLogin || "workflow_dispatch",
      repository,
      defaultBranch: branch,
      commentUrl: null,
      commentId: null,
      review: null,
      dispatchIssueNumber: Number.isFinite(parsedNum) ? parsedNum : null,
    };
    return { shouldRun: true, skipReason: null, context };
  }

  return skip(`不支持的事件类型 ${eventName || "(none)"}`);
}

/** 决定最终模式：显式指令 > 事件默认（PR 评论=review，其余=implement）。 */
export function resolveMode(ctx: NeoEventContext, fallback: string | null): NeoMode {
  if (ctx.directiveMode) return ctx.directiveMode;
  if (fallback === "review" || fallback === "implement" || fallback === "comment") return fallback;
  return ctx.isPullRequest && ctx.trigger === "comment" ? "review" : "implement";
}
