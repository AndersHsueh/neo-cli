/**
 * #182 历史会话关键词检索。
 *
 * 匹配字段（实现选择；Claude Code 官方文档未写明是否匹配正文）：
 *  - 会话 id、cwd、model
 *  - 用户 / 助手正文（含压缩后留在文件里的 <对话摘要>）
 *
 * 匹配规则（官方未写明时的简单默认可测选择）：
 *  - 不区分大小写的子串
 *  - 多词要求全部出现（AND）
 *
 * 不改会话存储格式。listSessions 仍默认最近 50。
 *
 * 检索范围（复核补充）：
 *  - query 为空：只看最近一批（沿用 max(limit*4, 50) 的读取窗口），返回最多 limit 条
 *  - query 非空：读取会话目录里的全部会话再匹配，不受 limit 截断；
 *    否则只记得内容、不记得 id 的旧会话会落在窗口外而搜不到。
 */
import { contentText, type Message } from "../llm.ts";
import { listSessions, loadSession, type SessionMeta } from "../session.ts";
import type { SelectOption } from "../ui/select.ts";
import { canonicalize } from "../worktree.ts";

export type SessionSearchScope = "project" | "all";

export function matchSessionQuery(haystack: string, query: string): boolean {
  const words = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return true;
  const h = haystack.toLowerCase();
  return words.every((w) => h.includes(w));
}

/** 把会话可检索字段拼成一段文本。 */
export function buildSessionSearchText(input: {
  meta: Pick<SessionMeta, "id" | "cwd" | "model">;
  messages: Message[];
}): string {
  const parts: string[] = [input.meta.id, input.meta.cwd ?? "", input.meta.model ?? ""];
  for (const m of input.messages) {
    if (m.role !== "user" && m.role !== "assistant") continue;
    const t = contentText(m.content);
    if (t && t.trim()) parts.push(t);
  }
  return parts.join("\n");
}

export interface FilterSessionsOpts {
  query: string;
  currentCwd: string;
  scope: SessionSearchScope;
  /** 当前会话等要排除的 id。 */
  excludeIds: ReadonlySet<string>;
  /** 运行中的会话：不列出、不允许恢复。 */
  runningIds: ReadonlySet<string>;
  limit?: number;
}

/**
 * 按关键词与项目范围过滤历史会话。
 * query 为空时不读正文（只按 meta + scope 过滤），避免无谓 IO。
 */
export function filterSessionsByQuery(opts: FilterSessionsOpts): SessionMeta[] {
  const limit = opts.limit ?? 50;
  const q = opts.query.trim();
  // 有关键词时扫描全部历史会话；无关键词时仍只取最近一批。
  const all = q ? listSessions(Number.MAX_SAFE_INTEGER) : listSessions(Math.max(limit * 4, 50));
  const cwdCanon = safeCanon(opts.currentCwd);
  const out: SessionMeta[] = [];
  for (const meta of all) {
    if (opts.excludeIds.has(meta.id)) continue;
    if (opts.runningIds.has(meta.id)) continue;
    if (opts.scope === "project" && safeCanon(meta.cwd) !== cwdCanon) continue;
    if (q) {
      const full = loadSession(meta.id);
      if (!full) continue;
      const text = buildSessionSearchText({ meta: full.meta, messages: full.messages });
      if (!matchSessionQuery(text, q)) continue;
    }
    out.push(meta);
    if (!q && out.length >= limit) break;
  }
  return out;
}

function safeCanon(p: string): string {
  try {
    return canonicalize(p);
  } catch {
    return p;
  }
}


/** #182：选择器选项过滤（searchText 优先，否则 label+hint）。 */
export function filterSelectOptions(
  options: SelectOption<unknown>[],
  query: string,
): SelectOption<unknown>[] {
  const q = query.trim();
  if (!q) return options;
  return options.filter((o) => {
    const hay = (o.searchText ?? (o.label + " " + (o.hint ?? ""))).toString();
    return matchSessionQuery(hay, q);
  });
}
