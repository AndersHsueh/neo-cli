/**
 * 把 GitHub webhook payload 解析成 NeoEventContext。
 *
 * 支持：issue_comment / pull_request_review_comment / issues / pull_request /
 * workflow_dispatch。纯函数，不读文件、不发请求。
 *
 * 安全口径（Boris 复审 #72）：
 *  - 触发词必须带边界，不能命中 user@neo.com 这类邮箱。
 *  - 只在 created / opened 触发；edited / synchronize 不重复跑。
 *  - actor 必须是 OWNER / MEMBER / COLLABORATOR，或在显式白名单里。
 */
import type {
  NeoEventContext,
  NeoMode,
  ParsedGithubEvent,
  ParseOptions,
} from "./types.ts";

const DEFAULT_TRIGGER = "@neo";
const DEFAULT_ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR"];

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 找带边界的触发词，返回其后的文本；找不到返回 null。
 *
 * 左边界：@ 前面必须是行首或非单词字符 —— 排除 user@neo.com。
 * 右边界：触发词后面不能是单词字符 —— 排除 @neon。
 * 另外排除 @neo.com 这类「@词.域名」形态（邮箱 / 域名）。
 */
function matchTrigger(text: string, triggerWord: string): string | null {
  const re = new RegExp(`(^|[^A-Za-z0-9_])${escapeRegex(triggerWord)}(?![A-Za-z0-9_])`, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const start = m.index + (m[1]?.length ?? 0);
    const end = start + triggerWord.length;
    const tail = text.slice(end);
    if (/^\.[A-Za-z]/.test(tail)) continue; // @neo.com → 不是真触发
    return text.slice(end);
  }
  return null;
}

