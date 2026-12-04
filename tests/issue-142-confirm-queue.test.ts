/**
 * issue #142：叠在一起的确认不得被当成用户拒绝。
 *
 * 会话级排队在 Composer.ask，不看 experimental.workflows。
 * 已有 ask / select / ask_user 时，后来的问句等当前模态结束再弹出。
 * 用户还没看到的不得 resolve("")（confirm 会把空串当成 No）。
 * 当前可见的那张 Esc 仍是空串。还没弹出就 abort 的，reject AbortError。
 * 工作流开关打开时的串行审批与暂停 hold 仍由 tests/workflow-129.test.ts 锁住，
 * 这里不另包一条队列。
 */
import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { Composer, type ComposerDeps, type ComposerStatus } from "../src/tui/composer.ts";
import { COMMANDS } from "../src/input/commands.ts";
import { captureConsole } from "./helpers.ts";

interface Harness {
  composer: Composer;
  stop: () => void;
}

function makeHarness(): Harness {
  const stdin = new EventEmitter() as unknown as NodeJS.ReadStream & {
    setRawMode: (v: boolean) => void;
    isRaw: boolean;
    isTTY: boolean;
  };
  (stdin as unknown as { isTTY: boolean }).isTTY = true;
  (stdin as unknown as { setRawMode: (v: boolean) => void }).setRawMode = () => {};
  (stdin as unknown as { isRaw: boolean }).isRaw = false;
  const status: ComposerStatus = {
    version: "0.5.4",
    model: "deepseek-flash",
    tier: "balanced",
    mode: "ask",
    branch: "main",
    ctxUsage: 0.1,
    elapsedMs: 0,
    active: true,
    tokensTotal: 0,
  };
  const deps: ComposerDeps = {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: { write: () => {}, columns: 100, rows: 24 },
    columns: () => 100,
    rows: () => 24,
    getStatus: () => status,
    getTitle: () => "neo · test",
    commands: COMMANDS,
    files: () => [],
    onSubmit: () => {},
    onExit: () => {},
    onCancelTurn: () => {},
    now: () => 1_000_000,
  };
  const composer = new Composer(deps);
  composer.start();
  return { composer, stop: () => composer.stop() };
}

function frame(h: Harness): string {
  return h.composer.compose().rows.join("\n");
}

function key(h: Harness, name: string, extra: { ch?: string; ctrl?: boolean; sequence?: string } = {}): void {
  h.composer.handleKey(extra.ch, { name, ...extra });
}

function typeText(h: Harness, text: string): void {
  for (const ch of text) h.composer.handleKey(ch, { ch, name: ch });
}

function answerYes(h: Harness): void {
  typeText(h, "y");
  key(h, "return", { sequence: "\r" });
}

async function expectAbort(p: Promise<unknown>): Promise<void> {
  let value: unknown;
  try {
    value = await p;
  } catch (e) {
    expect((e as { name?: string }).name).toBe("AbortError");
    return;
  }
  throw new Error(`expected AbortError, got ${JSON.stringify(value)}`);
}

async function stillPending(p: Promise<unknown>): Promise<void> {
  let settled = false;
  void p.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await Promise.resolve();
  await Promise.resolve();
  expect(settled).toBe(false);
}

