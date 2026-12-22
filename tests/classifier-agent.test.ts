import { expect, test } from "bun:test";
import { Agent } from "../src/agent.ts";
import { Classifier } from "../src/classifier/index.ts";
import type { Config } from "../src/config.ts";
import { captureConsole } from "./helpers.ts";

function setup() {
  const route = { provider: "fake", model: null, fallbackAllowed: true };
  const limits = { contextWindow: 100_000, maxTokens: 1024, temperature: 0 };
  const cfg = {
    ...limits, globalDefaults: limits, cwd: import.meta.dir,
    modelTier: "default", model: "base", providerName: "fake", providerType: "openai",
    providers: [{ name: "fake", type: "openai", baseUrl: "http://localhost:0",
      models: { default: "base", deep_reasoning: "deep", balanced: "bal", fast: "fast" } }],
    routes: { default: route, deep_reasoning: route, balanced: route, fast: route },
    maxToolIterations: 3, compactThreshold: 0.8, toolOutputLimit: 30_000,
  } as Config;
  const classifier = new Classifier(cfg);
  const calls: Parameters<Classifier["classify"]>[] = [];
  classifier.classify = async (...args) => {
    calls.push(args);
    return { tier: "deep_reasoning", source: "rule", reason: "test" };
  };
  const sent: string[] = [];
  const agent = new Agent({
    cfg, classifier, console: captureConsole({ stdoutIsTTY: false }).ui,
    mode: "auto-all", systemPrompt: "system",
    pollBackground: () => ["后台通知"],
    chatStream: async (current) => {
      sent.push(current.model);
      return { content: "ok", reasoning: "", toolCalls: [], finishReason: "stop", usage: null, raw: null };
    },
  });
  return { agent, cfg, classifier, calls, sent };
}

test("分类中取消，迟到的判定不切档、不写历史、不调用主模型", async () => {
  const { agent, cfg, classifier, sent } = setup();
  const history = agent.messages.slice();
  const started = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  classifier.classify = async (...args) => {
    started.resolve(args[4]!.signal!);
    await release.promise;
    return { tier: "deep_reasoning", source: "rule", reason: "late" };
  };
  const pending = agent.send("取消我");
  const signal = await started.promise;
  agent.cancel();
  release.resolve();
  const stats = await pending;
  expect(signal.aborted).toBe(true);
  expect(stats.aborted).toBe(true);
  expect(stats.tierSwitch).toBeNull();
  expect(cfg.model).toBe("base");
  expect(sent).toEqual([]);
  expect(agent.messages).toEqual(history);
});

test("手选档位仅跳过当轮，previous 跳过自动注入并按 Unicode 限长，清空后不泄漏", async () => {
  const { agent, calls, sent } = setup();
  await agent.send("🧪".repeat(500), { skipClassification: true });
  await agent.send("再解释一下");
  expect(sent).toEqual(["base", "deep"]);
  expect(calls).toHaveLength(1);
  expect(calls[0]![4]?.previous).toBe("🧪".repeat(240));
  agent.reset();
  await agent.send("清空后");
  expect(calls[1]![4]?.previous).toBeUndefined();
});

test("同一用户边界只判一次，纯自动轮和后续轮都不作为 previous", async () => {
  const { agent, calls, sent } = setup();
  await agent.submitUserPrompt("用户问题");
  await agent.send("用户问题");
  await agent.send("drive 续跑");
  agent.endUserTurn();
  const auto = agent.beginUserTurn();
  auto.result = { blocked: false, context: "", continue: false, reason: "" };
  auto.stopContinued = true;
  await agent.send("系统注入");
  agent.endUserTurn();
  await agent.send("下一问");
  expect(sent).toEqual(["deep", "deep", "deep", "deep"]);
  expect(calls.map(([text]) => text)).toEqual(["用户问题", "下一问"]);
  expect(calls[1]![4]?.previous).toBe("用户问题");
});

test("来源不明的历史、图片消息与后台通知不当作真人纯文本", async () => {
  const { agent, calls } = setup();
  agent.messages.push({ role: "user", content: "旧会话中的注入" });
  await agent.send({ text: "看图", images: ["data:image/png;base64,AA=="] });
  await agent.send("再看一下");
  expect(calls.map(([text]) => text)).toEqual(["看图", "再看一下"]);
  expect(calls.map((args) => args[4]?.previous)).toEqual([undefined, undefined]);
});
