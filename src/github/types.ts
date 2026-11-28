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
  /** 触发评论的 node id（用于 gh api 加 reaction）；没有则 null。 */
  commentId: string | null;
  /** PR 评论的定点信息（文件 / 行 / diff），issue 评论为 null。 */
  review: { path: string; line: number | null; diffHunk: string } | null;
  /** workflow_dispatch 显式给的 issue/PR 编号覆盖。 */
  dispatchIssueNumber: number | null;
}

export interface ParsedGithubEvent {
  /** 是否应当跑 neo（含 @neo 触发、非 bot、动作类型正确）。 */
  shouldRun: boolean;
  /** 不跑的原因（诊断用）。 */
  skipReason: string | null;
  context: NeoEventContext | null;
}

export interface ParseOptions {
  /** 触发词，默认 "@neo"。 */
  triggerWord?: string;
}
