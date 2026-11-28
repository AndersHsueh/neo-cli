/**
 * 通道运行时（issue #109）：会话级单例，持有适配器、白名单、配对与回写。
 *
 * 与会话的接点只有两个回调：onInject（把一条外部消息变成一轮输入）与 onNotice
 * （人类可见提示）。它不知道 repl.queue / Agent / 权限档，也不会绕过 /mode 与审批 ——
 * 注入的消息和跨会话消息一样走 repl.queue → agent.send 的正常链路。
 */
import { createPairing, isAllowed, redeemPairing, setAllowed } from "./config.ts";
import { PAIR_HINT } from "./format.ts";
import { TelegramAdapter } from "./telegram.ts";
import type { ChannelAdapter, ChannelKind, ChannelMessage, ChannelTarget, ChannelsConfig } from "./types.ts";

export interface ChannelRuntimeDeps {
  config: ChannelsConfig;
  /** 配置变化（配对 / 白名单 / 开关）后写回本机文件。 */
  save: (cfg: ChannelsConfig) => void;
  /** 白名单发送者的消息 → 注入当前会话一轮。 */
  onInject: (m: ChannelMessage) => void;
  /** 人类可见的一行提示（不是指令）。 */
  onNotice: (line: string) => void;
  /**
   * 通道启用状态变化（含 /channel start 中途启用）时回调。
   * 组合根据此注册/注销 channel_reply 并刷新系统提示词。
   */
  onEnabledChange?: () => void;
  fetchFn?: typeof fetch;
}

export class ChannelRuntime {
  private readonly deps: ChannelRuntimeDeps;
  private config: ChannelsConfig;
  private readonly adapters = new Map<ChannelKind, ChannelAdapter>();
  /** 最近一次入站目标：channel_reply 不带参数时回写这里。 */
  private lastTarget: ChannelTarget | null = null;
  /**
   * 已放行聊天的回写地址簿（Boris 评审项 2）：只收录「白名单发送者实际发过消息」的 chat。
   * channel_reply 只能往这里面的 chat 回写，绝不按模型给的任意 chat_id 外发。
   */
  private readonly allowedChats = new Map<string, ChannelTarget>();
  private enabled: ChannelKind[] = [];
  /** 本轮是否已用 channel_reply 明确回写过：是则跳过轮末自动回写，避免双发。 */
  private repliedThisTurn = false;

  constructor(deps: ChannelRuntimeDeps) {
    this.deps = deps;
    this.config = deps.config;
  }

  get cfg(): ChannelsConfig { return this.config; }

  /** 启动配置里 enabled 的通道；单个失败只告警，不阻塞会话。 */
  start(kinds?: ChannelKind[]): void {
    const want = kinds ?? this.config.enabled;
    let added = false;
    for (const kind of want) {
      if (this.adapters.has(kind)) continue;
      if (kind === "telegram") {
        const token = this.config.telegram?.token;
        if (!token) {
          this.deps.onNotice("[telegram] 未配置 token：在 ~/.neo/channels.json 的 telegram.token 填写后重启会话");
          continue;
        }
        const adapter = new TelegramAdapter({
          token,
          onRaw: (m) => this.handleRaw(m),
          onNotice: (line) => this.deps.onNotice(line),
          reply: (chatId, text) => this.replyTo(chatId, text),
          tryPair: (code, m) => this.redeemPair(code, m),
          isPairingPending: () => this.isPairingPending("telegram"),
          fetchFn: this.deps.fetchFn,
        });
        this.adapters.set(kind, adapter);
        added = true;
        void adapter.start(() => {}, (line) => this.deps.onNotice(line));
        this.deps.onNotice(`[telegram] 通道已启用；未授权发送者需要配对码（/channel pair telegram）`);
      }
    }
    this.enabled = [...this.adapters.keys()];
    // 任何新启用的通道都要让组合根重注册 channel_reply 并刷新系统提示（含中途 /channel start）。
    if (added) this.deps.onEnabledChange?.();
  }

