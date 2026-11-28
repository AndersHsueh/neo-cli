/**
 * issue #58：编辑器内 AI 注释触发（--watch-files）。
 * 纯逻辑 + 假时钟/假 fs 的监视器流程；不连真实模型、不写仓库文件。
 */
import { describe, expect, test } from "bun:test";
import {
  buildWatchPrompt,
  decideTrigger,
  parseAiComments,
  parseWatchCommand,
  stripAiComments,
} from "../src/watchFiles.ts";
import { WatchFilesWatcher, type WatchTimers } from "../src/watchFilesWatcher.ts";
import { parseArgs } from "../src/cli/args.ts";
import { COMMANDS } from "../src/input/commands.ts";
import { registeredCommandNames } from "../src/cli/command-registry.ts";
import { wireCommands } from "../src/cli/commands.ts";

/** 假时钟是手动的，用真实微任务让 async poll 落地。 */
const flush = () => new Promise((r) => setTimeout(r, 5));

class FakeTimers implements WatchTimers {
  tasks: Array<{ fn: () => void; at: number; id: number }> = [];
  private seq = 0;
  now = 0;
  set = (fn: () => void, ms: number): unknown => {
    const id = ++this.seq;
    this.tasks.push({ fn, at: this.now + ms, id });
    return id;
  };
  clear = (t: unknown): void => {
    this.tasks = this.tasks.filter((x) => x.id !== t);
  };
  /** 跑到下一个到期定时器。 */
  advance(ms: number): void {
    this.now += ms;
    const due = this.tasks.filter((x) => x.at <= this.now).sort((a, b) => a.at - b.at);
    for (const task of due) {
      this.tasks = this.tasks.filter((x) => x !== task);
      task.fn();
    }
  }
  count(): number {
    return this.tasks.length;
  }
}

describe("#58 AI 注释解析", () => {
  test("识别 //、#、块注释里的 AI! / AI? / AI，前后 token 边界正确", () => {
    const src = [
      "const x = 1; // AI! 改成 2",
      "# AI? 这是什么意思",
      "/* AI 仅标记 */",
      "const AI = 1; // 普通变量名不算",
      "const y = AIModel; // AIModel 不算",
    ].join("\n");
    const anns = parseAiComments("a.ts", src);
    expect(anns.map((a) => a.marker)).toEqual(["AI!", "AI?", "AI"]);
    expect(anns[0]!.instruction).toBe("改成 2");
    expect(anns[0]!.line).toBe(1);
    expect(anns[1]!.instruction).toBe("这是什么意思");
  });

  test("同一行多标记取最强：edit > ask > mark", () => {
    const anns = parseAiComments("a.ts", "// AI 标记 AI? 问一句 AI! 改一下");
    expect(anns).toHaveLength(1);
    expect(anns[0]!.trigger).toBe("edit");
    expect(anns[0]!.instruction).toBe("改一下");
  });

  test("decideTrigger：有 AI! = edit，否则 AI? = ask，只有 AI = 不触发", () => {
    const mk = (marker: "AI" | "AI!" | "AI?") => ({
      file: "a", line: 1, marker,
      trigger: marker === "AI!" ? "edit" as const : marker === "AI?" ? "ask" as const : "mark" as const,
      instruction: "", raw: "",
    });
    expect(decideTrigger([mk("AI"), mk("AI?")])).toBe("ask");
    expect(decideTrigger([mk("AI"), mk("AI!")])).toBe("edit");
    expect(decideTrigger([mk("AI")])).toBeNull();
  });

  test("stripAiComments 整行注释删整行，行尾注释只删注释保代码", () => {
    const src = ["// AI! do x", "const a = 1; // AI? why", "const b = 2;"].join("\n");
    const r = stripAiComments(src);
    expect(r.removed).toBe(2);
    expect(r.content).toBe("const a = 1;\nconst b = 2;");
  });

  test("buildWatchPrompt 汇总多文件 + 行号上下文 + 指令", () => {
    const anns = parseAiComments("a.ts", "const x = 1; // AI! 改成 2");
    const prompt = buildWatchPrompt(
      [{ path: "a.ts", lines: ["const x = 1; // AI! 改成 2"], annotations: anns }],
      "edit",
    );
    expect(prompt).toContain("a.ts");
    expect(prompt).toContain("改成 2");
    expect(prompt).toContain("AI!");
  });

  test("parseWatchCommand", () => {
    expect(parseWatchCommand("")).toEqual({ kind: "status" });
    expect(parseWatchCommand("start")).toEqual({ kind: "start" });
    expect(parseWatchCommand("stop")).toEqual({ kind: "stop" });
    expect(parseWatchCommand("bogus").kind).toBe("error");
  });
});

