import { instruction, predict } from "./intent.ts";
import { explicitTier } from "./rules.ts";
import { TIER_ORDER, tierRank, type ClassifyContext, type ClassifyResult, type TierClassifier } from "./types.ts";

const continuation = /^(?:好[的吧]?[, ]*)?(?:继续|接着|然后呢|下一步|照做|按.{0,12}(?:做|来|执行)|就这样|就这个|再试一次|还有呢|展开说说|go on|do the same.{0,30}|go ahead|continue|do it|proceed|try again|what next|keep going)[吧呢啊.!?,。 ]*$/;

// 失败和压力是下限，不能在命中一条低档规则后反而降档。
function floor(ctx: ClassifyContext): number {
  const current = tierRank(ctx.currentTier);
  const failure = ctx.consecutiveToolFailures >= 2 ?
    current + (ctx.consecutiveToolFailures >= 3 ? 2 : 1) : 0;
  const pressure = ctx.contextUsage >= 0.7 ? 3 : ctx.contextUsage >= 0.5 ? Math.max(1, current) : 0;
  return Math.min(TIER_ORDER.length - 1, Math.max(failure, pressure));
}

export class SmartClassifier implements TierClassifier {
  readonly name: "smart" | "hybrid";
  readonly explicit = false;
  private failures = 0;
  private retryAt = 0;

  constructor(private readonly reviewer?: TierClassifier, private readonly now = () => performance.now()) {
    this.name = reviewer ? "hybrid" : "smart";
  }

  async classify(ctx: ClassifyContext): Promise<ClassifyResult> {
    const override = explicitTier(ctx.userInput);
    if (override) return { tier: override, source: "override", reason: "用户显式指定档位" };
    const minimum = floor(ctx);
    const text = instruction(ctx.userInput);
    // 用户暂停或没有给出任务时不额外发请求。
    const idle = /^(?:你好|谢谢|多谢|好的|明白了|算了|先等等|先暂停|hi|hello|thanks|thank you|never mind|stop)(?:$|[,.!。 ]{1,3}$)|先搁着|先放一放|先不做|后面再说/.test(text);
    const follow = continuation.test(text);
    const local = predict(follow && ctx.previous ? instruction(ctx.previous) : text);
    let tier = local.tier === "default" ? ctx.currentTier : local.tier;
    let reason = local.reason;
    let source: ClassifyResult["source"] = "local";
    if (idle) {
      reason = "没有新任务，维持当前档";
      tier = ctx.currentTier;
    } else if (follow) {
      // 追问不重新付费，也不因上一轮只有很短的“继续”而降档。
      if (!ctx.previous || tierRank(tier) < tierRank(ctx.currentTier)) tier = ctx.currentTier;
      reason = ctx.previous ? "延续上一轮任务，保留较高档位" : "追问缺少前文，维持当前档";
    } else if (this.reviewer && local.uncertain && text && !ctx.signal?.aborted &&
        TIER_ORDER.slice(minimum).filter(ctx.tierAvailable).length > 1) {
      if (this.now() < this.retryAt) {
        reason += "，分类模型冷却中";
      } else {
        const result = await this.reviewer.classify({ ...ctx, previous: undefined,
          tierAvailable: t => tierRank(t) >= minimum && ctx.tierAvailable(t) });
        if (result.source === "llm") {
          this.failures = 0;
          tier = result.tier;
          source = "llm";
          reason += "，复核采用 " + result.reason;
        } else if (!ctx.signal?.aborted) {
          reason += "，保留本地判定：" + result.reason;
          if (++this.failures >= 2) this.retryAt = this.now() + 30_000;
        }
      }
    }

    if (minimum > 0) {
      reason += `，失败 ${ctx.consecutiveToolFailures} 次、上下文 ${Math.round(ctx.contextUsage * 100)}%，下限 ${TIER_ORDER[minimum]}`;
    }
    const target = Math.max(minimum, tierRank(tier));
    const available = TIER_ORDER.slice(target).find(ctx.tierAvailable);
    if (!available) return { tier: ctx.currentTier, source: "fallback", reason: reason + "，目标及更高档均不可用" };
    if (available !== TIER_ORDER[target]) reason += "，目标不可用，向上选择";
    return { tier: available, reason, source };
  }
}
