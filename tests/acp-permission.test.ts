/**
 * ACP 权限桥：plan 压过 allow_always 记忆，以及并发询问都能被 abortPending 取消。
 *
 * 不缩小可并行工具集，也不把审批 UI 串成单槽。
 */
import { describe, expect, test } from "bun:test";
import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";

import { createPermissionBridge } from "../src/acp/permission.ts";

function call(id: string, tool: string): {
  toolCallId: string;
  title: string;
  kind: RequestPermissionRequest["toolCall"]["kind"];
} {
  return { toolCallId: id, title: tool, kind: "read" };
}

function selected(optionId: string): RequestPermissionResponse {
  return { outcome: { outcome: "selected", optionId } };
}

describe("M03 ACP 权限桥", () => {
  test("M03 plan 挡在 allow_always 前面；离开 plan 后记忆仍在；reject_always 仍拒绝", async () => {
    let prompts = 0;
    const bridge = createPermissionBridge({
      mode: "ask",
      sessionId: "s",
      timeoutMs: 1_000,
      ui: {
        request: async () => {
          prompts += 1;
          return selected("allow_always");
        },
      },
    });

    expect(await bridge.ask("read_file", call("1", "read_file"))).toBe("allow");
    expect(await bridge.ask("grep", call("2", "grep"))).toBe("allow");
    expect(prompts).toBe(2);

    bridge.setMode("plan");
    expect(await bridge.ask("read_file", call("3", "read_file"))).toBe("deny");
    expect(await bridge.ask("grep", call("4", "grep"))).toBe("deny");
    expect(prompts).toBe(2);

    bridge.setMode("ask");
    expect(await bridge.ask("read_file", call("5", "read_file"))).toBe("allow");
    expect(await bridge.ask("grep", call("6", "grep"))).toBe("allow");
    expect(prompts).toBe(2);

    let rejected = 0;
    const denyBridge = createPermissionBridge({
      mode: "ask",
      sessionId: "s2",
      timeoutMs: 1_000,
      ui: {
        request: async () => {
          rejected += 1;
          return selected("reject_always");
        },
      },
    });
    expect(await denyBridge.ask("glob", call("7", "glob"))).toBe("deny");
    denyBridge.setMode("plan");
    expect(await denyBridge.ask("glob", call("8", "glob"))).toBe("deny");
    denyBridge.setMode("auto-all");
    expect(await denyBridge.ask("glob", call("9", "glob"))).toBe("deny");
    expect(rejected).toBe(1);
  });

  test("M03 并行 ask 都能被 abortPending 取消", async () => {
    let prompts = 0;
    const bridge = createPermissionBridge({
      mode: "ask",
      sessionId: "s",
      timeoutMs: 2_000,
      ui: {
        request: () => {
          prompts += 1;
          return new Promise<RequestPermissionResponse>(() => {});
        },
      },
    });
    const a = bridge.ask("read_file", call("a", "read_file"));
    const b = bridge.ask("grep", call("b", "grep"));
    const started = Date.now();
    bridge.abortPending();
    const [ra, rb] = await Promise.all([a, b]);
    expect(Date.now() - started).toBeLessThan(500);
    expect(ra).toBe("cancel");
    expect(rb).toBe("cancel");
    expect(prompts).toBe(2);
    expect(await bridge.ask("glob", call("c", "glob"))).toBe("cancel");
    expect(prompts).toBe(2);
  });
});
