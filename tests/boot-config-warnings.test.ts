/**
 * 启动期配置告警改走 boot 日志，不喷到终端。
 *
 * 交互启动与 -p / 非交互共用 bootstrap + sessionStart：max_tokens、lsp、
 * output-style、voice、statusLine、hooks、子代理发现、旧版扁平配置这些
 * 「不阻断会话」的配置告警只写
 * `<NEO_LOG_DIR 或 ~/.neo/logs>/boot/<本地日期>.jsonl`。
 * banner、shell 状态行、项目记忆、会阻断启动的错误仍留在终端。
 * `/agents` 是用户主动查询，发现告警继续打印。
 *
 * 写日志失败不得抛错，也不得把告警回落到 stdout/stderr。
 * boot 目录与轮次日志同一保留期（30 天），按文件 mtime 清理过期 jsonl。
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { logBootDiagnostic, logStartupConfigWarnings } from "../src/bootDiagnostics.ts";
import { dispatchCommand } from "../src/cli/commands.ts";
import type { CommandContext } from "../src/cli/commandContext.ts";
import type { Config } from "../src/config.ts";
import { dayKey, LOG_RETENTION_DAYS } from "../src/turnDiagnostics.ts";
import { captureConsole } from "./helpers.ts";

const INDEX = join(import.meta.dir, "..", "src", "index.ts");
const SANDBOX = realpathSync(mkdtempSync(join(tmpdir(), "neo-boot-cfg-warn-")));

const server = Bun.serve({
  port: 0,
  fetch() {
    const payload =
      `data: ${JSON.stringify({ choices: [{ delta: { content: "pong-marker" } }] })}\n\n` +
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}}\n\n' +
      "data: [DONE]\n\n";
    return new Response(payload, { headers: { "content-type": "text/event-stream" } });
  },
});

const BASE = `http://127.0.0.1:${server.port}/v1`;

afterAll(() => {
  server.stop(true);
  rmSync(SANDBOX, { recursive: true, force: true });
});

function provider(name: string, bad: boolean): Record<string, unknown> {
  return {
    provider_name: name,
    api_type: "openai",
    base_url: BASE,
    api_key: "k",
    default_model_name: "fake-model",
    fast_model_name: "fake-model",
    balanced_model_name: "fake-model",
    deep_reasoning_model_name: "fake-model",
    ...(bad ? { max_tokens: 512000, context_window: 512000 } : { max_tokens: 8192, context_window: 200000 }),
  };
}

const AGENT_MD = (name: string, model: string): string =>
  `---\nname: ${name}\ndescription: 用于启动告警验收\nmodel: ${model}\n---\n\n正文不参与告警。\n`;

function writeModernSettings(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "settings.json"),
    JSON.stringify(
      {
        default_provider: "magpie",
        providers: [provider("magpie", true), provider("ipsa", true)],
        retry: { max_attempts: 1, base_delay_ms: 1, connect_timeout_ms: 2000, stream_idle_timeout_ms: 2000 },
        memory: { enabled: false },
        show_reasoning: false,
        lsp: "bad",
        voice: { backend: { kind: "nope" } },
        statusLine: { type: "widget", command: "true" },
        outputStyle: "NotAStyle",
        hooks: { SessionStart: "nope" },
      },
      null,
      2,
    ),
  );
  const agents = join(dir, ".claude", "agents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, "ai-engineer.md"), AGENT_MD("ai-engineer", "opus"));
  writeFileSync(join(agents, "reviewer.md"), AGENT_MD("reviewer", "sonnet"));
}

function childEnv(home: string, logDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
  for (const key of Object.keys(env)) {
    if (key.startsWith("NEO_")) delete env[key];
  }
  env["NEO_LOG_DIR"] = logDir;
  env["NEO_SESSIONS_DIR"] = join(home, "sessions");
  env["NEO_MAILBOX_DIR"] = join(home, "mailbox");
  env["NEO_MEMORY_DISABLE"] = "1";
  env["NEO_MEMORY_DIR"] = join(home, "memory");
  env["NEO_USER_WIKI_DIR"] = join(home, "wiki");
  env["NEO_MEMORY_JOURNAL_DIR"] = join(home, "journal");
  env["NEO_BASE_URL"] = BASE;
  env["NEO_API_KEY"] = "k";
  env["NEO_MODEL"] = "fake-model";
  return env;
}

async function runCli(
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ out: string; err: string; code: number }> {
  const proc = Bun.spawn([process.execPath, INDEX, ...args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { out, err, code };
}

function readBoot(logDir: string): string {
  const dir = join(logDir, "boot");
  const names = readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
  return names.map((name) => readFileSync(join(dir, name), "utf8")).join("\n");
}

const SPRAY = [
  "max_tokens 配置告警",
  "未知 model/tier",
  "hooks 配置",
  "lsp 段必须是对象",
  "voice.backend.kind",
  "statusLine.type",
  "未知的 outputStyle",
];

describe("启动配置告警只进 boot 日志", () => {
  test("boot 日志按本地日期分文件，并且去掉 ANSI", () => {
    const root = join(SANDBOX, "days");
    const d1 = new Date(2026, 0, 2, 1, 0, 0);
    const d2 = new Date(2026, 0, 3, 23, 30, 0);
    const f1 = logBootDiagnostic(
      { kind: "probe-intent", message: "\x1b[33m彩色告警\x1b[0m" },
      { now: d1, root },
    );
    const f2 = logBootDiagnostic({ kind: "probe-intent", message: "第二天" }, { now: d2, root });
    expect(f1).toBe(join(root, "boot", "2026-01-02.jsonl"));
    expect(f2).toBe(join(root, "boot", "2026-01-03.jsonl"));
    const entry = JSON.parse(readFileSync(f1!, "utf8").trim()) as { message: string };
    expect(entry.message).toBe("彩色告警");
    expect(entry.message).not.toContain("\x1b");
    expect(dayKey(d1)).toBe("2026-01-02");
  });

  test("boot 过期 jsonl 按与轮次日志相同的 30 天保留期清理，当天与未过期文件保留", () => {
    expect(LOG_RETENTION_DAYS).toBe(30);
    const root = join(SANDBOX, "prune");
    const boot = join(root, "boot");
    mkdirSync(boot, { recursive: true });
    const old = join(boot, "2000-01-01.jsonl");
    const rolled = join(boot, "2000-01-02.jsonl.1");
    const recent = join(boot, "recent.jsonl");
    const note = join(boot, "readme.txt");
    writeFileSync(old, "{}\n");
    writeFileSync(rolled, "{}\n");
    writeFileSync(recent, "{}\n");
    writeFileSync(note, "keep\n");
    const ancient = new Date(Date.now() - (LOG_RETENTION_DAYS + 1) * 86_400_000);
    const fresh = new Date(Date.now() - (LOG_RETENTION_DAYS - 1) * 86_400_000);
    utimesSync(old, ancient, ancient);
    utimesSync(rolled, ancient, ancient);
    utimesSync(recent, fresh, fresh);

    const file = logBootDiagnostic({ kind: "probe-intent", message: "today" }, { now: new Date(), root });
    expect(file).toBeTruthy();
    expect(existsSync(old)).toBe(false);
    expect(existsSync(rolled)).toBe(false);
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(note)).toBe(true);
    expect(readFileSync(file!, "utf8")).toContain("today");
  });

  test("没有新配置告警时也清理过期 boot 文件；坏目录不抛", () => {
    const root = join(SANDBOX, "prune-quiet");
    const boot = join(root, "boot");
    mkdirSync(boot, { recursive: true });
    const old = join(boot, "1999-01-01.jsonl");
    writeFileSync(old, "{}\n");
    utimesSync(old, new Date(Date.now() - 40 * 86_400_000), new Date(Date.now() - 40 * 86_400_000));
    logStartupConfigWarnings([], { root });
    expect(existsSync(old)).toBe(false);

    const blocker = join(SANDBOX, "quiet-blocker");
    writeFileSync(blocker, "x");
    expect(() => logStartupConfigWarnings(["不会出现在终端"], { root: join(blocker, "logs") })).not.toThrow();
  });

  test("-p 文本模式不把配置告警打到 stdout/stderr，当天 boot jsonl 可 grep", async () => {
    const id = "print-text";
    const home = join(SANDBOX, id, "home");
    const work = join(SANDBOX, id, "work");
    const logDir = join(SANDBOX, id, "logs");
    mkdirSync(home, { recursive: true });
    writeModernSettings(work);
    const r = await runCli(work, ["-p", "ping", "--auto", "off", "--no-fallback"], childEnv(home, logDir));
    expect(r.code).toBe(0);
    expect(r.out).toContain("pong-marker");
    for (const needle of SPRAY) {
      expect(r.out).not.toContain(needle);
      expect(r.err).not.toContain(needle);
    }
    const logged = readBoot(logDir);
    expect(logged).not.toContain("\x1b");
    expect(readdirSync(join(logDir, "boot")).filter((n) => n.endsWith(".jsonl"))).toEqual([
      `${dayKey(new Date())}.jsonl`,
    ]);
    const lines = logged.trim().split("\n").filter(Boolean);
    const configs = lines.map((line) => JSON.parse(line) as { kind: string; message: string });
    const warnings = configs.filter((e) => e.kind === "config-warning");
    expect(warnings.length).toBeGreaterThanOrEqual(SPRAY.length);
    const messages = warnings.map((e) => e.message).join("\n");
    for (const needle of [...SPRAY, 'provider "magpie"', 'provider "ipsa"', "opus", "sonnet"]) {
      expect(messages).toContain(needle);
    }
  }, 45_000);

  test("-p --output-format json 的 stdout/stderr 也不含这些配置告警", async () => {
    const id = "print-json";
    const home = join(SANDBOX, id, "home");
    const work = join(SANDBOX, id, "work");
    const logDir = join(SANDBOX, id, "logs");
    mkdirSync(home, { recursive: true });
    writeModernSettings(work);
    const r = await runCli(
      work,
      ["-p", "ping", "--auto", "off", "--no-fallback", "--output-format", "json"],
      childEnv(home, logDir),
    );
    expect(r.code).toBe(0);
    expect(r.out).toContain("pong-marker");
    for (const needle of SPRAY) {
      expect(r.out).not.toContain(needle);
      expect(r.err).not.toContain(needle);
    }
    expect(readBoot(logDir)).toContain("max_tokens 配置告警");
  }, 45_000);

  test("写 boot 日志失败不抛、不回落到终端", async () => {
    const id = "log-fail";
    const home = join(SANDBOX, id, "home");
    const work = join(SANDBOX, id, "work");
    const blocker = join(SANDBOX, id, "not-a-dir");
    mkdirSync(home, { recursive: true });
    writeFileSync(blocker, "x");
    writeModernSettings(work);
    const r = await runCli(
      work,
      ["-p", "ping", "--auto", "off", "--no-fallback"],
      childEnv(home, join(blocker, "logs")),
    );
    expect(r.code).toBe(0);
    expect(r.out).toContain("pong-marker");
    for (const needle of SPRAY) {
      expect(r.out).not.toContain(needle);
      expect(r.err).not.toContain(needle);
    }
  }, 45_000);

  test("旧版扁平配置告警同样只进日志", async () => {
    const id = "legacy";
    const home = join(SANDBOX, id, "home");
    const work = join(SANDBOX, id, "work");
    const logDir = join(SANDBOX, id, "logs");
    mkdirSync(work, { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(work, "settings.json"),
      JSON.stringify({
        OpenAI: BASE,
        "api-key": "k",
        model_name: "fake-model",
        memory: { enabled: false },
        show_reasoning: false,
        retry: { max_attempts: 1, base_delay_ms: 1, connect_timeout_ms: 2000, stream_idle_timeout_ms: 2000 },
      }),
    );
    const r = await runCli(work, ["-p", "ping", "--auto", "off", "--no-fallback"], childEnv(home, logDir));
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("检测到旧版扁平配置");
    expect(r.out).not.toContain("新格式见 settings.example.json");
    expect(r.err).not.toContain("检测到旧版扁平配置");
    const logged = readBoot(logDir);
    expect(logged).toContain("检测到旧版扁平配置");
    expect(logged).toContain("新格式见 settings.example.json");
  }, 45_000);

  test("/agents 主动查询仍打印子代理发现告警", async () => {
    const home = join(SANDBOX, "agents-cmd", "home");
    const cwd = join(SANDBOX, "agents-cmd", "work");
    mkdirSync(join(cwd, ".claude", "agents"), { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(join(cwd, ".claude", "agents", "ai-engineer.md"), AGENT_MD("ai-engineer", "opus"));
    const prevHome = process.env["HOME"];
    const prevProfile = process.env["USERPROFILE"];
    process.env["HOME"] = home;
    process.env["USERPROFILE"] = home;
    try {
      const cap = captureConsole({ stdoutIsTTY: true });
      const ctx = {
        cfg: { cwd, safeMode: false, agentsStore: join(home, ".neo", "agents"), providers: [] } as unknown as Config,
        ui: cap.ui,
        shutdown: () => {},
        mailbox: null,
        checkpoints: null,
      } as CommandContext;
      await dispatchCommand("/agents", ctx);
      const text = cap.out();
      expect(text).toContain("未知 model/tier");
      expect(text).toContain("opus");
      expect(text).toContain("ai-engineer");
    } finally {
      if (prevHome === undefined) delete process.env["HOME"];
      else process.env["HOME"] = prevHome;
      if (prevProfile === undefined) delete process.env["USERPROFILE"];
      else process.env["USERPROFILE"] = prevProfile;
    }
  });
});
