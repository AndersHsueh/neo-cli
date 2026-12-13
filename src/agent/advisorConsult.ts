/**
 * 顾问咨询核心（issue #162）：快照 → 裁剪 → 顾问 system → 无工具 LLM 请求 → 文本。
 *
 * 失败/超时/空回答返回固定文案，不抛死、不用主模型代答。
 */
import type { Config } from "../config.ts";
import {
  ADVISOR_EMPTY,
  ADVISOR_OVERFLOW,
  ADVISOR_TIMEOUT,
  ADVISOR_TIMEOUT_MS,
  ADVISOR_UNAVAILABLE,
} from "../config/advisor.ts";
import type { AdvisorConfig } from "../config/types.ts";
import { applyTier } from "../config.ts";
import { isRecallMessage } from "../memory/port.ts";
import type { Message, StreamResult, Usage } from "../llm.ts";
import { advisorSystemPrompt } from "../prompt/advisor.ts";

export interface AdvisorConsultInput {
  /** 主会话 messages 活引用；内部会浅拷贝并滤 recall。 */
  messages: readonly Message[];
  /** 主 cfg；内部浅拷贝后按顾问绑定改路由。 */
  mainCfg: Config;
  advisor: AdvisorConfig;
  /** 默认 ADVISOR_TIMEOUT_MS。 */
  timeoutMs?: number;
  signal?: AbortSignal;
  streamFn: (
    cfg: Config,
    messages: Message[],
    tools: [],
    handlers?: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<StreamResult>;
}

export interface AdvisorConsultResult {
  text: string;
  usage: Usage | null;
  ok: boolean;
}

/** 头 + 尾裁剪：保留顾问 system、首条真实用户、最近消息。 */
export function trimAdvisorTranscript(
  messages: Message[],
  maxMessages = 80,
): Message[] {
  if (messages.length <= maxMessages) return messages;
  const head = messages.slice(0, 2);
  const tail = messages.slice(-(maxMessages - head.length - 1));
  const marker: Message = {
    role: "user",
    content: "[…中间对话已省略…]",
  };
  return [...head, marker, ...tail];
}

/** 按顾问绑定浅拷贝一份 cfg（不污染主路由）。 */
export function advisorCfgOf(mainCfg: Config, advisor: AdvisorConfig): Config {
  const cfg: Config = {
    ...mainCfg,
    providers: mainCfg.providers,
    routes: { ...mainCfg.routes },
  };
  if (advisor.provider && advisor.model) {
    const p = cfg.providers.find((x) => x.name === advisor.provider);
    if (p) {
      cfg.providerName = p.name;
      cfg.providerType = p.type;
      cfg.apiKey = p.apiKey;
      cfg.baseUrl = p.baseUrl;
      cfg.model = advisor.model;
      cfg.maxTokens = p.maxTokens ?? cfg.globalDefaults.maxTokens;
      cfg.temperature = p.temperature ?? cfg.globalDefaults.temperature;
      cfg.contextWindow = p.contextWindow ?? cfg.globalDefaults.contextWindow;
    } else {
      cfg.model = advisor.model;
    }
    return cfg;
  }
  const tier = advisor.tier ?? "deep_reasoning";
  applyTier(cfg, tier);
  return cfg;
}

export async function advisorConsult(input: AdvisorConsultInput): Promise<AdvisorConsultResult> {
  const timeoutMs = input.timeoutMs ?? input.advisor.timeoutMs ?? ADVISOR_TIMEOUT_MS;
  const snapshot = input.messages
    .filter((m) => !isRecallMessage(m))
    .map((m) => ({ ...m }));
  const trimmed = trimAdvisorTranscript(snapshot);
  const advisorCfg = advisorCfgOf(input.mainCfg, input.advisor);
  const msgs: Message[] = [
    { role: "system", content: advisorSystemPrompt() },
    ...trimmed.filter((m) => m.role !== "system"),
  ];

  const ctrl = new AbortController();
  const onParentAbort = () => ctrl.abort();
  input.signal?.addEventListener("abort", onParentAbort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);

  const timeoutPromise = new Promise<never>((_, reject) => {
    const onAbort = () => {
      reject(new Error(timedOut ? "advisor timeout" : "advisor aborted"));
    };
    if (ctrl.signal.aborted) onAbort();
    else ctrl.signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    const res = await Promise.race([
      input.streamFn(advisorCfg, msgs, [], {}, ctrl.signal),
      timeoutPromise,
    ]);
    const answer = (res.content ?? "").trim();
    if (answer === "") return { text: ADVISOR_EMPTY, usage: res.usage, ok: false };
    return { text: answer, usage: res.usage, ok: true };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (timedOut || /timeout|aborted|AbortError/i.test(msg)) {
      if (input.signal?.aborted && !timedOut) {
        return { text: ADVISOR_UNAVAILABLE, usage: null, ok: false };
      }
      return { text: ADVISOR_TIMEOUT, usage: null, ok: false };
    }
    if (/context|overflow|too large|token/i.test(msg)) {
      return { text: ADVISOR_OVERFLOW, usage: null, ok: false };
    }
    return { text: ADVISOR_UNAVAILABLE, usage: null, ok: false };
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onParentAbort);
  }
}
