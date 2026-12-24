/**
 * CLI 侧的会话落盘、历史列表、恢复后的只读回放。
 *
 * 从入口拆出，是为了让 REPL 和单次模式共用同一套落盘规则。
 * 落盘原语在 `src/session.ts`；会话装配在 `src/cli/sessionStart.ts`。
 */
import type { Agent } from "../agent.ts";
import type { Config } from "../config.ts";
import type { Message } from "../llm.ts";
import { sessionLiveness } from "../mailbox/identity.ts";
import { mailboxRoot } from "../mailbox/types.ts";
import { listSessions, saveSession, type SessionMeta } from "../session.ts";
import { filterSessionsByQuery, type SessionSearchScope } from "./sessionSearch.ts";
import { formatTokens } from "../tui/status.ts";
import type { Console } from "../ui/console.ts";
import { c } from "../ui/theme.ts";
import { transcriptLines } from "../ui/transcript.ts";
import { tierDisplayName } from "../config.ts";

export function persist(messages: Message[], meta: SessionMeta): void {
  try {
    const copy = messages.filter((m) => m.role !== "system");
    meta.turns = copy.filter((m) => m.role === "user").length;
    saveSession(copy, meta);
  } catch {
    // 落盘失败不打断交互
  }
}

/**
 * 回放最近几轮对话（v0.2.3 D4）。
 * 只在交互 TTY 下打印 —— `-p` / 管道场景回放会污染 stdout 的可解析性。
 */
export function replayTranscript(ui: Console, messages: Message[], turns = 3): void {
  if (process.stdout.isTTY !== true) return;
  const lines = transcriptLines(messages, { turns, width: ui.width });
  if (lines.length === 0) return;
  ui.blank();
  ui.info("以下为最近几轮对话回放（只读，不重新发送）：");
  for (const l of lines) ui.line(l);
  ui.blank();
}

/**
 * 回合结束的纵向节奏（E1）。
 *
 * 有 live dock 时：stats 前后各恰好一行空行，避免助手→stats 双空行、stats→下一 ❯ 贴住。
 * 没有 dock 时保持原先的双空行再交 statusBar（statusBar 自己还有分隔线）。
 */
export function closeTurnSpacing(
  ui: Console,
  agent: Agent,
  cfg: Config,
  stats: Parameters<typeof showStats>[3],
): void {
  if (ui.hasLiveDock) {
    ui.blank();
    showStats(ui, agent, cfg, stats);
    ui.blank();
    return;
  }
  ui.blank();
  ui.blank();
  showStats(ui, agent, cfg, stats);
}

export function showStats(
  ui: Console,
  agent: Agent,
  cfg: Config,
  stats: {
    durationMs: number;
    promptTokens: number;
    completionTokens: number;
    reasoningTokens: number;
    toolCalls: number;
    finishReason: string | null;
    aborted: boolean;
    tierSwitch: { from: string; to: string; reason: string; degraded?: string } | null;
  },
): void {
  const cum = agent.cumulative;
  const usage = agent.contextUsage();
  // v0.3.0：TTY 已有常驻状态条，轮末只补一行「本轮摘要」，不再打印三行状态栏。
  if (ui.hasLiveDock) {
    ui.line(
      c.dim(
        `· 本轮 ${(stats.durationMs / 1000).toFixed(1)}s · ` +
          `${formatTokens(stats.promptTokens)}↑ ${formatTokens(stats.completionTokens)}↓ · ` +
          `${stats.toolCalls} tools · ctx ${(usage * 100).toFixed(0)}% · ` +
          `total ${formatTokens(cum.prompt)}↑ ${formatTokens(cum.completion)}↓`,
      ),
    );
    return;
  }
  ui.statusBar([
    ["model", `${cfg.providerName}/${cfg.model}`],
    ["tier", tierDisplayName(cfg.modelTier)],
    ["stop", String(stats.finishReason ?? "stop")],
    ["tok", `${stats.promptTokens}↑ ${stats.completionTokens}↓`],
    ["think", String(stats.reasoningTokens)],
    ["tools", String(stats.toolCalls)],
    ["ctx", `${(usage * 100).toFixed(1)}%`],
    ["msgs", String(agent.historyLength)],
    ["$", (stats.durationMs / 1000).toFixed(2) + "s"],
    ["total", `${cum.prompt}↑ ${cum.completion}↓`],
  ]);
}

