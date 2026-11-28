/**
 * precompact-96.test.ts — issue #96 后台预压缩。
 *
 * 覆盖：
 *  - 越过预压缩点 → 后台生成摘要，**历史不动**（预压缩只生成，不改历史）。
 *  - 到阈值 → 直接换上预备摘要，不再同步请求压缩器（不卡轮次）。
 *  - 历史被改写（/clear、覆盖段内容被改）→ 预备摘要作废，退回同步压缩。
 *  - PreCompact 拒绝（#64）→ 历史原样保留，预备摘要一并作废。
 *  - 开关关闭（compact_background=false）→ 不预压缩，行为与从前一致。
 *  - 预压缩花掉的 token 计入累计（/cost 口径）。
 *  - 端到端：send() 里越过预压缩点时，主轮次照常跑完。
 *
 * 运行：bun test tests/precompact-96.test.ts
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdirSync, writeFileSync } from "node:fs";

import { Agent, type AgentIO } from "../src/agent.ts";
import { type Config } from "../src/config.ts";
import { resolvePrepareRatio } from "../src/config/types.ts";
import { parseHooksConfig } from "../src/hooks/index.ts";
import { estimateTokens, type Message, type StreamResult } from "../src/llm.ts";

/* ------------------------------------------------------------------ */
/* 脚手架                                                              */
/* ------------------------------------------------------------------ */

const SANDBOX = join(tmpdir(), `neo-precompact-96-${Date.now()}`);
mkdirSync(SANDBOX, { recursive: true });

function makeCfg(over: Partial<Config> = {}): Config {
  const provider = {
    name: "p1",
    type: "openai" as const,
    baseUrl: "http://localhost:0",
    apiKey: "k",
    models: {
      default: "m-default",
      deep_reasoning: "m-deep",
      balanced: "m-bal",
      fast: "m-fast",
    },
    maxTokens: 100,
    temperature: 0.3,
    contextWindow: 10_000,
  };
  const cfg = {
    providerName: "p1",
    providerType: "openai",
    apiKey: "k",
    baseUrl: "http://localhost:0",
    modelTier: "default",
    model: "m-default",
    providers: [provider],
    routes: {
      default: { provider: "p1", model: null, fallbackAllowed: true },
      deep_reasoning: { provider: "p1", model: null, fallbackAllowed: true },
      balanced: { provider: "p1", model: null, fallbackAllowed: true },
      fast: { provider: "p1", model: null, fallbackAllowed: true },
    },
    classifierModel: "x",
    classifierProvider: "p1",
    legacyFormat: false,
    maxTokens: 100,
    temperature: 0.3,
    contextWindow: 10_000,
    globalDefaults: { maxTokens: 100, temperature: 0.3, contextWindow: 10_000 },
    compactThreshold: 0.75,
    // issue #96：预压缩默认开，比例 0.6。
    compactBackground: true,
    compactPrepareRatio: 0.6,
    maxToolIterations: 80,
    toolOutputLimit: 30_000,
    theme: "matrix",
    showReasoning: false,
    cwd: SANDBOX,
    settingsPath: null,
    skillsStore: join(SANDBOX, "skills"),
    memory: {
      enabled: false,
      userLevelDir: join(SANDBOX, "mem"),
      userWikiDir: join(SANDBOX, "wiki"),
      journalDir: join(SANDBOX, "journal"),
      autoRecall: { enabled: false, maxTokens: 900, projectPages: 2, userLevelPages: 1 },
      autoCapture: {
        enabled: false,
        mode: "off" as const,
        modelTier: "fast",
        maxOpsPerTurn: 2,
        maxPagesPerSession: 8,
        minConfidence: 0.65,
        minInferredConfidence: 0.75,
        journalRetentionDays: 7,
        flushTimeoutMs: 3000,
      },
      quiet: true,
    },
  } as unknown as Config;
  return { ...cfg, ...over };
}

function spyConsole(over: Partial<AgentIO> = {}): AgentIO {
  const base: AgentIO = {
    line(): void {},
    blank(): void {},
    info(): void {},
    warn(): void {},
    error(): void {},
    toolHeader(): void {},
    toolResult(): void {},
    indent(body: string, prefix = "│ "): string {
      return body
        .split("\n")
        .map((l) => prefix + l)
        .join("\n");
    },
    startSpinner(): void {},
    updateSpinner(): void {},
    stopSpinner(): void {},
    beginStream(): void {},
    writeStream(): void {},
    endStream(): void {},
    ensureStreamClosed(): void {},
    async confirm(): Promise<boolean> {
      return true;
    },
    width: 100,
  };
  return Object.assign(base, over) as AgentIO;
}