  /** 运行期启用/停用；停用时立刻切断入口（stop 幂等）。 */
  enable(kind: ChannelKind): void {
    if (!this.config.enabled.includes(kind)) {
      this.config.enabled = [...this.config.enabled, kind];
      this.deps.save(this.config);
    }
    // start() 内部在新适配器落地时统一触发 onEnabledChange（含中途 /channel start）。
    this.start([kind]);
  }

  disable(kind: ChannelKind): boolean {
    const hadConfig = this.config.enabled.includes(kind);
    if (hadConfig) {
      this.config.enabled = this.config.enabled.filter((k) => k !== kind);
      this.deps.save(this.config);
    }
    const adapter = this.adapters.get(kind);
    if (!adapter) return hadConfig;
    adapter.stop();
    this.adapters.delete(kind);
    this.enabled = [...this.adapters.keys()];
    this.deps.onEnabledChange?.();
    return true;
  }

  stop(): void {
    for (const adapter of this.adapters.values()) adapter.stop();
    this.adapters.clear();
    this.enabled = [];
  }

  isEnabled(kind: ChannelKind): boolean {
    return this.adapters.has(kind);
  }

  activeKinds(): ChannelKind[] { return [...this.enabled]; }

  /** 白名单裁决 + 注入；未知发送者一律拒绝并回一句配对指引。 */
  private handleRaw(m: ChannelMessage): void {
    if (!isAllowed(this.config, m.channel, m.senderId)) {
      this.deps.onNotice(`[${m.channel}] 拒绝未授权发送者 ${m.senderLabel || m.senderId}（${m.senderId}）`);
      void this.replyTo(m.chatId, PAIR_HINT);
      return;
    }
    const target: ChannelTarget = {
      channel: m.channel,
      chatId: m.chatId,
      senderId: m.senderId,
      messageId: m.messageId,
      senderLabel: m.senderLabel,
    };
    this.lastTarget = target;
    this.allowedChats.set(this.chatKey(m.channel, m.chatId), target);
    this.repliedThisTurn = false;
    this.deps.onInject(m);
  }

  /** 每轮开始重置「已明确回写」标记。 */
  beginTurn(): void { this.repliedThisTurn = false; }

  /** 本轮是否由模型明确回写过（供轮末 auto-relay 判定）。 */
  hasReplied(): boolean { return this.repliedThisTurn; }

  /** 回写到指定 chat；失败只告警，不抛给调用方（模型工具另有包装）。 */
  private async replyTo(chatId: string, text: string): Promise<void> {
    const adapter = [...this.adapters.values()].find((a) => a.kind === "telegram");
    if (!adapter) { this.deps.onNotice("[channel] 没有已启用的通道可回写"); return; }
    try {
      await adapter.send(chatId, text);
    } catch (e) {
      this.deps.onNotice(`[channel] 回写失败：${(e as Error).message}`);
    }
  }

  private chatKey(channel: ChannelKind, chatId: string): string {
    return `${channel}:${chatId}`;
  }

