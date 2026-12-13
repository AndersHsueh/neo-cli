/**
 * Agent 上的顾问运行时状态与咨询入口（issue #162）。
 * 从 loop.ts 拆出，避免撑破行数上限。
 */
import type { Config } from "../config.ts";
import {
  ADVISOR_DISABLED,
  advisorWeakWarning,
  ensureAdvisorBinding,
} from "../config/advisor.ts";
import type { AdvisorConfig } from "../config/types.ts";
import type { Message, StreamResult, Usage } from "../llm.ts";
import { advisorConsult } from "./advisorConsult.ts";

export interface AdvisorRuntimeState extends AdvisorConfig {
  consultCount: number;
  weakWarned?: boolean;
}

export function initialAdvisorState(seed?: AdvisorConfig | null): AdvisorRuntimeState {
  const base = ensureAdvisorBinding(seed ?? { enabled: false });
  return {
    ...base,
    consultCount: 0,
    weakWarned: false,
  };
}

export function mergeAdvisorState(
  prev: AdvisorRuntimeState,
  next: AdvisorConfig,
): AdvisorRuntimeState {
  const bound = ensureAdvisorBinding(next);
  return {
    ...bound,
    consultCount: prev.consultCount,
    weakWarned: prev.weakWarned,
  };
}

export type AdvisorHostBag = {
  messages: Message[];
  opt: { cfg: Config };
  advisorState: AdvisorRuntimeState;
  streamFn: (
    cfg: Config,
    messages: Message[],
    tools: [],
    handlers?: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<StreamResult>;
  recordUsage: (usage: Usage) => void;
  abort: AbortController | null;
  consoleWarnOnce?: (msg: string) => void;
};

export async function runAdvisorConsult(host: AdvisorHostBag): Promise<string> {
  const st = host.advisorState;
  if (!st.enabled) return ADVISOR_DISABLED;
  const warn = advisorWeakWarning(host.opt.cfg.modelTier, st);
  if (warn && !st.weakWarned) {
    st.weakWarned = true;
    host.consoleWarnOnce?.(warn);
  }
  const r = await advisorConsult({
    messages: host.messages,
    mainCfg: host.opt.cfg,
    advisor: st,
    signal: host.abort?.signal,
    streamFn: host.streamFn,
  });
  if (r.usage) host.recordUsage(r.usage);
  st.consultCount += 1;
  return r.text;
}

type AdvisorAgent = {
  messages: Message[];
  opt: { cfg: Config; console: { warn(msg: string): void } };
  advisorState: AdvisorRuntimeState;
  streamFn: AdvisorHostBag["streamFn"];
  recordUsage: (usage: Usage) => void;
  abort: AbortController | null;
};

export function setAdvisorStateFn(this: { advisorState: AdvisorRuntimeState }, next: AdvisorConfig): void {
  this.advisorState = mergeAdvisorState(this.advisorState, next);
}

export async function consultAdvisorFn(this: AdvisorAgent): Promise<string> {
  return runAdvisorConsult({
    messages: this.messages,
    opt: this.opt,
    advisorState: this.advisorState,
    streamFn: (cfg, messages, tools, handlers, signal) => this.streamFn(cfg, messages, tools, handlers, signal),
    recordUsage: (u) => this.recordUsage(u),
    abort: this.abort,
    consoleWarnOnce: (msg) => this.opt.console.warn(msg),
  });
}