describe("#142 会话级确认排队", () => {
  test("#142 两张 ask 叠加：第二张等第一张回答后才弹出，未看到的不是空串", async () => {
    const h = makeHarness();
    try {
      const first = h.composer.ask("允许写入甲？");
      const second = h.composer.ask("允许写入乙？");
      expect(h.composer.mode).toBe("ask");
      expect(frame(h)).toContain("允许写入甲");
      expect(frame(h)).not.toContain("允许写入乙");
      expect(frame(h)).toContain("等待审批");
      await stillPending(second);
      answerYes(h);
      expect(await first).toBe("y");
      expect(frame(h)).toContain("允许写入乙");
      expect(frame(h)).not.toContain("等待审批");
      await stillPending(second);
      answerYes(h);
      expect(await second).toBe("y");
    } finally {
      h.stop();
    }
  });

  test("#142 第一张 Esc 仍是空串，第二张随后再弹", async () => {
    const h = makeHarness();
    try {
      const first = h.composer.ask("第一张？");
      const second = h.composer.ask("第二张？");
      key(h, "escape");
      expect(await first).toBe("");
      expect(frame(h)).toContain("第二张");
      expect(frame(h)).not.toContain("第一张");
      answerYes(h);
      expect(await second).toBe("y");
    } finally {
      h.stop();
    }
  });

  test("#142 未弹出的 ask 被 abort 时是 AbortError，不是空串", async () => {
    const h = makeHarness();
    try {
      const first = h.composer.ask("第一张？");
      const ac = new AbortController();
      const second = h.composer.ask("第二张？", ac.signal);
      expect(frame(h)).toContain("等待审批");
      ac.abort();
      await expectAbort(second);
      expect(frame(h)).toContain("第一张");
      expect(frame(h)).not.toContain("第二张");
      expect(frame(h)).not.toContain("等待审批");
      await stillPending(first);
      answerYes(h);
      expect(await first).toBe("y");
    } finally {
      h.stop();
    }
  });

  test("#142 已中止且还没轮到的 ask 直接 AbortError，不返回空串", async () => {
    const h = makeHarness();
    try {
      const first = h.composer.ask("第一张？");
      const ac = new AbortController();
      ac.abort();
      await expectAbort(h.composer.ask("第二张？", ac.signal));
      expect(frame(h)).toContain("第一张");
      expect(frame(h)).not.toContain("第二张");
      await stillPending(first);
      key(h, "escape");
      expect(await first).toBe("");
    } finally {
      h.stop();
    }
  });

  test("#142 当前可见的 ask 被 abort 仍是 AbortError，下一张再弹", async () => {
    const h = makeHarness();
    try {
      const ac = new AbortController();
      const first = h.composer.ask("第一张？", ac.signal);
      const second = h.composer.ask("第二张？");
      ac.abort();
      await expectAbort(first);
      expect(frame(h)).toContain("第二张");
      await stillPending(second);
      answerYes(h);
      expect(await second).toBe("y");
    } finally {
      h.stop();
    }
  });

  test("#142 ask 避让已打开的 select，结束后再弹出", async () => {
    const h = makeHarness();
    try {
      const chosen = h.composer.choose("选一个方案", [
        { label: "甲", value: "a" },
        { label: "乙", value: "b" },
      ]);
      const asked = h.composer.ask("允许写入？");
      expect(h.composer.mode).toBe("select");
      expect(frame(h)).toContain("选一个方案");
      expect(frame(h)).not.toContain("允许写入");
      expect(frame(h)).toContain("等待审批");
      await stillPending(asked);
      key(h, "escape");
      expect(await chosen).toBeNull();
      expect(h.composer.mode).toBe("ask");
      expect(frame(h)).toContain("允许写入");
      answerYes(h);
      expect(await asked).toBe("y");
    } finally {
      h.stop();
    }
  });

  test("#142 ask 避让已打开的 ask_user，结束后再弹出", async () => {
    const h = makeHarness();
    try {
      const user = h.composer.askUser({ question: "项目名？", options: [{ label: "是" }] });
      const asked = h.composer.ask("允许写入？");
      expect(h.composer.mode).toBe("ask_user");
      expect(frame(h)).toContain("项目名");
      expect(frame(h)).not.toContain("允许写入");
      expect(frame(h)).toContain("等待审批");
      await stillPending(asked);
      key(h, "escape");
      expect(await user).toEqual({ status: "canceled" });
      expect(h.composer.mode).toBe("ask");
      expect(frame(h)).toContain("允许写入");
      answerYes(h);
      expect(await asked).toBe("y");
    } finally {
      h.stop();
    }
  });

  test("#142 开关关闭时两张 confirm 叠加：没看到的不是 false，Esc 后第二张再问", async () => {
    const h = makeHarness();
    try {
      const cap = captureConsole({ stdinIsTTY: true });
      cap.ui.setAsker((q, signal) => h.composer.ask(q, signal));
      const first = cap.ui.confirm("第一张写文件");
      const second = cap.ui.confirm("第二张删文件");
      expect(frame(h)).toContain("第一张写文件");
      expect(frame(h)).not.toContain("第二张删文件");
      expect(frame(h)).toContain("等待审批");
      await stillPending(second);
      key(h, "escape");
      expect(await first).toBe(false);
      expect(frame(h)).toContain("第二张删文件");
      answerYes(h);
      expect(await second).toBe(true);
    } finally {
      h.stop();
    }
  });

  test("TUI-10 可见 ask 不被 select 盖住；回答后才出现选择", async () => {
    const h = makeHarness();
    try {
      const asked = h.composer.ask("允许写入？");
      const chosen = h.composer.choose("选一个方案", [
        { label: "甲", value: "a" },
        { label: "乙", value: "b" },
      ]);
      expect(h.composer.mode).toBe("ask");
      expect(h.composer.askState).not.toBeNull();
      expect(frame(h)).toContain("允许写入");
      expect(frame(h)).not.toContain("选一个方案");
      await stillPending(asked);
      await stillPending(chosen);
      answerYes(h);
      expect(await asked).toBe("y");
      expect(h.composer.mode).toBe("select");
      expect(frame(h)).toContain("选一个方案");
      expect(frame(h)).not.toContain("允许写入");
      key(h, "return", { sequence: "\r" });
      expect(await chosen).toBe("a");
      expect(h.composer.mode).toBe("normal");
      expect(h.composer.askState).toBeNull();
    } finally {
      h.stop();
    }
  });

  test("TUI-10 可见 ask 上 Esc 仍是空串，随后才弹出排队的 select", async () => {
    const h = makeHarness();
    try {
      const asked = h.composer.ask("第一张？");
      const chosen = h.composer.choose("选一个方案", [{ label: "甲", value: "a" }]);
      expect(h.composer.mode).toBe("ask");
      key(h, "escape");
      expect(await asked).toBe("");
      expect(h.composer.mode).toBe("select");
      expect(frame(h)).toContain("选一个方案");
      await stillPending(chosen);
      key(h, "escape");
      expect(await chosen).toBeNull();
    } finally {
      h.stop();
    }
  });

  test("TUI-10 可见 ask_user 时 choose 不盖住提问", async () => {
    const h = makeHarness();
    try {
      const user = h.composer.askUser({ question: "项目名？", options: [{ label: "是" }] });
      const chosen = h.composer.choose("选一个方案", [{ label: "甲", value: "a" }]);
      expect(h.composer.mode).toBe("ask_user");
      expect(frame(h)).toContain("项目名");
      expect(frame(h)).not.toContain("选一个方案");
      key(h, "escape");
      expect(await user).toEqual({ status: "canceled" });
      expect(h.composer.mode).toBe("select");
      key(h, "return", { sequence: "\r" });
      expect(await chosen).toBe("a");
    } finally {
      h.stop();
    }
  });

  test("TUI-10 选择结束时若确认还在，回到 ask 而不是把确认留在普通输入下", () => {
    const h = makeHarness();
    try {
      const asked = h.composer.ask("允许写入？");
      h.composer.mode = "select";
      h.composer.finishSelect();
      const mode: string = h.composer.mode;
      expect(mode).toBe("ask");
      expect(h.composer.askState).not.toBeNull();
      expect(frame(h)).toContain("允许写入");
      void asked;
    } finally {
      h.stop();
    }
  });

  test("TUI-10 已有 select 时再 choose 仍是取消，不替换当前菜单", async () => {
    const h = makeHarness();
    try {
      const first = h.composer.choose("第一菜单", [{ label: "甲", value: "a" }]);
      const second = h.composer.choose("第二菜单", [{ label: "乙", value: "b" }]);
      expect(await second).toBeNull();
      expect(frame(h)).toContain("第一菜单");
      expect(frame(h)).not.toContain("第二菜单");
      key(h, "return", { sequence: "\r" });
      expect(await first).toBe("a");
    } finally {
      h.stop();
    }
  });

  test("#142 未弹出的 confirm 被 abort 时抛 AbortError，不是 false", async () => {
    const h = makeHarness();
    try {
      const cap = captureConsole({ stdinIsTTY: true });
      cap.ui.setAsker((q, signal) => h.composer.ask(q, signal));
      const ac = new AbortController();
      const first = cap.ui.confirm("第一张写文件");
      const second = cap.ui.confirm("第二张删文件", ac.signal);
      await stillPending(second);
      ac.abort();
      await expectAbort(second);
      expect(frame(h)).toContain("第一张写文件");
      expect(frame(h)).not.toContain("第二张删文件");
      await stillPending(first);
      answerYes(h);
      expect(await first).toBe(true);
    } finally {
      h.stop();
    }
  });
});
