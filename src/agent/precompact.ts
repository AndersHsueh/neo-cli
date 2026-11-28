/**
 * issue #96：后台预压缩（Compaction Without the Wait）。
 *
 * 竞品口径（OpenCode v2.3.1）：会话接近压缩阈值时**提前在后台**把摘要生成好，
 * 真正到阈值时直接换上 —— 当前轮次不用停下来等模型。
 *
 * 三条硬约束：
 *  - 预压缩阶段**只生成摘要，不动历史**。历史被替换的时刻仍然是压缩那一刻，
 *    所以 PreCompact hook（#64）的拒绝语义原样保留：拒绝 = 不压缩。
 *  - 摘要覆盖的是历史的一段**前缀**。历史被改写（/rewind、/clear、别的压缩、
 *    定点压缩）后，那段前缀不再是同一条消息 → 旧摘要作废，退回同步压缩。
 *  - 开关关闭（compact_background=false）时行为与 v0.5.1 完全一致。
 *
 * 本模块只管「摘要从哪来、还能不能用」；压缩的落地在 loop.ts 的 compactNow。
 */
import { estimateTokens, type Message } from "../llm.ts";
import { isRecallMessage } from "../memory/port.ts";
import { DEFAULT_COMPACT_PREPARE_RATIO } from "../config/types.ts";
import { planCompaction, type CompactionPlan } from "./compact.ts";
import type { Agent } from "./loop.ts";

/** 预压缩触发比例的缺省值（与配置层同源）。 */
export const DEFAULT_PREPARE_RATIO = DEFAULT_COMPACT_PREPARE_RATIO;

/**
 * 后台预压缩失败后的重试间隔（上下文使用率）。
 *
 * 失败一次就再也不重试 → provider 挂掉时会每个迭代重试一次，白花请求；
 * 完全不等就重试 → 一次失败让整个会话失去预压缩能力。
 * 折中：上下文又长出 5% 窗口之后才重启预压缩（那时本来也需要一份新的摘要）。
 */
export const PREPACT_RETRY_MARGIN = 0.05;

/** 一份备好的摘要 + 它覆盖的历史片段。 */
export interface PreparedSummary {
  /** 摘要覆盖的对话消息（引用，顺序 = 历史顺序）。 */
  covered: Message[];
  /** 覆盖段之前原样保留的消息（整体压缩恒为空）。 */
  kept: Message[];
  /** 覆盖段之后保留原文的消息（取用时的当前尾巴，可能比生成时更长）。 */
  tail: Message[];
  /** 摘要正文。 */
  summary: string;
}

/** 对话消息（去掉召回临时消息）—— 与 planCompaction 同口径。 */
export function convoOf(messages: Message[]): Message[] {
  return messages.slice(1).filter((m) => !isRecallMessage(m));
}

