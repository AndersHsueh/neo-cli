/**
 * 把 NeoEventContext 组装成 -p 提示词。纯函数。
 *
 * 提示词必须自包含：CI runner 上没有交互会话、没有历史记忆，neo 只能靠
 * 这段文字 + 当前 checkout 工作。模式决定它改码 / 评审 / 只回帖。
 */
import type { NeoEventContext, NeoMode } from "./types.ts";

const MODE_GOAL: Record<NeoMode, string> = {
  implement: [
    "## 你的任务",
    "1. 读懂上面的 issue / PR 上下文和用户的 @neo 指令。",
    "2. 在当前 checkout 里实现改动（只改与任务相关的文件）。",
    "3. 跑一遍项目的检查（`bun x tsc --noEmit` 和 `bun test`），保证通过。",
    "4. 提交改动并推到一个新分支 `neo/issue-<编号>-<简短英文>`；**不要**直接推到默认分支，**不要** force push。",
    "5. 用 `gh pr create --base <默认分支> --head <你的分支>` 开 PR，标题和正文写清 issue 号与改了什么。",
    "6. 最后在触发评论 / issue 上回帖：`gh issue comment <编号> --body ...` 或 `gh pr comment <编号> --body ...`，附上 PR 链接与简短摘要。",
  ].join("\n"),
  review: [
    "## 你的任务",
    "1. 用 `gh pr diff <编号>` 读这个 PR 的改动，结合上面的上下文做代码评审。",
    "2. 只指出真实问题（正确性 / 安全 / 回归 / 明显可维护性），按严重程度排序；没问题就明确说没发现阻塞问题。",
    "3. 用 `gh pr comment <编号> --body ...` 把评审结论回帖到 PR；需要行级评论时用 `gh api` 提交 review comment。",
    "4. **不要**改代码、不要推分支——本次只做评审。",
  ].join("\n"),
  comment: [
    "## 你的任务",
    "1. 结合上面的上下文回答用户的问题 / 指令。",
    "2. 用 `gh issue comment <编号> --body ...` 或 `gh pr comment <编号> --body ...` 把答复回帖。",
    "3. **不要**改代码、不要推分支——本次只回答问题。",
  ].join("\n"),
};

/** 把可能很大的 diff hunk 截到安全长度，避免提示词爆炸。 */
function clamp(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max) + "\n…（已截断）";
}

export function buildPrompt(ctx: NeoEventContext, mode: NeoMode): string {
  const lines: string[] = [];
  lines.push("你是 neo，一个在 GitHub Actions runner 里运行的编码助手。这是个一次性任务：你只看到这段提示词和当前 checkout。");
  lines.push("");
  lines.push("## 运行环境");
  lines.push(`- 仓库：${ctx.repository || "(当前仓库)"}`);
  lines.push(`- 默认分支：${ctx.defaultBranch}`);
  lines.push(`- 你的模式：${mode}`);
  lines.push("- 认证：环境变量 `GH_TOKEN` / `GITHUB_TOKEN` 已就绪，可直接用 `gh` CLI。");
  lines.push("");
  lines.push("## 上下文");
  if (ctx.number !== null) lines.push(`- 编号：#${ctx.number}（${ctx.isPullRequest ? "PR" : "issue"}）`);
  lines.push(`- 标题：${ctx.title || "(无)"}`);
  lines.push(`- 作者：${ctx.author || "(未知)"}`);
  if (ctx.body) {
    lines.push("- 正文：");
    lines.push(clamp(ctx.body, 12000));
  }
  if (ctx.instruction) {
    lines.push("");
    lines.push(`## 用户 @neo 的指令`);
    lines.push(clamp(ctx.instruction, 8000));
  }
  if (ctx.review) {
    lines.push("");
    lines.push("## 定点评论（行级）");
    lines.push(`- 文件：${ctx.review.path}`);
    lines.push(`- 行号：${ctx.review.line ?? "(未知)"}`);
    lines.push("- diff 片段：");
    lines.push(clamp(ctx.review.diffHunk, 4000));
  }
  lines.push("");
  lines.push(MODE_GOAL[mode]);
  lines.push("");
  lines.push("## 硬约束");
  lines.push("- 通过 `shell` 工具执行所有 git / gh 命令；gh 用 `--repo` 或当前 checkout 均可。");
  lines.push("- 不得修改 `settings.json`、`.github/workflows/`（除非任务明确要求）或本 Action 自身的代码。");
  lines.push("- 不得 force push、不得强推默认分支、不得新建 tag 或发版。");
  lines.push("- 不要在回复里暴露任何 token / 密钥。");
  lines.push("- 任务完成后，用一两句中文总结你做了什么，并以 `NEO_DONE:` 开头单独一行输出（例如 `NEO_DONE: 已修复 X，PR #123`）。");
  return lines.join("\n");
}
