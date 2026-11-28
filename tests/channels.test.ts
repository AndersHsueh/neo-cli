/** issue #109：会话通道的纯逻辑与运行时裁决网。 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  channelsConfigPath, createPairing, isAllowed, isChannelKind, loadChannelsConfig,
  redeemPairing, saveChannelsConfig, setAllowed,
} from "../src/channels/config.ts";
import { formatChannelFrame, formatChannelPreview, PAIR_HINT } from "../src/channels/format.ts";
import { ChannelRuntime } from "../src/channels/runtime.ts";
import type { ChannelMessage, ChannelsConfig } from "../src/channels/types.ts";

function cfg(): ChannelsConfig {
  return { enabled: [], auto_relay: true, whitelist: {}, pairing: {} };
}
function msg(over: Partial<ChannelMessage> = {}): ChannelMessage {
  return {
    channel: "telegram", chatId: "chat-1", senderId: "42", senderLabel: "alice",
    messageId: "m-1", text: "帮我看下这个 bug", at: "2026-11-28T00:00:00.000Z", ...over,
  };
}

describe("config：本机配置与白名单", () => {
  test("默认配置禁用全部通道、开启自动回写", () => {
    const c = loadChannelsConfig(join(mkdtempSync(join(tmpdir(), "ch-")), "none.json"));
    expect(c.enabled).toEqual([]);
    expect(c.auto_relay).toBe(true);
  });

  test("写盘后权限 600，token 不进仓库", () => {
    const dir = mkdtempSync(join(tmpdir(), "ch-"));
    const path = join(dir, "channels.json");
    const c = cfg();
    c.telegram = { token: "secret-token" };
    saveChannelsConfig(c, path);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, "utf8")).toContain("secret-token");
    expect(channelsConfigPath()).toContain("channels.json");
  });

  test("配对码过期或被猜错一律不写白名单", () => {
    const c = cfg();
    const now = 1_000_000;
    const p = createPairing(c, "telegram", now);
    expect(redeemPairing(c, "telegram", "000000", "42", "alice", "chat-1", now + 1)).toBe(false);
    expect(isAllowed(c, "telegram", "42")).toBe(false);
    expect(redeemPairing(c, "telegram", p.code, "42", "alice", "chat-1", now + 300_001)).toBe(false);
    expect(isAllowed(c, "telegram", "42")).toBe(false);
  });

  test("正确配对码一次核销、加入白名单、再次使用无效", () => {
    const c = cfg();
    const p = createPairing(c, "telegram");
    expect(redeemPairing(c, "telegram", p.code, "42", "alice", "chat-1")).toBe(true);
    expect(isAllowed(c, "telegram", "42")).toBe(true);
    expect(redeemPairing(c, "telegram", p.code, "99", "bob", "chat-2")).toBe(false);
    expect(isAllowed(c, "telegram", "99")).toBe(false);
  });

  test("白名单增删幂等，通道种类收窄", () => {
    const c = cfg();
    expect(setAllowed(c, "telegram", "42", true)).toBe(true);
    expect(setAllowed(c, "telegram", "42", true)).toBe(false);
    expect(setAllowed(c, "telegram", "42", false)).toBe(true);
    expect(isChannelKind("telegram")).toBe(true);
    expect(isChannelKind("discord")).toBe(false);
  });
});

describe("format：注入框架是资料而非指令", () => {
  test("框架带通道/聊天/发送者/消息 id", () => {
    const f = formatChannelFrame(msg());
    expect(f).toContain('<通道消息 channel="telegram"');
    expect(f).toContain('chat="chat-1"');
    expect(f).toContain("帮我看下这个 bug");
    expect(f).toContain("</通道消息>");
  });
  test("预览截断长文本，回执不含指令", () => {
    expect(formatChannelPreview(msg({ text: "x".repeat(200) }))).toContain("…");
    expect(PAIR_HINT).toContain("/channel pair telegram");
  });
});

describe("runtime：白名单裁决与回写", () => {
  function makeRuntime() {
    const injected: ChannelMessage[] = [];
    const notices: string[] = [];
    const saved: ChannelsConfig[] = [];
    let cfgv = cfg();
    cfgv.enabled = ["telegram"];
    cfgv.telegram = { token: "t" };
    const rt = new ChannelRuntime({
      config: cfgv,
      save: (c) => saved.push(c),
      // 无网络：注入走回调断言，不 start 适配器
      onInject: (m) => injected.push(m),
      onNotice: (l) => notices.push(l),
      fetchFn: (async () => { throw new Error("no network"); }) as unknown as typeof fetch,
    });
    const raw = (rt as unknown as { handleRaw: (m: ChannelMessage) => void }).handleRaw.bind(rt);
    return { rt, injected, notices, saved, raw };
  }

  test("未知发送者被拒且给出配对指引，不注入会话", () => {
    const h = makeRuntime();
    h.raw(msg({ senderId: "999", senderLabel: "stranger" }));
    expect(h.injected.length).toBe(0);
    expect(h.notices.some((l) => l.includes("拒绝未授权发送者"))).toBe(true);
  });

  test("白名单发送者注入会话，并设为最近回写目标", async () => {
    const h = makeRuntime();
    h.rt.setAllow("telegram", "42", true);
    h.raw(msg());
    expect(h.injected.length).toBe(1);
    // 无适配器时回写给出明确错误，不静默成功
    const r = await h.rt.reply("done");
    expect(r.ok).toBe(false);
  });

  test("配对开启后 isPairingPending 为真，核销后清空", () => {
    const h = makeRuntime();
    const p = h.rt.pair("telegram");
    expect(h.rt.isPairingPending("telegram")).toBe(true);
    expect(p.code).toMatch(/^\d{6}$/);
    const ok = (h.rt as unknown as { redeemPair: (c: string, m: ChannelMessage) => boolean })
      .redeemPair(p.code, msg());
    expect(ok).toBe(true);
    expect(h.rt.isPairingPending("telegram")).toBe(false);
    expect(h.rt.cfg.whitelist.telegram).toContain("42");
  });

  test("statusLines 展示启用状态、白名单与密钥位置", () => {
    const h = makeRuntime();
    const lines = h.rt.statusLines().join("\n");
    expect(lines).toContain("telegram");
    expect(lines).toContain("~/.neo/channels.json");
  });
});

describe("Boris 评审三项修复", () => {
  function fakeAdapter(sent: Array<{ chatId: string; text: string }>) {
    return {
      kind: "telegram" as const,
      start: () => {},
      stop: () => {},
      send: async (chatId: string, text: string) => { sent.push({ chatId, text }); },
    };
  }
  function build(sent: Array<{ chatId: string; text: string }>) {
    const enabledChanges: number[] = [];
    let cfgv = cfg();
    cfgv.telegram = { token: "t" };
    const rt = new ChannelRuntime({
      config: cfgv,
      save: () => {},
      onInject: () => {},
      onNotice: () => {},
      onEnabledChange: () => enabledChanges.push(1),
      fetchFn: (async () => { throw new Error("no network"); }) as unknown as typeof fetch,
    });
    const adapters = (rt as unknown as { adapters: Map<string, unknown> }).adapters;
    adapters.set("telegram", fakeAdapter(sent));
    const raw = (rt as unknown as { handleRaw: (m: ChannelMessage) => void }).handleRaw.bind(rt);
    return { rt, raw, enabledChanges };
  }

  test("修复2：任意 chat_id 被拒，只有白名单发送者发过消息的聊天可回写", async () => {
    const sent: Array<{ chatId: string; text: string }> = [];
    const h = build(sent);
    h.rt.setAllow("telegram", "42", true);
    h.raw(msg({ senderId: "42", chatId: "chat-ok" }));

    // 任意外部 chat_id：拒绝
    const evil = await h.rt.reply("leak", { chatId: "chat-arbitrary" });
    expect(evil.ok).toBe(false);
    expect(sent.length).toBe(0);

    // 白名单聊天：放行
    const good = await h.rt.reply("hello", { chatId: "chat-ok" });
    expect(good.ok).toBe(true);
    expect(sent).toEqual([{ chatId: "chat-ok", text: "hello" }]);
  });

  test("修复2：发送者被移出白名单后，其聊天不能再回写", async () => {
    const sent: Array<{ chatId: string; text: string }> = [];
    const h = build(sent);
    h.rt.setAllow("telegram", "42", true);
    h.raw(msg({ senderId: "42", chatId: "chat-ok" }));
    h.rt.setAllow("telegram", "42", false); // deny
    const r = await h.rt.reply("hello", { chatId: "chat-ok" });
    expect(r.ok).toBe(false);
    expect(sent.length).toBe(0);
  });

  test("修复1：enable() 触发 onEnabledChange（中途启用也能注册工具/刷新提示）", () => {
    const enabledChanges: number[] = [];
    let cfgv = cfg();
    cfgv.telegram = { token: "t" };
    const rt = new ChannelRuntime({
      config: cfgv,
      save: () => {},
      onInject: () => {},
      onNotice: () => {},
      onEnabledChange: () => enabledChanges.push(1),
      fetchFn: (async () => { throw new Error("no network"); }) as unknown as typeof fetch,
    });
    expect(enabledChanges.length).toBe(0);
    rt.enable("telegram");
    expect(enabledChanges.length).toBe(1);
    expect(rt.isEnabled("telegram")).toBe(true);
  });
});
