/** 交互紧凑模式下，同一轮工具调用的 live 滚动区高度（含标题行）。 */
export const TOOL_PANE_ROWS = 6;

/** 滚动区标题：正在执行，并带上本轮已完成次数。 */
export function toolBurstHeader(done: number, failed: number): string {
  const base = ` 正在执行 · 已完成 ${done} 次`;
  return failed > 0 ? `${base} · ${failed} 次失败` : base;
}

/** 工具阶段结束后进入历史的一行摘要。 */
export function toolBurstSummary(done: number, failed: number): string {
  const base = ` 已执行 ${done} 次工具调用`;
  return failed > 0 ? `${base}，${failed} 次失败` : base;
}

/** 把最近完成的工具行和当前进行中的行收成固定高度。 */
export function toolPaneRows(opts: {
  done: number;
  failed: number;
  recent: readonly string[];
  running: string | null;
}): string[] {
  const body = [...opts.recent];
  if (opts.running) body.push(opts.running);
  const clipped = body.slice(-(TOOL_PANE_ROWS - 1));
  while (clipped.length < TOOL_PANE_ROWS - 1) clipped.push("");
  return [toolBurstHeader(opts.done, opts.failed), ...clipped];
}
