/**
 * 会话级审批排队（issue #142）。
 *
 * 已有 ask / select / ask_user 时，后来的问句不返回空串
 *（confirm 会把空串当成拒绝），等当前模态结束再弹出。
 * 还没弹出就 abort 的，reject AbortError，不当成用户说了 No。
 * Esc 只结束当前可见的那张，仍返回空串。
 */
import { TextBuffer } from "./buffer.ts";
import { stripAnsi } from "./ansi.ts";
import { reduce as reduceSelect, type SelectOption, type SelectPresentOpts } from "../ui/select.ts";
import { filterSelectOptions } from "../cli/sessionSearch.ts";
import type { Composer } from "./composer.ts";

/** 还没轮到的审批问句。不得提前 resolve。 */
export interface QueuedAsk {
  question: string;
  signal?: AbortSignal;
  resolve: (v: string) => void;
  reject: (err: unknown) => void;
  onAbort: () => void;
}

export function askAbortError(): DOMException {
  return new DOMException("The operation was aborted.", "AbortError");
}

/**
 * 审批问句：在帧里显示问题，Enter 返回输入内容、Esc 返回空串。
 * 已有模态时先排队。
 */
export function ask(this: Composer, question: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return Promise.reject(askAbortError());
  if (!this.askBlocked() && this.askQueue.length > 0) this.pumpAskQueue();
  // 已有还没弹出的选择：先让它占住画面。后来的审批排队，不盖住这张选择。
  if (!this.askBlocked() && this.askQueue.length === 0 && this.selectQueue.length > 0) {
    this.pumpSelectQueue();
  }
  if (this.askBlocked() || this.askQueue.length > 0 || this.selectQueue.length > 0) {
    return new Promise<string>((resolve, reject) => {
      const entry: QueuedAsk = { question, signal, resolve, reject, onAbort: () => {} };
      entry.onAbort = () => {
        const i = this.askQueue.indexOf(entry);
        if (i < 0) return;
        this.askQueue.splice(i, 1);
        reject(askAbortError());
        this.scheduleRender();
        this.pumpAskQueue();
      };
      if (signal) signal.addEventListener("abort", entry.onAbort, { once: true });
      this.askQueue.push(entry);
      this.scheduleRender();
    });
  }
  return this.beginAsk(question, signal);
}

/** 当前有模态时，新的审批先排队，不能盖掉正在看的那张。 */
export function askBlocked(this: Composer): boolean {
  return this.askState !== null || this.select !== null || this.askUserState !== null;
}

/** 把队首问句变成当前可见的审批。调用方保证此刻没有别的模态。 */
export function beginAsk(this: Composer, question: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return Promise.reject(askAbortError());
  // Console.confirm 的 asker 参数是「已着色 + 带 ?/[y/N]」的整串提示；
  // 自绘模态自己负责 ? 与占位提示，这里还原成纯问题。
  const plain = stripAnsi(question)
    .replace(/^\?\s*/, "")
    .replace(/\s*\[y\/N\]\s*$/i, "")
    .trim();
  return new Promise<string>((resolve, reject) => {
    const onAbort = (): void => {
      this.cancelAsk();
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    const settle = (fn: () => void): void => {
      signal?.removeEventListener("abort", onAbort);
      fn();
    };
    this.askState = {
      question: plain,
      buf: new TextBuffer(),
      resolve: (v) => settle(() => resolve(v)),
      reject: (err) => settle(() => reject(err)),
    };
    this.mode = "ask";
    this.scheduleRender();
  });
}

/** 当前模态结束后弹出下一张。已 abort 的直接拒绝，不当成用户说了 No。 */
export function pumpAskQueue(this: Composer): void {
  if (this.askBlocked()) return;
  while (this.askQueue.length > 0) {
    const next = this.askQueue.shift();
    if (!next) return;
    next.signal?.removeEventListener("abort", next.onAbort);
    if (next.signal?.aborted) {
      next.reject(askAbortError());
      continue;
    }
    void this.beginAsk(next.question, next.signal).then(next.resolve, (err) => {
      next.reject(err);
      // beginAsk 在弹出前就拒绝时，这一张没有占住模态，继续下一张。
      this.pumpAskQueue();
    });
    return;
  }
  this.pumpSelectQueue();
  this.scheduleRender();
}

/**
 * 选择菜单：↑↓/Enter/Esc，返回 null = 取消。
 * 已有 select 或没有选项：立刻 null。
 * 可见 ask / ask_user，或还有没弹出的审批：先排队，不把 mode 改成 select。
 */
export function choose<T>(
  this: Composer,
  question: string,
  options: SelectOption<T>[],
  initial = 0,
  opts?: SelectPresentOpts,
): Promise<T | null> {
  if (this.select || options.length === 0) return Promise.resolve(null);
  if (this.askState || this.askUserState || this.askQueue.length > 0 || this.selectQueue.length > 0) {
    return new Promise<T | null>((resolve) => {
      this.selectQueue.push(() => {
        void this.beginChoose(question, options, initial, opts).then(resolve);
      });
      this.scheduleRender();
    });
  }
  return this.beginChoose(question, options, initial, opts);
}

/** 真正打开选择菜单。调用方保证此刻没有别的模态。 */
export function beginChoose<T>(
  this: Composer,
  question: string,
  options: SelectOption<T>[],
  initial = 0,
  opts?: SelectPresentOpts,
): Promise<T | null> {
  if (this.select || options.length === 0 || this.askState || this.askUserState) {
    return Promise.resolve(null);
  }
  const all = options as SelectOption<unknown>[];
  const query = opts?.initialQuery?.trim() ?? "";
  const visible = opts?.searchable
    ? opts.onSearch
      ? opts.onSearch(all, query)
      : filterSelectOptions(all, query)
    : all;
  if (visible.length === 0) return Promise.resolve(null);
  const viewport = Math.max(1, Math.min(visible.length, Math.min(10, this.maxFrameRows() - 7)));
  const cursor = Math.min(Math.max(0, Math.trunc(initial)), visible.length - 1);
  return new Promise<T | null>((resolve) => {
    this.select = {
      question,
      options: visible,
      state: reduceSelect(
        { cursor, scroll: 0 },
        { type: "resize", viewportRows: viewport },
        visible.length,
        viewport,
      ),
      viewport,
      resolve: (v) => resolve(v as T | null),
      ...(opts?.searchable
        ? {
            searchable: {
              allOptions: all,
              query,
              onPreview: opts.onPreview,
              onToggleScope: opts.onToggleScope,
              onSearch: opts.onSearch,
              scopeHint: opts.scopeHint,
            },
          }
        : {}),
    };
    this.mode = "select";
    this.scheduleRender();
  });
}


/** 审批都结束之后再打开排队的 select。可见 ask 还在时什么都不做。 */
export function pumpSelectQueue(this: Composer): void {
  if (this.askBlocked() || this.askQueue.length > 0 || this.select) return;
  const start = this.selectQueue.shift();
  if (!start) return;
  start();
}
