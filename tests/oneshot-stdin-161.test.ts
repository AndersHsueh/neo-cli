/**
 * issue #161：`-p`（切片 1）与位置参数（切片 2）路径把管道 stdin 并入显式提示词。
 *
 * 红测先写：切片 1 覆盖 Boris 验收 1–9、11；切片 2 覆盖位置参数 + 管道。
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, openSync, closeSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  STDIN_MAX_BYTES,
  STDIN_READING_HINT,
  appendStdinBlock,
  readStdinLimited,
  stdinHasContent,
} from "../src/cli/stdinInput.ts";
import { createSession, saveSession } from "../src/session.ts";

const INDEX = join(import.meta.dir, "..", "src", "index.ts");
const SANDBOX = realpathSync(mkdtempSync(join(tmpdir(), "neo-oneshot-stdin-161-")));
const sessionsDir = join(SANDBOX, "sessions");
let seq = 0;

const ANSWER =
  'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n' +
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":11,"completion_tokens":2,"total_tokens":13}}\n\n' +
  "data: [DONE]\n\n";

type Req = { messages: Array<{ role: string; content: unknown }> };
let requests: Req[] = [];

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.endsWith("/models")) {
      return Response.json({ object: "list", data: [{ id: "fake-model" }] });
    }
    if (url.pathname.endsWith("/chat/completions")) {
      const body = (await req.json()) as Req;
      requests.push(body);
      return new Response(ANSWER, { headers: { "content-type": "text/event-stream" } });
    }
    return new Response("not found", { status: 404 });
  },
});
const BASE = `http://127.0.0.1:${server.port}/v1`;

afterAll(() => {
  server.stop(true);
  rmSync(SANDBOX, { recursive: true, force: true });
});

beforeEach(() => {
  requests = [];
});

function writeSettings(dir: string): void {
  writeFileSync(
    join(dir, "settings.json"),
    JSON.stringify(
      {
        default_provider: "fake",
        default_model_tier: "default",
        classifier_provider: "fake",
        classifier_model_name: "fake-model",
        providers: [
          {
            provider_name: "fake",
            provider_type: "openai",
            base_url: BASE,
            api_key: "test",
            default_model_name: "fake-model",
            deep_reasoning_model_name: "fake-model",
            balanced_model_name: "fake-model",
            fast_model_name: "fake-model",
            max_tokens: 64,
            temperature: 0,
            context_window: 100_000,
          },
        ],
        retry: {
          max_attempts: 1,
          base_delay_ms: 1,
          connect_timeout_ms: 2_000,
          stream_idle_timeout_ms: 2_000,
        },
        memory: { enabled: false },
      },
      null,
      2,
    ),
    "utf8",
  );
}

function project(): string {
  const dir = join(SANDBOX, `p${seq++}`);
  mkdirSync(dir, { recursive: true });
  writeSettings(dir);
  return dir;
}

function lastUserText(): string {
  const last = requests.at(-1);
  expect(last).toBeDefined();
  const users = (last!.messages ?? []).filter((m) => m.role === "user");
  expect(users.length).toBeGreaterThan(0);
  const content = users.at(-1)!.content;
  if (typeof content === "string") return content;
  return JSON.stringify(content);
}

async function run(
  dir: string,
  args: string[],
  opts: { stdin?: string | Uint8Array | "ignore"; env?: Record<string, string> } = {},
): Promise<{ out: string; err: string; code: number }> {
  const proc = Bun.spawn(["bun", INDEX, ...args], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
    stdin: opts.stdin === "ignore" ? "ignore" : "pipe",
    env: {
      ...process.env,
      NEO_SESSIONS_DIR: sessionsDir,
      NEO_MEMORY_DISABLE: "1",
      ...(opts.env ?? {}),
    },
  });
  if (opts.stdin !== undefined && opts.stdin !== "ignore") {
    const w = proc.stdin;
    if (w) {
      w.write(opts.stdin);
      await w.end();
    }
  } else if (opts.stdin === undefined) {
    proc.stdin?.end();
  }
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { out, err, code: code ?? 1 };
}

describe("#161 纯函数 stdinInput", () => {
  test("appendStdinBlock 格式", () => {
    expect(appendStdinBlock("summarize", "MARK_A")).toBe(
      "summarize\n\n<stdin>\nMARK_A\n</stdin>",
    );
  });

  test("stdinHasContent：空与纯空白为 false", () => {
    expect(stdinHasContent("")).toBe(false);
    expect(stdinHasContent("   \n\t  ")).toBe(false);
    expect(stdinHasContent("x")).toBe(true);
  });

  test("readStdinLimited：正常 / NUL / 超限", async () => {
    const ok = await readStdinLimited(
      (async function* () {
        yield Buffer.from("hello");
      })(),
    );
    expect(ok).toEqual({ ok: true, text: "hello", bytes: 5 });

    const nul = await readStdinLimited(
      (async function* () {
        yield Buffer.from([0x61, 0x00, 0x62]);
      })(),
    );
    expect(nul.ok).toBe(false);
    if (!nul.ok) expect(nul.reason).toBe("nul");

    const big = await readStdinLimited(
      (async function* () {
        yield Buffer.alloc(10, 0x61);
        yield Buffer.alloc(5, 0x61);
      })(),
      12,
    );
    expect(big.ok).toBe(false);
    if (!big.ok) expect(big.reason).toBe("too_large");
  });
});

describe("#161 验收 1/2/4/5/8：-p 管道与 -p -", () => {
  test("1: -p summarize + 管道 → user 含 <stdin> 块", async () => {
    const dir = project();
    const r = await run(dir, ["-p", "summarize", "-y"], { stdin: "MARK_A\n" });
    expect(r.code).toBe(0);
    expect(r.err).toContain(STDIN_READING_HINT);
    expect(lastUserText()).toBe("summarize\n\n<stdin>\nMARK_A\n\n</stdin>");
  }, 30_000);

  test("2a: -p - + 管道 → user 就是管道内容（不做斜杠/@）", async () => {
    const dir = project();
    const r = await run(dir, ["-p", "-", "-y"], { stdin: "raw body\n@secret.txt\n/drive x" });
    expect(r.code).toBe(0);
    expect(lastUserText()).toBe("raw body\n@secret.txt\n/drive x");
  }, 30_000);

  test("2b: -p - 空 stdin → 退出 2，「-p 需要提供内容」", async () => {
    const dir = project();
    const r = await run(dir, ["-p", "-", "-y"], { stdin: "" });
    expect(r.code).toBe(2);
    expect(r.err).toContain("-p 需要提供内容");
    expect(requests.length).toBe(0);
  }, 30_000);

  test("4a: 空管道 → 请求体仍是原提示词", async () => {
    const dir = project();
    const r = await run(dir, ["-p", "summarize", "-y"], { stdin: "" });
    expect(r.code).toBe(0);
    expect(lastUserText()).toBe("summarize");
  }, 30_000);

  test("4b: 纯空白 → 不追加", async () => {
    const dir = project();
    const r = await run(dir, ["-p", "summarize", "-y"], { stdin: "  \n\t\n" });
    expect(r.code).toBe(0);
    expect(lastUserText()).toBe("summarize");
  }, 30_000);

  test("5: stdin 里 @文件 与首行 /路径 不展开、不斜杠拒绝", async () => {
    const dir = project();
    writeFileSync(join(dir, "secret.txt"), "SHOULD_NOT_INLINE");
    const r = await run(dir, ["-p", "look", "-y"], {
      stdin: "@secret.txt\n/drive boom",
    });
    expect(r.code).toBe(0);
    const text = lastUserText();
    expect(text).toContain("<stdin>");
    expect(text).toContain("@secret.txt");
    expect(text).toContain("/drive boom");
    expect(text).not.toContain("SHOULD_NOT_INLINE");
  }, 30_000);

  test("8: neo -p（无参数）+ 管道保持退出 2", async () => {
    const dir = project();
    const r = await run(dir, ["-p"], { stdin: "ignored\n" });
    expect(r.code).toBe(2);
    expect(r.err).toContain("-p 需要提供内容");
    expect(requests.length).toBe(0);
  }, 30_000);
});

describe("#161 验收 3：--resume", () => {
  test("3: -p + --resume + 管道 → 历史在前，新一轮含 <stdin>", async () => {
    const dir = project();
    mkdirSync(sessionsDir, { recursive: true });
    const prev = process.env.NEO_SESSIONS_DIR;
    process.env.NEO_SESSIONS_DIR = sessionsDir;
    try {
      const meta = createSession("fake-model", dir).meta;
      saveSession(
        [
          { role: "user", content: "old prompt" },
          { role: "assistant", content: "old reply" },
        ],
        meta,
      );
      const r = await run(dir, ["--resume", meta.id, "-p", "new", "-y"], {
        stdin: "PIPE_RESUME\n",
      });
      expect(r.code).toBe(0);
      const text = lastUserText();
      expect(text).toContain("new");
      expect(text).toContain("<stdin>");
      expect(text).toContain("PIPE_RESUME");
      const msgs = requests.at(-1)!.messages.map((m) => m.content);
      expect(msgs).toContain("old prompt");
    } finally {
      if (prev === undefined) delete process.env.NEO_SESSIONS_DIR;
      else process.env.NEO_SESSIONS_DIR = prev;
    }
  }, 30_000);

  test("3b: -p + --continue + 管道 → 历史在前，新一轮含 <stdin>", async () => {
    const dir = project();
    mkdirSync(sessionsDir, { recursive: true });
    const prev = process.env.NEO_SESSIONS_DIR;
    process.env.NEO_SESSIONS_DIR = sessionsDir;
    try {
      const meta = createSession("fake-model", dir).meta;
      saveSession(
        [
          { role: "user", content: "old continue prompt" },
          { role: "assistant", content: "old continue reply" },
        ],
        meta,
      );
      const r = await run(dir, ["--continue", "-p", "new", "-y"], {
        stdin: "PIPE_CONTINUE\n",
      });
      expect(r.code).toBe(0);
      const text = lastUserText();
      expect(text).toContain("new");
      expect(text).toContain("<stdin>");
      expect(text).toContain("PIPE_CONTINUE");
      const msgs = requests.at(-1)!.messages.map((m) => m.content);
      expect(msgs).toContain("old continue prompt");
    } finally {
      if (prev === undefined) delete process.env.NEO_SESSIONS_DIR;
      else process.env.NEO_SESSIONS_DIR = prev;
    }
  }, 30_000);

  test("3c: -p + --resume --fork + 管道 → 历史在前，新一轮含 <stdin>", async () => {
    const dir = project();
    mkdirSync(sessionsDir, { recursive: true });
    const prev = process.env.NEO_SESSIONS_DIR;
    process.env.NEO_SESSIONS_DIR = sessionsDir;
    try {
      const meta = createSession("fake-model", dir).meta;
      saveSession(
        [
          { role: "user", content: "old fork prompt" },
          { role: "assistant", content: "old fork reply" },
        ],
        meta,
      );
      const r = await run(dir, ["--resume", meta.id, "--fork", "-p", "new", "-y"], {
        stdin: "PIPE_FORK\n",
      });
      expect(r.code).toBe(0);
      const text = lastUserText();
      expect(text).toContain("new");
      expect(text).toContain("<stdin>");
      expect(text).toContain("PIPE_FORK");
      const msgs = requests.at(-1)!.messages.map((m) => m.content);
      expect(msgs).toContain("old fork prompt");
    } finally {
      if (prev === undefined) delete process.env.NEO_SESSIONS_DIR;
      else process.env.NEO_SESSIONS_DIR = prev;
    }
  }, 30_000);
});

describe("#161 验收 6：超限 / NUL / stream-json", () => {
  test("6a: 含 NUL → 退出 2、不发请求", async () => {
    const dir = project();
    const r = await run(dir, ["-p", "x", "-y"], { stdin: Buffer.from([0x41, 0x00, 0x42]) });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/NUL/);
    expect(requests.length).toBe(0);
  }, 30_000);

  test("6b: 超过 10 MiB → 退出 2、不发请求", async () => {
    const dir = project();
    const proc = Bun.spawn(["bun", INDEX, "-p", "x", "-y"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      stdin: "pipe",
      env: { ...process.env, NEO_SESSIONS_DIR: sessionsDir, NEO_MEMORY_DISABLE: "1" },
    });
    const chunk = Buffer.alloc(1024 * 1024, 0x61);
    for (let i = 0; i < 10; i++) proc.stdin!.write(chunk);
    proc.stdin!.write(Buffer.alloc(1, 0x61));
    await proc.stdin!.end();
    const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    expect(code).toBe(2);
    expect(err).toContain(String(STDIN_MAX_BYTES));
    expect(requests.length).toBe(0);
  }, 60_000);

  test("6c: stream-json NUL → usage_error，无悬空 init", async () => {
    const dir = project();
    const proc = Bun.spawn(
      ["bun", INDEX, "-p", "x", "-y", "--output-format", "stream-json"],
      {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
        stdin: "pipe",
        env: { ...process.env, NEO_SESSIONS_DIR: sessionsDir, NEO_MEMORY_DISABLE: "1" },
      },
    );
    proc.stdin!.write(Buffer.from([0x00]));
    await proc.stdin!.end();
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code).toBe(2);
    expect(requests.length).toBe(0);
    const lines = out.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(lines.length).toBe(2);
    expect(lines[0].type).toBe("error");
    expect(lines[0].data.code).toBe("usage_error");
    expect(lines[1].type).toBe("result");
    expect(lines[1].data.status).toBe("usage_error");
    expect(lines.some((e: { type: string }) => e.type === "init")).toBe(false);
    expect(err).toMatch(/NUL/);
  }, 30_000);
});

describe("#161 验收 7：永不关闭 FIFO + SIGTERM → 143", () => {
  test("7: stderr 有提示，SIGTERM 退 143", async () => {
    const dir = project();
    const fifo = join(dir, "hang.fifo");
    execFileSync("mkfifo", ["-m", "0600", fifo]);
    // O_RDWR 打开 FIFO，避免无人写端时 open 阻塞。
    const fifoFd = openSync(fifo, "r+");
    const proc = Bun.spawn(["bun", INDEX, "-p", "x", "-y"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      stdin: fifoFd,
      env: { ...process.env, NEO_SESSIONS_DIR: sessionsDir, NEO_MEMORY_DISABLE: "1" },
    });
    let err = "";
    const errReader = (async () => {
      const reader = proc.stderr.getReader();
      const dec = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        err += dec.decode(value);
        if (err.includes(STDIN_READING_HINT)) break;
      }
    })();
    await Promise.race([errReader, Bun.sleep(5_000)]);
    expect(err).toContain(STDIN_READING_HINT);
    try {
      proc.kill("SIGTERM");
      const code = await proc.exited;
      expect(code).toBe(143);
      expect(requests.length).toBe(0);
    } finally {
      try { closeSync(fifoFd); } catch { /* ignore */ }
    }
  }, 30_000);
});