export interface PrintSessionsOpts {
  root?: string;
  deadAfterMs?: number;
  currentId?: string;
  /** #182：关键词（空 = 不按正文筛）。 */
  query?: string;
  /** #182：默认当前项目；all = 全部。 */
  scope?: SessionSearchScope;
  /** 当前工作目录，供 project 范围过滤。 */
  cwd?: string;
}

export function printSessions(ui: Console, opts: PrintSessionsOpts = {}): void {
  const root = opts.root ?? mailboxRoot();
  const deadAfterMs = opts.deadAfterMs;
  const all = listSessions(50);
  const isRunningOther = (s: SessionMeta): boolean =>
    s.id !== opts.currentId && sessionLiveness(root, s.id, { deadAfterMs }) === "running";
  const runningOther = all.filter(isRunningOther);
  const query = (opts.query ?? "").trim();
  // #182 复核：有关键词时检索覆盖全部历史会话，运行中判定也要覆盖全部，
  // 否则更早的运行中会话会被关键词检索列出来。
  const runningIds = new Set(
    (query ? listSessions(Number.MAX_SAFE_INTEGER) : all).filter(isRunningOther).map((r) => r.id),
  );
  const scope = opts.scope ?? "project";
  const cwd = opts.cwd ?? process.cwd();
  const excludeIds = new Set(opts.currentId ? [opts.currentId] : []);
  const available = filterSessionsByQuery({
    query,
    currentCwd: cwd,
    scope: query || opts.scope ? scope : "all",
    // 无关键词且未显式要 project 时，保持旧行为：列出跨项目最近会话（仍排除 running）。
    // 有关键词时默认当前项目，与 /resume 选择器一致。
    excludeIds,
    runningIds,
    limit: 15,
  });
  // 无查询且调用方没传 scope：退回「最近可用」口径（与改前一致，只是 running 排除共用）。
  const list =
    query || opts.scope
      ? available
      : all.filter((x) => x.id !== opts.currentId && !runningIds.has(x.id)).slice(0, 15);
  ui.blank();
  const current = all.find(s => s.id === opts.currentId);
  if (current?.forkedFrom) ui.line(c.dim(`  当前会话 ${current.id} 分叉自 ${current.forkedFrom}`));
  if (list.length === 0) {
    if (query) ui.info(`没有匹配「${query}」的会话${scope === "project" ? "（当前项目）" : ""}。`);
    else if (runningOther.length > 0) ui.info("没有可恢复的会话（运行中的会话不列出）。");
    else ui.info("还没有历史会话。");
  } else {
    const title = query
      ? `历史会话（匹配「${query}」${scope === "project" ? " · 当前项目" : " · 全部"}）`
      : "历史会话";
    ui.kv(title, String(list.length));
    for (const s of list) {
      const failed = s.lastTurn && s.lastTurn.outcome !== "ok" ? c.warn(" ⚠") : "";
      ui.line(
        `  ${c.accent(s.id)} ${c.dim(s.updatedAt.slice(0, 16).replace("T", " "))} ` +
          `${c.muted(`${s.turns} 轮`)} ${c.dim(s.model)}${failed}${s.forkedFrom ? c.dim(` 分叉自 ${s.forkedFrom}`) : ""}`,
      );
    }
    ui.line(c.dim("  用 /resume <id> 或 neo --resume <id> 恢复；/resume 打开可搜索选择器"));
  }
  if (runningOther.length > 0) {
    ui.line(c.dim(`  另有 ${runningOther.length} 个运行中会话未列出（/peers 查看）`));
  }
  ui.blank();
}