/** 从触发文本里取指令，并识别 /review 之类的显式模式。 */
function parseInstruction(
  afterTrigger: string,
): { instruction: string; directiveMode: NeoMode | null } {
  let rest = afterTrigger.replace(/^[\s:,，]+/, "");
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

/** 触发者与仓库的关系：优先取 comment/issue/pr 作者的关系，最后才看 sender。 */
function associationOf(payload: Record<string, unknown>): string {
  const keys = ["comment", "issue", "pull_request", "sender"] as const;
  for (const key of keys) {
    const obj = payload[key] as Record<string, unknown> | undefined;
    const v = obj?.["author_association"];
    if (typeof v === "string" && v) return v;
  }
  return "";
}

function isAllowedActor(
  login: string,
  association: string,
  options: Required<Pick<ParseOptions, "allowedAssociations" | "allowedActors">>,
): boolean {
  const lower = login.toLowerCase();
  if (options.allowedActors.some((a) => a.toLowerCase() === lower)) return true;
  return options.allowedAssociations.includes(association);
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
 * REST 数字评论 id：gh api `repos/.../comments/<id>/reactions` 要的是这个，
 * 传 GraphQL node_id（如 IC_kwDO...）会 404。两种形态都兼容。
 */
function restCommentId(comment: Record<string, unknown>): string | null {
  const id = comment["id"];
  if (typeof id === "number" && Number.isFinite(id)) return String(id);
  if (typeof id === "string" && id) return id;
  return null;
}

/**
 * 解析 webhook 事件。
 *
 * 判定顺序：动作类型 → 触发词边界 → 非 bot → actor 白名单。
 */
export function parseGithubEvent(
  eventName: string,
  payload: Record<string, unknown>,
  options: ParseOptions = {},
): ParsedGithubEvent {
  const triggerWord = options.triggerWord ?? DEFAULT_TRIGGER;
  const allowedAssociations = options.allowedAssociations ?? DEFAULT_ASSOCIATIONS;
  const allowedActors = options.allowedActors ?? [];
  const action = str(payload["action"]);
  const repository = repoFullName(payload);
  const branch = defaultBranch(payload);
  const actor = (payload["sender"] as Record<string, unknown> | undefined) ?? {};
  const actorLogin = str(actor["login"]) || str(options.actor);
  const association = associationOf(payload);

  /** 公共门禁：触发词 → bot → 白名单。 */
  function gate(text: string): { instruction: string; directiveMode: NeoMode | null } | string {
    const after = matchTrigger(text, triggerWord);
    if (after === null) return "文本未包含带边界的触发词";
    if (isBot(actorLogin)) return `actor=${actorLogin} 是 bot`;
    if (!isAllowedActor(actorLogin, association, { allowedAssociations, allowedActors })) {
      return `actor=${actorLogin} 关系=${association || "未知"} 不在白名单`;
    }
    return parseInstruction(after);
  }

  if (eventName === "issue_comment") {
    if (action !== "created") return skip(`issue_comment action=${action || "(none)"}`);
    const issue = (payload["issue"] as Record<string, unknown> | undefined) ?? {};
    const comment = (payload["comment"] as Record<string, unknown> | undefined) ?? {};
    const g = gate(str(comment["body"]));
    if (typeof g === "string") return skip(g);
    const prUrl = issue["pull_request"] as Record<string, unknown> | undefined;
    const context: NeoEventContext = {
      trigger: "comment",
      instruction: g.instruction,
      directiveMode: g.directiveMode,
      number: num(issue["number"]),
      isPullRequest: prUrl !== undefined && prUrl !== null,
      title: str(issue["title"]),
      body: str(issue["body"]),
      author: str(issue["user"] && (issue["user"] as Record<string, unknown>)["login"]),
      repository,
      defaultBranch: branch,
      commentUrl: str(comment["html_url"]) || null,
      // REST reaction 端点要数字 id（comment.id），GraphQL node_id 会 404。
      commentId: restCommentId(comment),
      review: null,
      dispatchIssueNumber: null,
      actorLogin,
      actorAssociation: association,
    };
    return { shouldRun: true, skipReason: null, context };
  }

  if (eventName === "pull_request_review_comment") {
    if (action !== "created") return skip(`pull_request_review_comment action=${action || "(none)"}`);
    const comment = (payload["comment"] as Record<string, unknown> | undefined) ?? {};
    const pr = (payload["pull_request"] as Record<string, unknown> | undefined) ?? {};
    const g = gate(str(comment["body"]));
    if (typeof g === "string") return skip(g);
    const context: NeoEventContext = {
      trigger: "comment",
      instruction: g.instruction,
      directiveMode: g.directiveMode,
      number: num(pr["number"]),
      isPullRequest: true,
      title: str(pr["title"]),
      body: str(pr["body"]),
      author: str(pr["user"] && (pr["user"] as Record<string, unknown>)["login"]),
      repository,
      defaultBranch: branch,
      commentUrl: str(comment["html_url"]) || null,
      commentId: restCommentId(comment),
      review: {
        path: str(comment["path"]),
        line: num(comment["line"]) ?? num(comment["original_line"]),
        diffHunk: str(comment["diff_hunk"]),
      },
      dispatchIssueNumber: null,
      actorLogin,
      actorAssociation: association,
    };
    return { shouldRun: true, skipReason: null, context };
  }

  if (eventName === "issues") {
    // 只在 opened 触发；edited 不因正文已有 @neo 而重复跑。
    if (action !== "opened") return skip(`issues action=${action || "(none)"}`);
    const issue = (payload["issue"] as Record<string, unknown> | undefined) ?? {};
    const g = gate(str(issue["body"]));
    if (typeof g === "string") return skip(g);
    const context: NeoEventContext = {
      trigger: "body",
      instruction: g.instruction,
      directiveMode: g.directiveMode,
      number: num(issue["number"]),
      isPullRequest: false,
      title: str(issue["title"]),
      body: str(issue["body"]),
      author: str(issue["user"] && (issue["user"] as Record<string, unknown>)["login"]),
      repository,
      defaultBranch: branch,
      commentUrl: null,
      commentId: null,
      review: null,
      dispatchIssueNumber: null,
      actorLogin,
      actorAssociation: association,
    };
    return { shouldRun: true, skipReason: null, context };
  }

  if (eventName === "pull_request") {
    // 只在 opened 触发；edited / synchronize 不重复跑。
    if (action !== "opened") return skip(`pull_request action=${action || "(none)"}`);
    const pr = (payload["pull_request"] as Record<string, unknown> | undefined) ?? {};
    const g = gate(str(pr["body"]));
    if (typeof g === "string") return skip(g);
    const context: NeoEventContext = {
      trigger: "body",
      instruction: g.instruction,
      directiveMode: g.directiveMode,
      number: num(pr["number"]),
      isPullRequest: true,
      title: str(pr["title"]),
      body: str(pr["body"]),
      author: str(pr["user"] && (pr["user"] as Record<string, unknown>)["login"]),
      repository,
      defaultBranch: branch,
      commentUrl: null,
      commentId: null,
      review: null,
      dispatchIssueNumber: null,
      actorLogin,
      actorAssociation: association,
    };
    return { shouldRun: true, skipReason: null, context };
  }

  if (eventName === "workflow_dispatch") {
    const inputs = (payload["inputs"] as Record<string, unknown> | undefined) ?? {};
    const prompt = str(inputs["prompt"]) || str(inputs["instruction"]);
    if (!prompt) return skip("workflow_dispatch 缺少 prompt 输入");
    if (isBot(actorLogin)) return skip(`actor=${actorLogin} 是 bot`);
    // workflow_dispatch 只能由对仓库有 workflow 写权限的人手动触发（GitHub 自身保证），
    // 且真实 dispatch 的 sender 是 SimpleUser —— 没有 author_association 字段。
    // 因此这里**不**做 author_association 门禁（否则真实 dispatch 会 ran=false 静默退出）。
    // 若调用方显式配置了 allowedActors，则额外要求 actor 命中该名单。
    if (
      allowedActors.length > 0 &&
      !allowedActors.some((a) => a.toLowerCase() === actorLogin.toLowerCase())
    ) {
      return skip(`actor=${actorLogin} 不在 allowedActors 白名单`);
    }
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
      actorLogin,
      actorAssociation: association,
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
