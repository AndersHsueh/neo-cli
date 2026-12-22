import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("CLI 默认本地切档、手选保护、hybrid 按需复核且不外发附加 stdin", async () => {
  const work = mkdtempSync(join(tmpdir(), "neo-classifier-"));
  const requests: { model: string; messages: unknown[] }[] = [];
  const gateway = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (req.method === "GET") return Response.json({ data: [] });
    const body = await req.json() as { model: string; messages: unknown[]; stream: boolean };
    requests.push(body);
    if (!body.stream) return Response.json({ choices: [{ message: { content: "deep_reasoning" } }] });
    return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } });
  }});
  try {
    writeFileSync(join(work, "settings.json"), JSON.stringify({
      default_provider: "mock", classifier_provider: "mock", classifier_model_name: "judge",
      providers: [{ provider_name: "mock", provider_type: "openai", api_key: "test",
        base_url: `http://127.0.0.1:${gateway.port}/v1`, default_model_name: "base",
        fast_model_name: "lite", balanced_model_name: "middle", deep_reasoning_model_name: "expert" }],
    }));
    async function run(args: string[], stdin = "") {
      requests.length = 0;
      const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/index.ts"), ...args], {
        cwd: work, env: { PATH: process.env.PATH, HOME: work, NEO_MEMORY_DISABLE: "1", NO_COLOR: "1" },
        stdin: "pipe", stdout: "pipe", stderr: "pipe",
      });
      child.stdin.write(stdin);
      await child.stdin.end();
      const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(code, err).toBe(0);
      return out;
    }
    await run(["-p", "列出所有文件"]);
    expect(requests.map(r => r.model)).toEqual(["lite"]);
    await run(["-m", "pinned", "-p", "排查死锁根因"]);
    expect(requests.map(r => r.model)).toEqual(["pinned"]);
    await run(["--auto", "hybrid", "-p", "设计多租户架构"]);
    expect(requests.map(r => r.model)).toEqual(["expert"]);
    await run(["--auto", "hybrid", "-p", "xyzzy"], "PRIVATE_PIPE_DATA");
    expect(requests.map(r => r.model)).toEqual(["judge", "expert"]);
    expect(JSON.stringify(requests[0])).not.toContain("PRIVATE_PIPE_DATA");
    expect(JSON.stringify(requests[1])).toContain("PRIVATE_PIPE_DATA");
    const output = await run([], "/deep 列出文件\n/auto smart\n给函数补单元测试\n/why\n");
    expect(requests.map(r => r.model)).toEqual(["expert", "middle"]);
    expect(output).toContain("分类耗时");
    expect(output).toContain("local");
  } finally {
    gateway.stop(true);
    rmSync(work, { recursive: true, force: true });
  }
}, 20_000);
