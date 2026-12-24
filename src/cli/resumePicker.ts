/**
 * #182 /resume 可搜索选择器：选项构建与预览。
 * 从 commandWorkspace 拆出，避免该文件超过行数上限。
 */
import { contentText } from "../llm.ts";
import { listSessions, loadSession } from "../session.ts";
import { select, type SelectDeps, type SelectOption } from "../ui/select.ts";
import { c, truncate } from "../ui/theme.ts";
import type { Console } from "../ui/console.ts";
import {
  buildSessionSearchText,
  filterSessionsByQuery,
  type SessionSearchScope,
} from "./sessionSearch.ts";

export function collectRunningIds(
  currentId: string,
  isRunning: (id: string) => boolean,
): Set<string> {
  return new Set(
    // 运行中判定覆盖全部历史会话：关键词检索会扫到更早的会话。
    listSessions(Number.MAX_SAFE_INTEGER)
      .filter((x) => x.id !== currentId && isRunning(x.id))
      .map((x) => x.id),
  );
}

export function buildResumeSelectOptions(opts: {
  cwd: string;
  currentId: string;
  runningIds: ReadonlySet<string>;
  scope: SessionSearchScope;
  /** 非空时在该范围内的全部历史会话里匹配。 */
  query?: string;
}): SelectOption<string>[] {
  const list = filterSessionsByQuery({
    query: opts.query ?? "",
    currentCwd: opts.cwd,
    scope: opts.scope,
    excludeIds: new Set([opts.currentId]),
    runningIds: opts.runningIds,
    limit: 50,
  });
  return list.map((s) => {
    const f = loadSession(s.id);
    const firstUser = f?.messages.find((m) => m.role === "user" && (contentText(m.content) ?? "").trim());
    const preview = firstUser?.content
      ? truncate((contentText(firstUser.content) ?? "").replace(/\s+/g, " ").trim(), 46)
      : "（无文本预览）";
    const searchText = f
      ? buildSessionSearchText({ meta: f.meta, messages: f.messages })
      : s.id + "\n" + s.cwd + "\n" + preview;
    return {
      label: s.id + "  " + preview,
      hint: String(s.turns) + "轮 " + s.model,
      value: s.id,
      searchText,
    };
  });
}

export function previewResumeSession(ui: Console, id: string): void {
  const f = loadSession(id);
  if (!f) {
    ui.info("预览：会话 " + id + " 无法加载");
    return;
  }
  const out: string[] = [];
  for (const m of f.messages) {
    if (m.role !== "user" && m.role !== "assistant") continue;
    const t = (contentText(m.content) ?? "").replace(/\s+/g, " ").trim();
    if (!t) continue;
    out.push((m.role === "user" ? "用户: " : "助手: ") + truncate(t, 120));
    if (out.length >= 6) break;
  }
  ui.blank();
  ui.info("预览 " + id + "（" + f.meta.cwd + "）：");
  for (const l of out) ui.line(c.dim("  " + l));
  if (out.length === 0) ui.line(c.dim("  （无文本）"));
}

/**
 * "/resume <关键词>" 入口：在全部项目的全部历史会话里按关键词找，
 * 返回带 searchText 的选项（不再与打开时的最近一批取交集，否则旧会话会被丢掉）。
 */
export function filterOptionsByQueryIds(
  options: SelectOption<string>[],
  query: string,
  cwd: string,
  currentId: string,
  runningIds: ReadonlySet<string>,
): SelectOption<string>[] {
  if (!query.trim()) return options;
  return buildResumeSelectOptions({ cwd, currentId, runningIds, scope: "all", query });
}

/**
 * 选择器里键入搜索词时的可见选项：
 *  - 搜索词为空：回到打开时 / 切换范围后的最近一批（recent）
 *  - 搜索词非空：在当前范围内的全部历史会话里匹配
 */
export function resolveResumeSearchOptions(
  recent: SelectOption<string>[],
  query: string,
  ctx: {
    cwd: string;
    currentId: string;
    runningIds: ReadonlySet<string>;
    scope: SessionSearchScope;
  },
): SelectOption<string>[] {
  if (!query.trim()) return recent;
  return buildResumeSelectOptions({ ...ctx, query });
}

export type { SessionSearchScope };


/** 打开可搜索 /resume 选择器；取消返回 null。 */
export async function pickResumeSession(opts: {
  ui: Console;
  cwd: string;
  currentId: string;
  isRunning: (id: string) => boolean;
  selectDeps: SelectDeps;
  pickerQuery?: string;
}): Promise<string | null> {
  const runningIds = collectRunningIds(opts.currentId, opts.isRunning);
  let pickerQuery = (opts.pickerQuery ?? "").trim();
  if (pickerQuery) {
    const hit = filterOptionsByQueryIds(
      buildResumeSelectOptions({ cwd: opts.cwd, currentId: opts.currentId, runningIds, scope: "all" }),
      pickerQuery,
      opts.cwd,
      opts.currentId,
      runningIds,
    );
    if (hit.length === 1) return hit[0]!.value;
    if (hit.length === 0) {
      opts.ui.info("没有匹配「" + pickerQuery + "」的会话。");
      return null;
    }
  }
  let scope: SessionSearchScope = "project";
  const buildOptions = (sc: SessionSearchScope) =>
    buildResumeSelectOptions({ cwd: opts.cwd, currentId: opts.currentId, runningIds, scope: sc });
  const searchIn = (recent: SelectOption<string>[], query: string) =>
    resolveResumeSearchOptions(recent, query, {
      cwd: opts.cwd,
      currentId: opts.currentId,
      runningIds,
      scope,
    });
  let options = buildOptions(scope);
  if (options.length === 0 && scope === "project") {
    scope = "all";
    options = buildOptions(scope);
  }
  if (pickerQuery) {
    options = filterOptionsByQueryIds(options, pickerQuery, opts.cwd, opts.currentId, runningIds);
    if (options.length === 0) {
      scope = "all";
      options = filterOptionsByQueryIds(buildOptions(scope), pickerQuery, opts.cwd, opts.currentId, runningIds);
    }
  }
  if (options.length === 0) {
    opts.ui.info("没有可恢复的会话（运行中的会话不列出）。");
    return null;
  }
  opts.ui.stopSpinner();
  opts.ui.blank();
  const picked = await select("恢复哪个会话？", options, {
    ...opts.selectDeps,
    searchable: true,
    scopeHint: scope === "project" ? "Ctrl+A 全部项目" : "Ctrl+A 当前项目",
    onPreview: (value) => previewResumeSession(opts.ui, String(value)),
    onToggleScope: (query) => {
      const prev = scope;
      scope = scope === "project" ? "all" : "project";
      const next = buildOptions(scope);
      if (next.length > 0) return next;
      // 有搜索词时，目标范围最近一批为空也可能有更早的匹配，交给 onSearch 决定。
      if (query?.trim()) return next;
      scope = prev;
      return null;
    },
    onSearch: (recent, query) => searchIn(recent as SelectOption<string>[], query),
  });
  if (!picked) opts.ui.info("已取消。");
  return picked;
}