/** 压缩器请求的判据：system 提示是「你是压缩器」。 */
function isSummarizer(messages: Message[]): boolean {
  const sys = messages[0];
  return (
    sys?.role === "system" &&
    typeof sys.content === "string" &&
    sys.content.includes("你是压缩器")
  );
}

/** 脚本化假 chatStream：记录每次调用，并区分「压缩器请求」与「主请求」。 */
function fakeStream(steps: Array<(cfg: Config, messages: Message[]) => Partial<StreamResult>>) {
  const calls: Message[][] = [];
  const signals: (AbortSignal | undefined)[] = [];
  let i = 0;
  const fn = (
    cfg: Config,
    messages: Message[],
    _tools: unknown,
    _handlers: unknown,
    signal?: AbortSignal,
  ): Promise<StreamResult> => {
    calls.push(messages.map((m) => ({ ...m })));
    signals.push(signal);
    const step = steps[i];
    if (!step) throw new Error(`fake chatStream: 脚本耗尽（第 ${i + 1} 次调用）`);
    i++;
    return Promise.resolve({
      content: "",
      reasoning: "",
      toolCalls: [],
      finishReason: "stop",
      usage: null,
      raw: null,
      ...step(cfg, messages),
    } as StreamResult);
  };
  return {
    calls,
    signals,
    fn,
    summarizerCalls: () => calls.filter(isSummarizer).length,
    mainCalls: () => calls.filter((m) => !isSummarizer(m)).length,
  };
}

/** 让后台的微任务队列跑完（假流是立即 resolve 的）。 */
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/** 一段够长的对话（user/assistant 交替 → 切点能落在 user 上）。 */
function longConvo(pairs: number, size = 400): Message[] {
  const out: Message[] = [];
  for (let i = 0; i < pairs; i++) {
    out.push({ role: "user", content: `u${i} ${"x".repeat(size)}` });
    out.push({ role: "assistant", content: `a${i} ${"y".repeat(size)}` });
  }
  return out;
}

/** 往历史里塞消息，直到使用率越过 lo。 */
function fillToUsage(agent: Agent, lo: number): number {
  let i = 0;
  for (;;) {
    const u = estimateTokens(agent.messages, agent.toolSpecsFor()) / agent.opt.cfg.contextWindow;
    if (u >= lo || i > 400) return u;
    agent.messages.push({ role: "user", content: `f${i} ${"z".repeat(400)}` });
    agent.messages.push({ role: "assistant", content: `g${i} ${"w".repeat(400)}` });
    i++;
  }
}

function makeAgent(cfg: Config, fn: unknown, hooks?: unknown): Agent {
  return new Agent({
    cfg,
    console: spyConsole(),
    mode: "auto-all",
    systemPrompt: "sys",
    chatStream: fn as never,
    ...(hooks ? { hooks: hooks as never } : {}),
  });
}

/* ------------------------------------------------------------------ */
/* 用例                                                                */
/* ------------------------------------------------------------------ */

