/** select 菜单渲染（从 composer.ts 拆出，控行数）。 */
import { selectLabel, type SelectOption, type SelectState } from "../ui/select.ts";
import {
  boxBottom,
  boxRow,
  boxTop,
  c,
  displayWidth,
  palette,
  truncate,
} from "../ui/theme.ts";

export interface ComposeSelectSession {
  question: string;
  options: SelectOption<unknown>[];
  state: SelectState;
  viewport: number;
  searchable?: {
    allOptions: SelectOption<unknown>[];
    query: string;
    onPreview?: (value: unknown) => void;
    onToggleScope?: (query?: string) => SelectOption<unknown>[] | null;
    onSearch?: (recent: SelectOption<unknown>[], query: string) => SelectOption<unknown>[];
    scopeHint?: string;
  };
}

export function composeSelect(
  width: number,
  sel: ComposeSelectSession,
): { rows: string[]; cursorRow: number; cursorCol: number } {
  const total = sel.options.length;
  const scroll = sel.state.scroll;
  const innerW = Math.max(8, width - 4);
  const rows: string[] = [];
  const search = sel.searchable;
  const rightHint = search
    ? c.muted((search.query ? "/" + search.query + " · " : "键入搜索 · ") + (search.scopeHint ? search.scopeHint + " · " : "") + "Space 预览 · Esc")
    : c.muted("↑↓ / Enter / Esc");
  rows.push(boxTop(width, { left: c.bold(c.accent(truncate(sel.question, Math.max(4, width - 20)))), right: rightHint }));
  if (search && sel.options.length === 0) {
    rows.push(boxRow(width, c.muted("无匹配会话"), "", { bg: palette.bgBand }));
    rows.push(boxBottom(width));
    return { rows, cursorRow: 1, cursorCol: 2 };
  }
  const end = Math.min(scroll + sel.viewport, total);
  for (let i = scroll; i < end; i++) {
    const o = sel.options[i] as SelectOption<unknown>;
    const marked = i === sel.state.cursor;
    const marker = marked ? c.bold(c.accent("▸ ")) : "  ";
    const hintText = o.hint ? truncate(o.hint, Math.max(4, Math.floor(innerW / 2))) : "";
    const avail = Math.max(4, innerW - 2 - (hintText ? displayWidth(hintText) + 2 : 0));
    const label = selectLabel(o, avail);
    const left = marker + (marked ? c.bold(c.text(label)) : c.ink2(label));
    const right = hintText ? (marked ? c.accent(hintText) : c.muted(hintText)) : "";
    rows.push(boxRow(width, left, right, { bg: marked ? palette.bgSel : palette.bgBand }));
  }
  rows.push(boxBottom(width));
  return { rows, cursorRow: 1 + Math.max(0, sel.state.cursor - scroll), cursorCol: 2 };
}
