/**
 * GitHub Actions 集成的事件与任务类型。
 *
 * 这一层只做「把 webhook payload 变成结构化上下文 + 任务提示词」的纯函数，
 * 不碰 git / gh / neo 进程，便于 bun test 直接覆盖。
 */
export type GithubEventName =
  | "issue_comment"
  | "pull_request_review_comment"
  | "issues"
  | "pull_request"
  | "workflow_dispatch"
  | "discussion_comment";

export type NeoMode = "implement" | "review" | "comment";

/** 从事件里抽出的、与具体 webhook 形态无关的上下文。 */
export interface NeoEventContext {
  /** 触发方式：@neo 出现在评论 / issue 正文 / workflow_dispatch 输入。 */
  trigger: "comment" | "body" | "dispatch";
  /** 去掉触发词后的用户指令（可能为空）。 */
  instruction: string;
  /** @neo 后面的显式模式，未写时为 null（交给 mode 输入 / 自动判定）。 */
  directiveMode: NeoMode | null;
  /** issue / PR 编号；dispatch 且未给时为 null。 */
  number: number | null;
  /** 是 PR 还是 issue。 */
  isPullRequest: boolean;
  title: string;
  body: string;
  author: string;
  repository: string;
  defaultBranch: string;
  /** 触发评论的 html_url（用于回帖 / 加表情）；没有则 null。 */
  commentUrl: string | null;
  /** 触发评论的 REST 数字 id（gh api reactions 端点要这个，不是 GraphQL node_id）；没有则 null。 */
  commentId: string | null;
  /** PR 评论的定点信息（文件 / 行 / diff），issue 评论为 null。 */
  review: { path: string; line: number | null; diffHunk: string } | null;
  /** workflow_dispatch 显式给的 issue/PR 编号覆盖。 */
  dispatchIssueNumber: number | null;
  /** 触发者登录名（白名单判定用）。 */
  actorLogin: string;
  /** 触发者与仓库的关系：OWNER / MEMBER / COLLABORATOR / CONTRIBUTOR / NONE。 */
  actorAssociation: string;
}

export interface ParsedGithubEvent {
  /** 是否应当跑 neo（含 @neo 触发、非 bot、动作类型正确、actor 在白名单）。 */
  shouldRun: boolean;
  /** 不跑的原因（诊断用）。 */
  skipReason: string | null;
  context: NeoEventContext | null;
}

export interface ParseOptions {
  /** 触发词，默认 "@neo"。 */
  triggerWord?: string;
  /** 允许的 actor 关系，缺省 OWNER / MEMBER / COLLABORATOR。 */
  allowedAssociations?: string[];
  /** 额外允许的登录名（与关系白名单取并集）。 */
  allowedActors?: string[];
  /** dispatch 事件的 actor 兜底（payload 缺 sender 时用，如 GITHUB_ACTOR）。 */
  actor?: string;
}
