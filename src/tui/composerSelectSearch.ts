/** #182：可搜索选择器的按键与过滤（从 composerInput 拆出，控行数）。 */
import { reduce as reduceSelect } from "../ui/select.ts";
import { filterSelectOptions } from "../cli/sessionSearch.ts";
import type { KeyAction } from "./keys.ts";
import type { Composer } from "./composer.ts";

export function handleSearchableSelectKey(composer: Composer, action: KeyAction): boolean {
  const sel = composer.select;
  if (!sel?.searchable) return false;
  if (action.type === "insert") {
    const text = action.text;
    if (text === " " && !sel.searchable.query) {
      const v = sel.options[sel.state.cursor]?.value;
      if (v !== undefined) sel.searchable.onPreview?.(v);
      return true;
    }
    if (!sel.searchable.query && text === "j") {
      sel.state = reduceSelect(sel.state, { type: "down" }, sel.options.length, sel.viewport);
      composer.scheduleRender();
      return true;
    }
    if (!sel.searchable.query && text === "k") {
      sel.state = reduceSelect(sel.state, { type: "up" }, sel.options.length, sel.viewport);
      composer.scheduleRender();
      return true;
    }
    applySelectFilter(composer, sel, sel.searchable.query + text);
    return true;
  }
  if (action.type === "backspace") {
    applySelectFilter(composer, sel, sel.searchable.query.slice(0, -1));
    return true;
  }
  if (action.type === "home" && sel.searchable.onToggleScope) {
    const next = sel.searchable.onToggleScope(sel.searchable.query);
    if (!next) return true;
    sel.searchable.allOptions = next;
    applySelectFilter(composer, sel, sel.searchable.query);
    return true;
  }
  if (action.type === "ctrl-v") {
    const v = sel.options[sel.state.cursor]?.value;
    if (v !== undefined) sel.searchable.onPreview?.(v);
    return true;
  }
  return false;
}

export function applySelectFilter(
  composer: Composer,
  sel: NonNullable<Composer["select"]>,
  query: string,
): void {
  if (!sel.searchable) return;
  sel.searchable.query = query;
  const recent = sel.searchable.allOptions;
  // #182 复核：有 onSearch 时由它决定候选集（搜索词非空 → 当前范围全部历史会话）。
  sel.options = sel.searchable.onSearch
    ? sel.searchable.onSearch(recent, query)
    : filterSelectOptions(recent, query);
  const viewport = Math.max(1, Math.min(Math.max(sel.options.length, 1), sel.viewport));
  sel.viewport = viewport;
  sel.state = reduceSelect(
    { cursor: 0, scroll: 0 },
    { type: "resize", viewportRows: viewport },
    Math.max(sel.options.length, 1),
    viewport,
  );
  if (sel.options.length === 0) {
    sel.state = { cursor: 0, scroll: 0 };
  }
  composer.scheduleRender();
}
