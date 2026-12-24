/**
 * issue #181：/new = /clear。
 */
import { describe, expect, test, afterAll } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Agent } from "../src/agent.ts";
import { dispatchCommand, wireCommands, implementedCommandNames } from "../src/cli/commands.ts";
import type { CommandContext } from "../src/cli/commands.ts";
import type { Config } from "../src/config.ts";
import type { AgentIO } from "../src/agent.ts";
import { captureConsole } from "./helpers.ts";
import { COMMANDS } from "../src/input/commands.ts";

const SANDBOX = join(tmpdir(), `neo-clear-new-181-${Date.now()}`);
mkdirSync(SANDBOX, { recursive: true });
afterAll(() => rmSync(SANDBOX, { recursive: true, force: true }));

function makeCfg(): Config {
  return {
    providerName: "p1",
    providerType: "openai",
    apiKey: "k",
    baseUrl: "http://localhost:0",
    modelTier: "default",
    model: "m-default",
    providers: [],
    routes: {},
    classifierModel: "x",
    classifierProvider: "p1",
    legacyFormat: false,
    maxTokens: 100,
    temperature: 0.3,
    contextWindow: 100_000,
    globalDefaults: { maxTokens: 100, temperature: 0.3, contextWindow: 100_000 },
    compactThreshold: 0.8,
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
      autoRecall: { enabled: false, maxTokens: 900, projectPages: 2, userPages: 1 },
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
}

function silentIO(): AgentIO {
  return {
    line(): void {},
    blank(): void {},
    info(): void {},
    warn(): void {},
    error(): void {},
    toolHeader(): void {},
    toolResult(): void {},
    indent(body: string, prefix = "│ "): string {
      return body.split("\n").map((l) => prefix + l).join("\n");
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
}

describe("#181 /new = /clear", () => {
  test("补全表与实现都登记 new", () => {
    expect(COMMANDS.some((c) => c.name === "new")).toBe(true);
    wireCommands();
    expect(implementedCommandNames()).toContain("new");
  });

  test("/new 清空上下文并打印与 /clear 相同提示", async () => {
    const cfg = makeCfg();
    const cap = captureConsole();
    const agent = new Agent({
      cfg,
      console: silentIO(),
      mode: "auto-edit",
      systemPrompt: "sys",
    });
    agent.messages.push(
      { role: "user", content: "hi" },
      { role: "assistant", content: "yo" },
    );
    const ctx = {
      agent,
      ui: cap.ui,
      cfg,
      memory: {} as CommandContext["memory"],
      classifier: {} as CommandContext["classifier"],
      meta: { id: "t", path: "", createdAt: "", updatedAt: "", model: "m", cwd: SANDBOX, turns: 1 },
      shutdown: async () => {},
      selectDeps: { router: { on: () => () => {} }, isTTY: false },
      mailbox: null,
      checkpoints: null,
    } as unknown as CommandContext;
    await dispatchCommand("/new", ctx);
    expect(cap.out()).toContain("上下文已清空。");
    expect(agent.messages.filter((m) => m.role !== "system").length).toBe(0);
  });
});