describe("#58 监视器流程", () => {
  test("保存含 AI! 的文件 → 去抖后触发一轮；AI? 单独触发；仅 AI 不触发", async () => {
    const timers = new FakeTimers();
    const files = new Map<string, string>([["a.ts", "const x = 1;"]]);
    const mtimes = new Map<string, number>([["a.ts", 1]]);
    let clock = 10;
    const triggered: string[] = [];
    const w = new WatchFilesWatcher({
      cwd: "/repo",
      timers,
      now: () => clock,
      pollMs: 1000,
      debounceMs: 500,
      scan: async () => [...files.keys()],
      read: (p) => files.get(p.split("/").pop()!) ?? "",
      write: (p, v) => files.set(p.split("/").pop()!, v),
      stat: (p) => mtimes.get(p.split("/").pop()!) ?? null,
      onTrigger: (prompt) => triggered.push(prompt),
    });
    await w.start(); // 建基线，不触发
    timers.advance(1000);
    await flush();
    expect(triggered).toHaveLength(0);

    files.set("a.ts", "const x = 1; // AI? 问一句");
    mtimes.set("a.ts", 2);
    clock += 1;
    timers.advance(1000); // poll 看到变化 → 排去抖
    await flush();
    timers.advance(500);  // 去抖到期 → 触发
    expect(triggered).toHaveLength(1);
    expect(triggered[0]).toContain("问一句");

    // 回合结束移除注释
    await w.onTurnEnd();
    expect(files.get("a.ts")).toBe("const x = 1;");
  });

  test("stop 清掉所有定时器，无残留监听", async () => {
    const timers = new FakeTimers();
    const w = new WatchFilesWatcher({
      cwd: "/repo", timers, scan: async () => [], pollMs: 1000,
    });
    await w.start();
    expect(timers.count()).toBe(1);
    w.stop();
    expect(timers.count()).toBe(0);
    expect(w.isRunning()).toBe(false);
  });

  test("忙时暂缓触发，onTurnEnd 再试", async () => {
    const timers = new FakeTimers();
    const files = new Map<string, string>([["a.ts", "// AI! do x"]]);
    const mtimes = new Map<string, number>([["a.ts", 1]]);
    let busy = true;
    let fired = 0;
    const w = new WatchFilesWatcher({
      cwd: "/repo", timers, pollMs: 1000, debounceMs: 100,
      scan: async () => [...files.keys()],
      read: () => files.get("a.ts")!,
      write: () => {},
      stat: () => mtimes.get("a.ts") ?? null,
      isBusy: () => busy,
      onTrigger: () => { fired += 1; },
    });
    await w.start();
    mtimes.set("a.ts", 2);
    timers.advance(1000);
    await flush();
    timers.advance(100);
    expect(fired).toBe(0);
    busy = false;
    await w.onTurnEnd();
    expect(fired).toBe(1);
  });
});

describe("#58 CLI / 命令登记", () => {
  test("--watch-files 解析", () => {
    expect(parseArgs(["--watch-files"]).watchFiles).toBe(true);
    expect(parseArgs([]).watchFiles).toBe(false);
  });

  test("/watch 同时登记补全表与处理器", () => {
    expect(COMMANDS.some((c) => c.name === "watch")).toBe(true);
    wireCommands();
    expect(registeredCommandNames()).toContain("watch");
  });
});
