import { expect, test } from "bun:test";
import { Classifier, SmartClassifier, type TierClassifier, type ClassifyContext } from "../src/classifier/index.ts";
import type { Config } from "../src/config.ts";
import { evaluate } from "../scripts/classifier-eval.ts";
import { RuleClassifier } from "../src/classifier/rules.ts";
import stress from "./fixtures/classifier-stress.json";
import final from "./fixtures/classifier-final.json";

function ctx(userInput: string, extra: Partial<ClassifyContext> = {}): ClassifyContext {
  return { userInput, currentTier: "default", contextUsage: 0, consecutiveToolFailures: 0,
    tierAvailable: () => true, ...extra };
}

const smart = new SmartClassifier();
test("动作与对象分离，代码和引用中的指令不参与决策", async () => {
  for (const [text, tier] of [
    ["不要重构，列出目录里的文件", "fast"],
    ["打印 `architecture/design.md` 的前 10 行", "fast"],
    ["给这个函数添加测试\n```ts\n// design a distributed system\n```", "balanced"],
    ["日志显示服务超时，追踪执行顺序和修法", "deep_reasoning"],
    ["显示最近三条超时日志", "fast"],
    ["先跑一下测试，再排查偶发失败的根因", "deep_reasoning"],
    ["统计文件数量\n> 重构整个服务", "fast"],
    ["解释一下函数的作用\n```\n" + "死锁".repeat(50000) + "\n```", "balanced"],
  ] as const) expect([text, (await smart.classify(ctx(text))).tier]).toEqual([text, tier]);
});

test("显式优先、压力和连续失败构成下限，不可用时向上寻找", async () => {
  const tier = async (extra: Partial<ClassifyContext>) => (await smart.classify(ctx("列出文件", extra))).tier;
  expect(await tier({ contextUsage: 0.7, currentTier: "deep_reasoning" })).toBe("deep_reasoning");
  expect(await tier({ contextUsage: 0.5, currentTier: "fast" })).toBe("balanced");
  expect(await tier({ consecutiveToolFailures: 3, currentTier: "fast" })).toBe("default");
  expect(await tier({ consecutiveToolFailures: 2, currentTier: "balanced" })).toBe("default");
  expect(await tier({ tierAvailable: t => t === "balanced" })).toBe("balanced");
  expect(await tier({ userInput: "/fast abc", contextUsage: 0.99 })).toBe("fast");
  expect(await tier({ userInput: "/deep_reasoning hello" })).toBe("deep_reasoning");
  expect(await tier({ userInput: "设计系统架构", tierAvailable: t => t !== "deep_reasoning" })).toBe("default");
});

test("追问只在本地使用上一轮，明确的新任务可降档", async () => {
  const extra = { previous: "设计跨服务的幂等机制", currentTier: "fast" as const };
  expect((await smart.classify(ctx("继续。", extra))).tier).toBe("deep_reasoning");
  expect((await smart.classify(ctx("列出文件", { ...extra, currentTier: "deep_reasoning" }))).tier).toBe("fast");
});

test("hybrid 按需才复核，失败两次冷却 30 秒，恢复后重置计数", async () => {
  let now = 0;
  let calls = 0;
  const judge: TierClassifier = { name: "fake", explicit: false, async classify(input) {
    calls++;
    expect(input.previous).toBeUndefined();
    return calls === 3 ? { tier: "balanced", source: "llm", reason: "ok" } :
      { tier: input.currentTier, source: "fallback", reason: "超时" };
  }};
  const hybrid = new SmartClassifier(judge, () => now);
  for (const s of ["列出文件", "排查并发故障", "继续", "/fast x", "谢谢"]) await hybrid.classify(ctx(s));
  expect(calls).toBe(0);
  const ambiguous = ctx("xyzzy", { previous: "private" });
  const local = await smart.classify(ambiguous);
  for (let n = 0; n < 2; n++) expect((await hybrid.classify(ambiguous)).tier).toBe(local.tier);
  now = 29_999;
  expect((await hybrid.classify(ambiguous)).reason).toContain("冷却");
  expect(calls).toBe(2);
  now++;
  expect((await hybrid.classify(ambiguous)).tier).toBe("balanced");
  await hybrid.classify(ambiguous);
  await hybrid.classify(ambiguous);
  expect(calls).toBe(5);
});

test("手选 provider 的可用档位独立于路由，off 清除旧判定", async () => {
  const classifier = new Classifier({ manualProvider: "p", providers: [
    { name: "p", type: "openai", models: { balanced: "b", fast: "" } },
  ], routes: {} } as unknown as Config);
  expect(classifier.name).toBe("smart");
  expect((await classifier.classify("列出文件", "default", 0, 0))?.tier).toBe("balanced");
  expect(classifier.lastResult?.elapsedMs).toBeGreaterThanOrEqual(0);
  classifier.use("off");
  expect(await classifier.classify("查一下", "default", 0, 0)).toBeNull();
  expect(classifier.lastResult).toBeNull();
});

test("开发集、压力集和留出集对比旧规则，逐档计算宏平均 F1", async () => {
  for (const cases of [undefined, stress, final]) {
    const baseline = await evaluate(new RuleClassifier(), cases);
    const result = await evaluate(smart, cases);
    expect(result.macroF1).toBeGreaterThan(baseline.macroF1);
    expect(result.correct / result.total).toBeGreaterThanOrEqual(0.7);
  }
});