describe("#96 后台预压缩", () => {
  test("越过预压缩点：后台生成摘要，历史一个字节都不动", async () => {
    const { fn, summarizerCalls } = fakeStream([() => ({ content: "预备摘要" })]);
    const agent = makeAgent(makeCfg(), fn);
    agent.messages.push(...longConvo(8));
    const before = JSON.stringify(agent.messages);

    expect(agent.maybePrepareCompaction(0.65)).toBe(true);
    expect(agent.precompactor.active).toBe(true);
    // 预压缩只生成摘要，不改历史。
    expect(JSON.stringify(agent.messages)).toBe(before);

    await tick();
    expect(summarizerCalls()).toBe(1);
    expect(agent.precompactor.ready).toBe(true);
  });

  test("到阈值：直接换上预备摘要，不再同步请求压缩器", async () => {
    const { fn, summarizerCalls } = fakeStream([() => ({ content: "预备摘要" })]);
    const agent = makeAgent(makeCfg(), fn);
    agent.messages.push(...longConvo(8));

    agent.maybePrepareCompaction(0.65);
    await tick();
    expect(summarizerCalls()).toBe(1);

    await agent.compactNow();
    // 没有第二次压缩器请求 —— 这一步没有等模型。
    expect(summarizerCalls()).toBe(1);
    expect(agent.messages[1]!.content).toContain("预备摘要");
    expect(agent.lastCompact).not.toBeNull();
    // 预备摘要取用后即作废，不留后手。
    expect(agent.precompactor.active).toBe(false);
  });

  test("历史被 /clear 改写：预备摘要作废，退回同步压缩", async () => {
    const { fn, summarizerCalls } = fakeStream([
      () => ({ content: "预备摘要" }),
      () => ({ content: "同步摘要" }),
    ]);
    const agent = makeAgent(makeCfg(), fn);
    agent.messages.push(...longConvo(8));

    agent.maybePrepareCompaction(0.65);
    await tick();
    expect(summarizerCalls()).toBe(1);

    agent.reset();
    agent.messages.push(...longConvo(8));
    await agent.compactNow();

    // 旧摘要没被用上：压缩器被调了两次，第二次是同步压缩。
    expect(summarizerCalls()).toBe(2);
    expect(agent.messages[1]!.content).toContain("同步摘要");
    expect(agent.messages[1]!.content).not.toContain("预备摘要");
  });

  test("覆盖段内容被就地改写：预备摘要作废（引用没变也不行）", async () => {
    const { fn, summarizerCalls } = fakeStream([
      () => ({ content: "预备摘要" }),
      () => ({ content: "同步摘要" }),
    ]);
    const agent = makeAgent(makeCfg(), fn);
    agent.messages.push(...longConvo(8));

    agent.maybePrepareCompaction(0.65);
    await tick();
    expect(summarizerCalls()).toBe(1);

    // 就地改写覆盖段里的一条消息（引用不变，内容变了）。
    agent.messages[1]!.content = "被改过的历史";
    await agent.compactNow();

    expect(summarizerCalls()).toBe(2);
    expect(agent.messages[1]!.content).toContain("同步摘要");
  });

  test("PreCompact 拒绝：历史原样保留，预备摘要一并作废", async () => {
    const script = join(SANDBOX, "block-precompact.sh");
    writeFileSync(script, "#!/bin/sh\ncat >/dev/null\nprintf 'nope'\nexit 2\n", { mode: 0o755 });
    const hooks = parseHooksConfig({ enabled: true, PreCompact: [{ command: script }] });
    const { fn, summarizerCalls } = fakeStream([() => ({ content: "预备摘要" })]);
    const agent = makeAgent(makeCfg(), fn, hooks);
    agent.messages.push(...longConvo(8));

    agent.maybePrepareCompaction(0.65);
    await tick();
    expect(summarizerCalls()).toBe(1);

    const before = JSON.stringify(agent.messages);
    await expect(agent.compactNow()).rejects.toThrow("nope");
    // 历史原样保留（#64 语义不变）。
    expect(JSON.stringify(agent.messages)).toBe(before);
    // 预备摘要作废：不留「下次偷偷换上」的后手。
    expect(agent.precompactor.active).toBe(false);
  });

  test("开关关闭：不预压缩，压缩行为与从前一致", async () => {
    const { fn, summarizerCalls } = fakeStream([() => ({ content: "同步摘要" })]);
    const agent = makeAgent(makeCfg({ compactBackground: false }), fn);
    agent.messages.push(...longConvo(8));

    expect(agent.maybePrepareCompaction(0.65)).toBe(false);
    expect(summarizerCalls()).toBe(0);

    await agent.compactNow();
    expect(summarizerCalls()).toBe(1);
    expect(agent.messages[1]!.content).toContain("同步摘要");
  });

  test("已经越过压缩阈值：不预压缩（马上同步压缩，没必要再花一次摘要）", async () => {
    const { fn, summarizerCalls } = fakeStream([]);
    const agent = makeAgent(makeCfg(), fn);
    agent.messages.push(...longConvo(8));
    expect(agent.maybePrepareCompaction(0.8)).toBe(false);
    expect(summarizerCalls()).toBe(0);
  });

  test("预压缩花掉的 token 计入累计（/cost 口径）", async () => {
    const { fn } = fakeStream([
      () => ({
        content: "预备摘要",
        usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
      }),
    ]);
    const agent = makeAgent(makeCfg(), fn);
    agent.messages.push(...longConvo(8));
    agent.maybePrepareCompaction(0.65);
    await tick();
    expect(agent.totalPrompt).toBe(120);
    expect(agent.totalCompletion).toBe(30);
  });

  test("端到端：send() 越过预压缩点时主轮次照常跑完", async () => {
    const { fn, summarizerCalls, mainCalls } = fakeStream([
      () => ({ content: "预备摘要" }),
      () => ({ content: "回答" }),
    ]);
    const agent = makeAgent(makeCfg({ compactThreshold: 0.9 }), fn);
    const usage = fillToUsage(agent, 0.62);
    expect(usage).toBeGreaterThan(0.6);
    expect(usage).toBeLessThan(0.9);

    const stats = await agent.send("继续");
    expect(stats.finishReason).toBe("stop");
    // 后台摘要已发起，主请求也没被压缩卡住。
    expect(summarizerCalls()).toBe(1);
    expect(mainCalls()).toBe(1);
  });

  test("配置夹紧：预压缩比例必须低于压缩阈值", () => {
    expect(resolvePrepareRatio(0.6, 0.75)).toBe(0.6);
    // 写反了（≥ 阈值）→ 夹回阈值之下。
    expect(resolvePrepareRatio(0.9, 0.75)).toBe(0.7);
    // 太低 → 夹到 0.1（预压缩不该几乎每轮都启动）。
    expect(resolvePrepareRatio(0.01, 0.75)).toBe(0.1);
  });

  test("后台生成失败：退位后可重试（且失败后留重试间隔）", async () => {
    const { fn, summarizerCalls } = fakeStream([
      () => {
        throw new Error("provider 挂了");
      },
      () => ({ content: "预备摘要" }),
    ]);
    const agent = makeAgent(makeCfg(), fn);
    agent.messages.push(...longConvo(8));

    expect(agent.maybePrepareCompaction(0.65)).toBe(true);
    await tick();
    expect(summarizerCalls()).toBe(1);
    // 失败后退位：不是「一次失败就永远不再预压缩」。
    expect(agent.precompactor.active).toBe(false);

    // 使用率没怎么长 → 不重试（provider 挂掉时不会每个迭代重试一次）。
    expect(agent.maybePrepareCompaction(0.66)).toBe(false);
    expect(summarizerCalls()).toBe(1);

    // 上下文又长出 5% → 才重启预压缩。
    expect(agent.maybePrepareCompaction(0.72)).toBe(true);
    await tick();
    expect(summarizerCalls()).toBe(2);
    expect(agent.precompactor.ready).toBe(true);
  });

  test("作废预压缩：在途的后台请求被掐掉（不白花 token）", async () => {
    const { fn, signals } = fakeStream([() => ({ content: "预备摘要" })]);
    const agent = makeAgent(makeCfg(), fn);
    agent.messages.push(...longConvo(8));

    agent.maybePrepareCompaction(0.65);
    await tick();
    const sig = signals[0];
    expect(sig?.aborted).toBe(false);

    agent.precompactor.clear();
    expect(sig?.aborted).toBe(true);
  });

  test("覆盖段的工具参数被就地改掉：预备摘要作废", async () => {
    const { fn, summarizerCalls } = fakeStream([
      () => ({ content: "预备摘要" }),
      () => ({ content: "同步摘要" }),
    ]);
    const agent = makeAgent(makeCfg(), fn);
    agent.messages.push(
      { role: "user", content: "u0" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "call_1",
            type: "function" as const,
            function: { name: "read_file", arguments: '{"path":"a.ts"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_1", name: "read_file", content: "file body" },
      ...longConvo(6),
    );

    agent.maybePrepareCompaction(0.65);
    await tick();
    expect(summarizerCalls()).toBe(1);

    // 就地改工具参数（消息引用不变，内容变了）。
    agent.messages[2]!.tool_calls![0]!.function.arguments = '{"path":"b.ts"}';
    await agent.compactNow();

    expect(summarizerCalls()).toBe(2);
    expect(agent.messages[1]!.content).toContain("同步摘要");
  });
});
