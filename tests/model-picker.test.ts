import { expect, test } from "bun:test";
import type { Config } from "../src/config.ts";
import { chooseModel } from "../src/cli/modelPicker.ts";
import { probeModel } from "../src/llm.ts";
import { selectLabel, type SelectDeps } from "../src/ui/select.ts";

const router = { on: () => () => {} };
const ok = () => Response.json({ choices: [{ message: { content: "Hi" } }] });

async function gateway(fetch: (req: Request) => Promise<Response>, run: (cfg: Config) => Promise<void>) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  try {
    await run({ baseUrl: `http://127.0.0.1:${server.port}/v1`, providerType: "openai", model: "b", apiKey: "fake" } as Config);
  } finally {
    server.stop(true);
  }
}

test("/model 逐行更新，当前项和返回值保留原 ID，错误信封与超时不冒充成功", async () => {
  const requests: unknown[] = [];
  await gateway(async (req) => {
    const body = await req.json() as { model: string };
    requests.push(body);
    if (body.model === "a") return new Response("", { status: 429 });
    if (body.model === "c") return Response.json({ error: "not ready" });
    if (body.model === "e") return Response.json({ choices: [{ message: { content: [] } }] });
    if (body.model === "d") await Bun.sleep(900);
    return ok();
  }, async (cfg) => {
    const frames = new Set<string>();
    let labels: string[] = [];
    let paint = () => {};
    const deps: SelectDeps = {
      router, isTTY: true, refresh: () => paint(),
      async present(_, options, initial) {
        expect(initial).toBe(1);
        expect(options[1]!.hint).toBe("当前");
        paint = () => {
          labels = options.map(o => selectLabel(o, 30));
          frames.add(labels[3]!);
        };
        paint();
        expect(labels).toEqual(["a |", "b |", "c |", "d |", "e |"]);
        for (let i = 0; i < 150 && !labels[3]!.includes("["); i++) await Bun.sleep(10);
        expect(labels[0]).toBe("a [Off-line]");
        expect(labels[1]).toMatch(/^b \[\d+ms\]$/);
        expect(labels.slice(2)).toEqual(["c [Off-line]", "d [Off-line]", "e [Off-line]"]);
        expect(frames.size).toBeGreaterThan(2);
        return options[1]!.value;
      },
    };
    expect(await chooseModel(cfg, ["a", "b", "c", "d", "e"], deps, 500)).toBe("b");
    expect(requests).toHaveLength(5);
    for (const body of requests) expect(body).toMatchObject({
      messages: [{ role: "user", content: "Hi" }], max_tokens: 1, stream: false,
    });
  });
});

test("/model 取消后不再出队、不重绘，并发上限为四", async () => {
  const started: string[] = [];
  let paints = 0;
  await gateway(async (req) => {
    started.push((await req.json() as { model: string }).model);
    await Bun.sleep(300);
    return ok();
  }, async (cfg) => {
    const result = await chooseModel(cfg, ["a", "a", "c", "d", "e", "f", "b"], {
      router, isTTY: true, refresh: () => paints++,
      async present() {
        for (let i = 0; i < 100 && started.length < 4; i++) await Bun.sleep(5);
        return null;
      },
    });
    expect(result).toBeNull();
    const before = paints;
    await Bun.sleep(400);
    expect(paints).toBe(before);
    expect(started.sort()).toEqual(["a", "b", "c", "d"]);
  });
});

test("/model Anthropic 走 messages，长模型名给延迟留位", async () => {
  let path = "";
  await gateway(async (req) => {
    path = new URL(req.url).pathname;
    return Response.json({ type: "message", content: [{ type: "text", text: "Hi" }], stop_reason: "end_turn" });
  }, async (cfg) => {
    expect(await probeModel({ ...cfg, providerType: "anthropic" }, "abc", new AbortController().signal)).toBe(true);
    expect(path).toBe("/v1/messages");
    expect(selectLabel({ label: "abcdefghijk", value: 1, suffix: () => "[10ms]" }, 10)).toBe("ab… [10ms]");
  });
});