/** 前缀是否仍是**同一条消息**（按引用比对，不看内容）。 */
function samePrefix(a: Message[], b: Message[]): boolean {
  if (a.length < b.length) return false;
  for (let i = 0; i < b.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * 覆盖段的内容指纹（按引用比对之外再加一道）。
 *
 * 引用相同不代表内容没变 —— 有人就地改了消息内容，摘要就与历史对不上了。
 * 指纹覆盖 role、正文长度与 tool_calls 条数：够用且便宜（不走 JSON 序列化）。
 */
function fingerprintOf(ms: Message[]): string {
  let h = 2166136261;
  const eat = (s: string): void => {
    for (let i = 0; i < s.length; i++) {
      h = (h ^ s.charCodeAt(i)) * 16777619;
    }
  };
  for (const m of ms) {
    eat(m.role);
    eat(typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""));
    eat(String(m.tool_calls?.length ?? 0));
    // 工具名与参数也要算进去：改了参数就等于改了历史，摘要与它对不上。
    for (const tc of m.tool_calls ?? []) {
      eat(tc.function.name);
      eat(tc.function.arguments);
    }
    h = (h ^ 0x9e) * 16777619;
  }
  return String(h >>> 0);
}

/**
 * 后台预压缩器。挂在 Agent 上，一个会话一份。
 *
 * 生命周期：start（后台生成）→ take（到阈值时取用；历史对不上就作废）→ clear。
 */
export class Precompactor {
  /** 被摘要覆盖的对话消息；null = 当前没有预压缩。 */
  private covered: Message[] | null = null;
  /** 覆盖段之前原样保留的消息。 */
  private kept: Message[] = [];
  /** 覆盖段的内容指纹（取用时复核：引用没变但内容被改过也要作废）。 */
  private coveredHash = "";
  /** 已生成的摘要；null = 还在生成或已失败。 */
  private summary: string | null = null;
  /** 失败原因（诊断用）。 */
  private failure: string | null = null;
  /** 后台请求句柄。 */
  private pending: Promise<void> | null = null;
  /**
   * 本次预压缩的控制器。独立于 agent.abort：作废时要能立刻掐掉**在途**的后台请求
   * （它的摘要已经没人要了，继续跑就是白花 token）。
   */
  private controller: AbortController | null = null;
  /**
   * 上一次后台生成失败时的使用率。用来给重试留间隔：失败后只有在上下文
   * 又长出 {@link PREPACT_RETRY_MARGIN} 之后才重启预压缩 —— 否则 provider 挂掉时
   * 会每个迭代重试一次，白花请求。
   */
  private failedUsage = Number.NEGATIVE_INFINITY;
  /**
   * 代际号。作废/重启时 +1：后台请求返回时若代际已变，结果直接丢弃 ——
   * 否则「被作废的预压缩」会在稍后把摘要塞回一个已经不一样的历史上。
   */
  private epoch = 0;

  /** 当前是否已有预压缩在进行或已完成（未取用）。 */
  get active(): boolean {
    return this.covered !== null;
  }

  /** 摘要是否已经备好。 */
  get ready(): boolean {
    return this.summary !== null;
  }

  /** 最近一次失败原因（null = 没有失败过）。 */
  get lastFailure(): string | null {
    return this.failure;
  }

  /**
   * 开始一次后台预压缩。已有准备在进行则不重复启动（省 token）。
   *
   * `usage` 是当前上下文使用率：失败后要靠它判断「值不值得再试一次」。
   *
   * 返回 true = 已启动（后台请求已发起）。
   */
  start(agent: Agent, usage: number): boolean {
    if (this.active) return false;
    // 失败后的重试要留间隔：上下文没怎么长就不重试（provider 挂掉时不会每轮重试）。
    if (usage < this.failedUsage + PREPACT_RETRY_MARGIN) return false;
    let plan: CompactionPlan;
    try {
      plan = planCompaction(agent.messages);
    } catch {
      // 对话太短 / 找不到安全切点：没有可预压缩的内容，不启动。
      return false;
    }
    if (plan.head.length === 0) return false;

    this.epoch += 1;
    const myEpoch = this.epoch;
    this.covered = plan.head;
    this.kept = plan.kept;
    this.coveredHash = fingerprintOf(plan.head);
    this.summary = null;
    this.failure = null;
    // 本次预压缩一个独立控制器：作废时能立刻掐掉在途请求。
    const controller = new AbortController();
    this.controller = controller;
    const agentSignal = agent.abort?.signal;
    if (agentSignal) {
      // 用户中断（Esc）要连带掐掉后台摘要请求，别让它白跑。
      if (agentSignal.aborted) controller.abort();
      else agentSignal.addEventListener("abort", () => controller.abort(), { once: true });
    }
    this.pending = this.generate(agent, plan, controller.signal, myEpoch, usage);
    return true;
  }

  /**
   * 取用备好的摘要。
   *
   * 历史对不上（被 /rewind、/clear、别的压缩改写过）→ 作废并返回 null，
   * 调用方退回同步压缩。摘要还没生成完 → 等它（这段等待与同步压缩要等的是同一件事）。
   */
  async take(agent: Agent): Promise<PreparedSummary | null> {
    const covered = this.covered;
    if (!covered) return null;
    const pending = this.pending;
    if (pending) {
      try {
        await pending;
      } catch {
        /* generate 内部已兜底，这里不重复处理 */
      }
    }
    const summary = this.summary;
    if (!summary) {
      // 后台生成失败（空摘要 / 请求报错 / 被中断）→ 退回同步压缩。
      this.clear();
      return null;
    }

    const kept = this.kept;
    const convo = convoOf(agent.messages);
    const start = kept.length;
    // 1) 原样保留段与覆盖段都必须是**同一条消息**：历史被改写过的旧摘要不能用。
    if (!samePrefix(convo, kept) || !samePrefix(convo.slice(start), covered)) {
      this.clear();
      return null;
    }
    // 1b) 引用没变但内容被就地改过 → 同样作废（摘要与历史已经不是一回事）。
    if (fingerprintOf(covered) !== this.coveredHash) {
      this.clear();
      return null;
    }
    // 2) 切点必须仍然安全：紧跟覆盖段的第一条不能是 tool 结果 ——
    //    那说明它的 assistant(tool_calls) 还在覆盖段里，会被摘要孤儿化。
    const boundary = convo[start + covered.length];
    if (boundary?.role === "tool") {
      this.clear();
      return null;
    }

    const tail = convo.slice(start + covered.length);
    this.clear();
    return { covered, kept, tail, summary };
  }

  /** 作废当前预压缩（历史被改写 / 已用掉 / 用户拒绝了压缩）。 */
  clear(): void {
    this.epoch += 1;
    // 在途的后台请求一并掐掉：它的摘要已经没人要了，继续跑就是白花 token。
    this.controller?.abort();
    this.controller = null;
    this.covered = null;
    this.kept = [];
    this.coveredHash = "";
    this.summary = null;
    this.pending = null;
    // failure 故意保留：它是最近一次失败的诊断线索（lastFailure）。
  }

  /**
   * 失败后退位：清掉「已占用」的状态，让下一次迭代能重新启动预压缩。
   *
   * 不退位的话 active 一直为真 → maybePrepareCompaction 永远不再启动新的预压缩，
   * 一次失败就等于这个会话再也预压缩不了（没有重试）。
   * failure 与 failedUsage 保留（诊断 + 重试间隔），epoch 不动（本次请求已结束）。
   */
  private disarm(usage: number): void {
    this.controller?.abort();
    this.controller = null;
    this.covered = null;
    this.kept = [];
    this.coveredHash = "";
    this.summary = null;
    this.pending = null;
    this.failedUsage = usage;
  }

  /**
   * 后台生成摘要。
   *
   * 与 compactNow 的同步路径用同一个压缩器提示词与预算口径，区别只有「不等它」。
   * usage 照记（#59）：预压缩花掉的 token 也是真花掉的，/cost 必须算进去。
   */
  private async generate(
    agent: Agent,
    plan: CompactionPlan,
    signal: AbortSignal | undefined,
    myEpoch: number,
    usage: number,
  ): Promise<void> {
    const cfg = agent.opt.cfg;
    const budget = Math.min(12_000, Math.floor(cfg.contextWindow * 0.2));
    try {
      const res = await agent.streamFn(
        { ...cfg, maxTokens: budget, temperature: 0.2 },
        [
          { role: "system", content: "你是压缩器，只输出结构化摘要。" },
          { role: "user", content: plan.prompt },
        ],
        [],
        {},
        signal,
      );
      if (res.usage) agent.recordUsage(res.usage);
      // 代际已变：这次结果作废（历史已经不一样了）。
      if (myEpoch !== this.epoch) return;
      const text = (res.content ?? "").trim();
      if (!text) {
        this.failure = "压缩器返回了空摘要";
        this.disarm(usage);
        return;
      }
      this.summary = text;
      this.failedUsage = Number.NEGATIVE_INFINITY;
    } catch (e) {
      if (myEpoch !== this.epoch) return;
      this.failure = e instanceof Error ? e.message : String(e);
      this.disarm(usage);
    }
  }
}

/** 覆盖段之前的原样保留段 + 覆盖段 + 尾巴，凑成一份可落地的压缩计划。 */
export function preparedPlan(prepared: PreparedSummary, messages: Message[]): CompactionPlan {
  return {
    head: prepared.covered,
    kept: prepared.kept,
    tail: prepared.tail,
    prompt: "",
    convoTokens: estimateTokens(convoOf(messages)),
  };
}
