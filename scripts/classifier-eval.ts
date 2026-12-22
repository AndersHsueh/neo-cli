/** bun run scripts/classifier-eval.ts [--stress|--final|--unseen] [--errors]。不访问网络，评测集与参考样例独立。 */
import { RuleClassifier, SmartClassifier, type ClassifyContext, type TierClassifier } from "../src/classifier/index.ts";
import { TIER_ORDER } from "../src/classifier/types.ts";
import type { ModelTier } from "../src/config.ts";
import unseen from "../tests/fixtures/classifier-unseen.json";
import final from "../tests/fixtures/classifier-final.json";
import stress from "../tests/fixtures/classifier-stress.json";
import development from "../tests/fixtures/classifier-eval.json";

export async function evaluate(classifier: TierClassifier, cases = development) {
  const matrix = TIER_ORDER.map(() => TIER_ORDER.map(() => 0));
  const errors: string[] = [];
  const times: number[] = [];
  for (const row of cases as {input: string; tier: ModelTier; previous?: string; currentTier?: ModelTier}[]) {
    const ctx: ClassifyContext = {
      userInput: row.input, previous: row.previous, currentTier: row.currentTier ?? "default",
      contextUsage: 0.1, consecutiveToolFailures: 0, tierAvailable: () => true,
    };
    const start = performance.now();
    const actual = (await classifier.classify(ctx)).tier;
    times.push(performance.now() - start);
    matrix[TIER_ORDER.indexOf(row.tier)]![TIER_ORDER.indexOf(actual)]!++;
    if (row.tier !== actual) errors.push(`${row.tier} got ${actual}: ${row.input.slice(0, 100)}`);
  }
  const f1 = matrix.map((row, i) => 2 * row[i]! /
    (row.reduce((a, b) => a + b, 0) + matrix.reduce((a, b) => a + b[i]!, 0)));
  const cold = times[0]!;
  times.sort((a, b) => a - b);
  return { correct: cases.length - errors.length, total: cases.length, matrix,
    macroF1: f1.reduce((a, b) => a + b, 0) / f1.length, cold, p95: times[Math.ceil(times.length * 0.95) - 1]!, errors };
}

if (import.meta.main) {
  const sets = { "--stress": stress, "--final": final, "--unseen": unseen };
  const cases = Object.entries(sets).find(([flag]) => process.argv.includes(flag))?.[1] ?? development;
  console.log("行是真值，列是预测", TIER_ORDER);
  for (const classifier of [new RuleClassifier(), new SmartClassifier()]) {
    const {errors, ...metrics} = await evaluate(classifier, cases);
    console.log(classifier.name, metrics);
    if (process.argv.includes("--errors")) console.log(errors);
  }
  let calls = 0;
  await evaluate(new SmartClassifier({ name: "counter", explicit: false, async classify(ctx) {
    calls++;
    return { tier: ctx.currentTier, source: "llm", reason: "仅统计调用" };
  }}), cases);
  console.log("hybrid 复核次数（模拟）", calls, "/", cases.length);
}