  /**
   * model 主动回写（Boris 评审项 2）：目标必须是「白名单发送者实际发过消息」的 chat。
   * 显式传来的任意 chat_id 若不在地址簿、或其发送者已被移出白名单，一律拒绝 ——
   * 这是防外泄的硬闸门，模型不能借 channel_reply 向外部任意聊天发消息。
   */
  async reply(text: string, target?: Partial<ChannelTarget>): Promise<{ ok: true } | { ok: false; error: string }> {
    const body = text.trim();
    if (!body) return { ok: false, error: "text 不能为空" };

    // 未显式给 chat_id → 用最近入站目标；给了 → 只认地址簿里的那一条，绝不凭空构造目标。
    const key = target?.chatId
      ? this.chatKey(target.channel ?? "telegram", target.chatId)
      : this.lastTarget
        ? this.chatKey(this.lastTarget.channel, this.lastTarget.chatId)
        : "";
    const dest = key ? this.allowedChats.get(key) : undefined;
    if (!dest) {
      return {
        ok: false,
        error: "目标聊天未授权：channel_reply 只能回写到白名单发送者发过消息的聊天；任意 chat_id 已被拒绝。",
      };
    }
    // 双重校验：发送者此刻必须仍在白名单（可能被 /channel deny 移除）。
    if (!isAllowed(this.config, dest.channel, dest.senderId)) {
      this.allowedChats.delete(key);
      return { ok: false, error: "目标发送者已被移出白名单，回写已拒绝。" };
    }
    const adapter = this.adapters.get(dest.channel);
    if (!adapter) return { ok: false, error: `通道 ${dest.channel} 未启用` };
    try {
      await adapter.send(dest.chatId, body);
      this.repliedThisTurn = true;
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

  /** 一轮结束时把模型正文回写原通道（auto_relay 默认开，已明确回写则不重复）。 */
  async relay(replyText: string, target: ChannelTarget): Promise<void> {
    if (this.config.auto_relay === false || this.repliedThisTurn) return;
    const body = replyText.trim();
    if (!body) return;
    // 与 reply 同源的白名单闸门：发送者中途被 /channel deny 后不再自动回写。
    if (!isAllowed(this.config, target.channel, target.senderId)) return;
    if (!this.allowedChats.has(this.chatKey(target.channel, target.chatId))) return;
    await this.replyTo(target.chatId, body);
  }

  /** /channel pair <kind>：生成一次性配对码；配对申请由适配器在收到 6 位数字时核销。 */
  pair(kind: ChannelKind): { code: string; expiresAt: number } {
    const r = createPairing(this.config, kind);
    this.deps.save(this.config);
    return r;
  }

  /** 适配器收到配对码时调用：核销并把发送者写进白名单。 */
  private redeemPair(code: string, m: ChannelMessage): boolean {
    if (!/^\d{6}$/.test(code)) return false;
    const ok = redeemPairing(this.config, m.channel, code, m.senderId, m.senderLabel, m.chatId);
    if (ok) this.deps.save(this.config);
    return ok;
  }

  isPairingPending(kind: ChannelKind): boolean {
    const p = this.config.pairing[kind];
    return !!p && p.expires_at > Date.now();
  }

  /** /channel allow|deny <kind> <sender-id>：显式管理白名单。 */
  setAllow(kind: ChannelKind, senderId: string, allow: boolean): boolean {
    const changed = setAllowed(this.config, kind, senderId, allow);
    if (changed) this.deps.save(this.config);
    return changed;
  }

  setAutoRelay(on: boolean): void {
    if (this.config.auto_relay === on) return;
    this.config.auto_relay = on;
    this.deps.save(this.config);
  }

  /** /channel 列表：每项一行，含白名单数量与启用状态。 */
  statusLines(): string[] {
    const lines: string[] = ["会话通道（issue #109）："];
    for (const kind of ["telegram"] as ChannelKind[]) {
      const on = this.isEnabled(kind);
      const whitelist = this.config.whitelist[kind] ?? [];
      const pending = this.isPairingPending(kind) ? ` · 待配对 ${this.config.pairing[kind]?.code}（${Math.round(((this.config.pairing[kind]?.expires_at ?? 0) - Date.now()) / 1000)}s）` : "";
      lines.push(`  ${kind}  ${on ? "已启用" : "未启用"}  白名单 ${whitelist.length} 人${pending}`);
      if (whitelist.length) lines.push(`    白名单：${whitelist.join(", ")}`);
    }
    lines.push(`自动回写：${this.config.auto_relay === false ? "关" : "开"} · 密钥与白名单只存 ~/.neo/channels.json（600）`);
    return lines;
  }
}
