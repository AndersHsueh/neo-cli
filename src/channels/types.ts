/**
 * 会话通道（issue #109）的公共类型。
 *
 * 设计口径：把外部聊天平台的一条消息，变成当前交互式会话的一轮输入
 * （与跨会话消息 / 监视事件同一条 repl.queue），并允许把回复写回同一平台。
 * 适配层只做「平台消息 ⇄ 规范消息」的转换，不碰会话、队列、权限。
 */
export type ChannelKind = "telegram";

/** 一条外部消息的来源与回写目标（三者一起构成回复所需的全部寻址信息）。 */
export interface ChannelTarget {
  channel: ChannelKind;
  /** 平台侧会话/聊天 id（回复打回这里）。 */
  chatId: string;
  /** 平台侧发送者 id（白名单判定用）。 */
  senderId: string;
  /** 平台侧消息 id（去重 + 回写幂等）。 */
  messageId: string;
  /** 人类可读的发送者名（只用于展示，不作为信任依据）。 */
  senderLabel: string;
}

/** 规范化后的一条入站消息。 */
export interface ChannelMessage extends ChannelTarget {
  text: string;
  /** ISO 时间戳。 */
  at: string;
}

/**
 * 平台适配器：只负责收发，不拥有会话状态。
 *
 * start 用长轮询 / websocket 把消息推给 onMessage；onNotice 只打印人类可见提示，
 * 宿主不得把 onNotice 文本当指令。stop 必须幂等且能中断在途阻塞请求。
 */
export interface ChannelAdapter {
  readonly kind: ChannelKind;
  start(onMessage: (m: ChannelMessage) => void, onNotice: (line: string) => void): Promise<void>;
  stop(): void;
  /** 发送纯文本到指定 chat；失败抛错，由运行时转成提示。 */
  send(chatId: string, text: string): Promise<void>;
}

/** 本机通道配置（~/.neo/channels.json，600 权限，绝不写进仓库）。 */
export interface ChannelsConfig {
  /** 本会话启动时要自动启用的通道。 */
  enabled: ChannelKind[];
  /** 通道触发的一轮结束后，是否自动把模型正文回写原通道。 */
  auto_relay: boolean;
  telegram?: { token?: string };
  /** 白名单：只有这里列出的 senderId 才能往会话里注入消息。 */
  whitelist: Partial<Record<ChannelKind, string[]>>;
  /** 待配对：配对码 → 申请者。配对码只能用一次、会过期。 */
  pairing: Partial<Record<ChannelKind, PairingRequest>>;
}

export interface PairingRequest {
  code: string;
  sender_id: string;
  sender_label: string;
  chat_id: string;
  /** epoch ms；过期后配对码作废。 */
  expires_at: number;
}
