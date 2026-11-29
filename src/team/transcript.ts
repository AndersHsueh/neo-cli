/**
 * team/transcript.ts — 在本会话里查看某队友的 transcript / 日志（issue #92 复审项 3）。
 *
 * 不做 tmux / iTerm2 分屏，也不做 in-process panel：队长只要能在当前终端
 * 打开并读到那个队友的对话过程就满足最小验收。队友是独立 neo 会话，
 * 其对话落在 ~/.neo/sessions/<session-id>.json（loadSession 读），
 * 进程 stdout/stderr 落在 logs/<teamId>-<name>.log。优先 transcript，
 * 读不到再回退日志，都读不到给可读提示。
 */
import { existsSync, readFileSync } from "node:fs";

import { loadSession, type SessionFile } from "../session.ts";
import { contentText } from "../llm.ts";
import { findMember, teamLogPath, type TeamFile } from "./store.ts";

/** 把队友会话消息渲染成可读 transcript（只列 user/assistant，工具消息折叠计数）。 */
export function formatTeammateTranscript(data: SessionFile, maxChars = 12_000): string {
  const lines: string[] = [];
  let toolCount = 0;
  const flushTools = (): void => {
    if (toolCount > 0) {
      lines.push(`  … ${toolCount} 条工具消息`);
      toolCount = 0;
    }
  };
  for (const m of data.messages) {
    if (m.role === "tool") {
      toolCount += 1;
      continue;
    }
    flushTools();
    const text = (contentText(m.content) ?? "").trim();
    if (!text) continue;
    const label = m.role === "user" ? "用户/队长" : m.role === "assistant" ? "队友" : m.role;
    lines.push(`[${label}] ${text.replace(/\n/g, "\n    ").slice(0, 2_000)}`);
  }
  flushTools();
  const full = lines.join("\n");
  return full.length > maxChars ? `${full.slice(0, maxChars)}\n…[transcript 已截断]` : full;
}

export interface TranscriptResult {
  ok: boolean;
  source: "transcript" | "log";
  header: string;
  body: string;
}

/**
 * 打开队友 transcript：先按成员解析 session id → loadSession；
 * 读不到（队友仍在首轮之前 / 会话文件未落盘）则回退读日志文件。
 */
export function openTeammateTranscript(
  team: TeamFile,
  target: string,
  opts: { maxChars?: number; now?: () => number } = {},
): TranscriptResult {
  const member = findMember(team, target);
  if (!member) {
    return { ok: false, source: "transcript", header: "", body: `队伍 ${team.id} 里找不到队友 ${target}` };
  }
  // 优先读真实 session transcript。
  if (member.session && !member.session.startsWith("worker-")) {
    const data = loadSession(member.session);
    if (data && data.messages.length > 0) {
      return {
        ok: true,
        source: "transcript",
        header: `队友 @${member.name}（${member.session}）的 transcript：`,
        body: formatTeammateTranscript(data, opts.maxChars),
      };
    }
  }
  // 回退：进程日志（stdout/stderr）。
  const logPath = teamLogPath(team.id, member.name);
  if (existsSync(logPath)) {
    const raw = readFileSync(logPath, "utf8").trimEnd();
    const body = raw.length > (opts.maxChars ?? 12_000)
      ? `${raw.slice(0, opts.maxChars ?? 12_000)}\n…[日志已截断]`
      : raw;
    return {
      ok: true,
      source: "log",
      header: `队友 @${member.name} 的日志（${logPath}）：`,
      body: body || "（日志为空）",
    };
  }
  return {
    ok: false,
    source: "log",
    header: "",
    body: `队友 @${member.name} 还没有 transcript 或日志；等它跑起首轮后再看。`,
  };
}