describe("#161 验收 9：--drive 每轮同一份 stdin", () => {
  test("9: 追加进 prompt 后每轮 send 都带同一 <stdin> 块", async () => {
    const dir = project();
    const counter = join(dir, "rounds");
    const check = "n=$(cat '" + counter + "' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '" + counter + "'; [ \"$n\" -ge 2 ]";
    const r = await run(
      dir,
      ["-p", "goal", "--drive", check, "--max", "3", "--max-minutes", "1", "-y"],
      { stdin: "SAME_STDIN\n" },
    );
    expect(r.code).toBe(0);
    expect(requests.length).toBeGreaterThanOrEqual(2);
    for (const req of requests) {
      const users = req.messages.filter((m) => m.role === "user");
      const last = users.at(-1);
      const text = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content);
      expect(text).toContain("<stdin>");
      expect(text).toContain("SAME_STDIN");
      expect(text).toContain("goal");
    }
  }, 60_000);
});


describe("#161 切片 2：位置参数 + 非 TTY stdin", () => {
  test("S2-1: neo \"summarize the input\" -y + 管道 → user 含 <stdin> 块", async () => {
    const dir = project();
    const r = await run(dir, ["summarize the input", "-y"], { stdin: "MARK_POS\n" });
    expect(r.code).toBe(0);
    expect(r.err).toContain(STDIN_READING_HINT);
    expect(lastUserText()).toBe("summarize the input\n\n<stdin>\nMARK_POS\n\n</stdin>");
  }, 30_000);

  test("S2-2: --resume + 位置参数 + 管道 → 历史在前，新一轮含 <stdin>", async () => {
    const dir = project();
    mkdirSync(sessionsDir, { recursive: true });
    const prev = process.env.NEO_SESSIONS_DIR;
    process.env.NEO_SESSIONS_DIR = sessionsDir;
    try {
      const meta = createSession("fake-model", dir).meta;
      saveSession(
        [
          { role: "user", content: "old pos prompt" },
          { role: "assistant", content: "old pos reply" },
        ],
        meta,
      );
      const r = await run(dir, ["--resume", meta.id, "summarize piped", "-y"], {
        stdin: "PIPE_POS\n",
      });
      expect(r.code).toBe(0);
      expect(r.err).toContain(STDIN_READING_HINT);
      expect(lastUserText()).toBe("summarize piped\n\n<stdin>\nPIPE_POS\n\n</stdin>");
      const msgs = requests.at(-1)!.messages.map((m) =>
        typeof m.content === "string" ? m.content : JSON.stringify(m.content),
      );
      expect(msgs).toContain("old pos prompt");
      expect(msgs).toContain("old pos reply");
    } finally {
      if (prev === undefined) delete process.env.NEO_SESSIONS_DIR;
      else process.env.NEO_SESSIONS_DIR = prev;
    }
  }, 30_000);

  test("S2-3: --continue + 位置参数 + 管道", async () => {
    const dir = project();
    mkdirSync(sessionsDir, { recursive: true });
    const prev = process.env.NEO_SESSIONS_DIR;
    process.env.NEO_SESSIONS_DIR = sessionsDir;
    try {
      const meta = createSession("fake-model", dir).meta;
      saveSession(
        [
          { role: "user", content: "old continue pos" },
          { role: "assistant", content: "old continue pos reply" },
        ],
        meta,
      );
      const r = await run(dir, ["--continue", "summarize piped", "-y"], {
        stdin: "CONT_POS\n",
      });
      expect(r.code).toBe(0);
      expect(lastUserText()).toBe("summarize piped\n\n<stdin>\nCONT_POS\n\n</stdin>");
      const msgs = requests.at(-1)!.messages.map((m) =>
        typeof m.content === "string" ? m.content : JSON.stringify(m.content),
      );
      expect(msgs).toContain("old continue pos");
    } finally {
      if (prev === undefined) delete process.env.NEO_SESSIONS_DIR;
      else process.env.NEO_SESSIONS_DIR = prev;
    }
  }, 30_000);

  test("S2-4: --resume --fork + 位置参数 + 管道", async () => {
    const dir = project();
    mkdirSync(sessionsDir, { recursive: true });
    const prev = process.env.NEO_SESSIONS_DIR;
    process.env.NEO_SESSIONS_DIR = sessionsDir;
    try {
      const meta = createSession("fake-model", dir).meta;
      saveSession(
        [
          { role: "user", content: "old fork pos" },
          { role: "assistant", content: "old fork pos reply" },
        ],
        meta,
      );
      const r = await run(dir, ["--resume", meta.id, "--fork", "summarize piped", "-y"], {
        stdin: "FORK_POS\n",
      });
      expect(r.code).toBe(0);
      expect(lastUserText()).toBe("summarize piped\n\n<stdin>\nFORK_POS\n\n</stdin>");
      const msgs = requests.at(-1)!.messages.map((m) =>
        typeof m.content === "string" ? m.content : JSON.stringify(m.content),
      );
      expect(msgs).toContain("old fork pos");
    } finally {
      if (prev === undefined) delete process.env.NEO_SESSIONS_DIR;
      else process.env.NEO_SESSIONS_DIR = prev;
    }
  }, 30_000);

  test("S2-5: 空管道 → 请求体仍是原提示词", async () => {
    const dir = project();
    const r = await run(dir, ["summarize", "-y"], { stdin: "" });
    expect(r.code).toBe(0);
    expect(r.err).toContain(STDIN_READING_HINT);
    expect(lastUserText()).toBe("summarize");
  }, 30_000);

  test("S2-6: 纯空白 → 不追加", async () => {
    const dir = project();
    const r = await run(dir, ["summarize", "-y"], { stdin: "  \n\t\n" });
    expect(r.code).toBe(0);
    expect(lastUserText()).toBe("summarize");
  }, 30_000);

  test("S2-7: 含 NUL → 退出 2、不发请求", async () => {
    const dir = project();
    const r = await run(dir, ["summarize", "-y"], { stdin: new Uint8Array([0x61, 0x00, 0x62]) });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/NUL/);
    expect(requests.length).toBe(0);
  }, 30_000);

  test("S2-8: 超过 10 MiB → 退出 2、不发请求", async () => {
    const dir = project();
    const big = Buffer.alloc(STDIN_MAX_BYTES + 1, 0x61);
    const r = await run(dir, ["summarize", "-y"], { stdin: big });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/上限|超过/);
    expect(requests.length).toBe(0);
  }, 60_000);

  test("S2-9: 永不关闭 FIFO + SIGTERM → 143（位置参数）", async () => {
    const dir = project();
    const fifo = join(dir, "hang-pos.fifo");
    execFileSync("mkfifo", ["-m", "0600", fifo]);
    const fifoFd = openSync(fifo, "r+");
    const proc = Bun.spawn(["bun", INDEX, "summarize", "-y"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      stdin: fifoFd,
      env: { ...process.env, NEO_SESSIONS_DIR: sessionsDir, NEO_MEMORY_DISABLE: "1" },
    });
    let err = "";
    const errReader = (async () => {
      const reader = proc.stderr.getReader();
      const dec = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        err += dec.decode(value);
        if (err.includes(STDIN_READING_HINT)) break;
      }
    })();
    await Promise.race([errReader, Bun.sleep(5_000)]);
    expect(err).toContain(STDIN_READING_HINT);
    try {
      proc.kill("SIGTERM");
      const code = await proc.exited;
      expect(code).toBe(143);
      expect(requests.length).toBe(0);
    } finally {
      try { closeSync(fifoFd); } catch { /* ignore */ }
    }
  }, 30_000);

  test("S2-10: 纯管道无提示词不变：不包 <stdin>，内容按行原文发出", async () => {
    const dir = project();
    const r = await run(dir, ["-y"], { stdin: "line-one\nline-two\n" });
    expect(r.code).toBe(0);
    expect(requests.length).toBeGreaterThanOrEqual(2);
    const userTexts = requests.flatMap((req) =>
      req.messages.filter((m) => m.role === "user").map((m) =>
        typeof m.content === "string" ? m.content : JSON.stringify(m.content),
      ),
    );
    expect(userTexts.some((t) => t.includes("<stdin>"))).toBe(false);
    expect(userTexts).toContain("line-one");
    expect(userTexts).toContain("line-two");
    expect(userTexts.indexOf("line-one")).toBeLessThan(userTexts.indexOf("line-two"));
  }, 30_000);

  test("S2-11: -p 行为不变（切片 1 回归）", async () => {
    const dir = project();
    const r = await run(dir, ["-p", "summarize", "-y"], { stdin: "MARK_P\n" });
    expect(r.code).toBe(0);
    expect(lastUserText()).toBe("summarize\n\n<stdin>\nMARK_P\n\n</stdin>");
  }, 30_000);
});
