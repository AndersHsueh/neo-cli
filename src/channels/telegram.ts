/**
 * Telegram 通道适配器（issue #109）。
 *
 * 只用 Bot API 的 getUpdates（长轮询）/ sendMessage 两个端点，零依赖。
 * token 从 ~/.neo/channels.json 读，绝不写进仓库或日志；错误文案里 token 会被打码。
 */
import { PAIRED_NOTICE } from "./format.ts";
import type { ChannelAdapter, ChannelMessage, PairingRequest } from "./types.ts";

const API = "https://api.telegram.org/bot";

interface TgUser { id: number; username?: string; first_name?: string; is_bot?: boolean }
interface TgMessage {
  message_id: number;
  date: number;
  text?: string;
  chat: { id: number };
  from?: TgUser;
}
interface TgUpdate { update_id: number; message?: TgMessage }

function mask(token: string, text: string): string {
  return text.split(token).join("***");
}

function senderLabel(u: TgUser | undefined): string {
  if (!u) return "";
  return u.username ?? u.first_name ?? String(u.id);
}

export interface TelegramDeps {
  token: string;
  /** 长轮询拿到的原始消息（还没过白名单）交给宿主裁决。 */
  onRaw: (m: ChannelMessage) => void;
  onNotice: (line: string) => void;
  /** 宿主回配对指引/回执给某个 chat（不注入会话，不算 turn）。 */
  reply: (chatId: string, text: string) => Promise<void>;
  /** 配对中：宿主把这条文本当配对码核销，返回是否成功。 */
  tryPair: (code: string, m: ChannelMessage) => boolean;
  /** 配对码是否已过期/不存在（此时不再当普通消息处理）。 */
  isPairingPending: () => boolean;
  fetchFn?: typeof fetch;
}

export class TelegramAdapter implements ChannelAdapter {
  readonly kind = "telegram" as const;
  private ctrl: AbortController | null = null;
  private offset = 0;
  private readonly token: string;
  private readonly deps: TelegramDeps;
  private readonly fetchFn: typeof fetch;

  constructor(deps: TelegramDeps) {
    this.deps = deps;
    this.token = deps.token;
    this.fetchFn = deps.fetchFn ?? fetch;
  }

  async start(onMessage: (m: ChannelMessage) => void, onNotice: (line: string) => void): Promise<void> {
    void onMessage; // 适配器把消息交给 deps.onRaw，由运行时做白名单裁决
    void onNotice;
    if (this.ctrl) return;
    this.ctrl = new AbortController();
    const signal = this.ctrl.signal;
    void this.poll(signal);
  }

  stop(): void {
    this.ctrl?.abort();
    this.ctrl = null;
  }

  async send(chatId: string, text: string): Promise<void> {
    await this.call("sendMessage", { chat_id: chatId, text });
  }

  /** 暴露给运行时：回执（配对提示等）也走同一个 send，但失败只告警。 */
  async reply(chatId: string, text: string): Promise<void> {
    await this.send(chatId, text);
  }

  private async poll(signal: AbortSignal): Promise<void> {
    let backoffMs = 1_000;
    while (!signal.aborted) {
      try {
        const body = await this.call("getUpdates", {
          offset: this.offset,
          timeout: 25,
          allowed_updates: ["message"],
        }, signal);
        backoffMs = 1_000;
        const updates = Array.isArray(body?.result) ? body.result as TgUpdate[] : [];
        for (const u of updates) {
          this.offset = Math.max(this.offset, (u.update_id ?? 0) + 1);
          const msg = u.message;
          if (!msg || typeof msg.text !== "string" || !msg.text.trim()) continue;
          if (msg.from?.is_bot === true) continue;
          const normalized: ChannelMessage = {
            channel: "telegram",
            chatId: String(msg.chat?.id ?? ""),
            senderId: String(msg.from?.id ?? ""),
            senderLabel: senderLabel(msg.from),
            messageId: String(msg.message_id ?? ""),
            text: msg.text,
            at: new Date((msg.date ?? 0) * 1000).toISOString(),
          };
          if (!normalized.chatId || !normalized.senderId) continue;
          this.handle(normalized).catch((e: unknown) => {
            this.deps.onNotice(`[telegram] 处理消息失败：${mask(this.token, String((e as Error).message))}`);
          });
        }
      } catch (e) {
        if (signal.aborted) return;
        const text = mask(this.token, String((e as Error).message));
        this.deps.onNotice(`[telegram] getUpdates 失败（${backoffMs / 1000}s 后重试）：${text}`);
        await sleep(backoffMs, signal);
        backoffMs = Math.min(backoffMs * 2, 30_000);
      }
    }
  }

  private async handle(m: ChannelMessage): Promise<void> {
    // 配对中的第一条消息当作配对码，不进会话、不触发 turn。
    if (this.deps.isPairingPending()) {
      const code = m.text.trim();
      if (/^\d{6}$/.test(code) && this.deps.tryPair(code, m)) {
        await this.deps.reply(m.chatId, PAIRED_NOTICE).catch(() => {});
        return;
      }
    }
    this.deps.onRaw(m);
  }

  private async call(method: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const url = `${API}${this.token}/${method}`;
    const res = await this.fetchFn(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(args),
      signal,
    });
    const text = await res.text();
    let body: Record<string, unknown> | null = null;
    try { body = JSON.parse(text) as Record<string, unknown>; } catch { /* 非 JSON 响应 */ }
    if (!res.ok || body?.ok === false) {
      const desc = typeof body?.description === "string" ? body.description : text.slice(0, 200);
      throw new Error(mask(this.token, `Telegram ${method} 失败：${desc}`));
    }
    return body ?? {};
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

/** 供类型检查使用：配对请求结构在本适配器里不直接消费。 */
export type TelegramPairing = PairingRequest;
