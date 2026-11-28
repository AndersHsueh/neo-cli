/**
 * 通道消息的文本框架与预览（纯函数，便于单测）。
 *
 * 与 mailbox/inbound.ts 的 formatIncomingFrame 同口径：宿主生成的框架是资料，
 * 不是用户指令；模型只能把它当外部事件处理，不能因此绕过 /mode 与审批。
 */
import type { ChannelMessage } from "./types.ts";

/** 注入给模型的 user 消息框架。 */
export function formatChannelFrame(m: ChannelMessage): string {
  const attrs = [
    `channel="${m.channel}"`,
    `chat="${m.chatId}"`,
    `from="${m.senderId}"`,
    `message="${m.messageId}"`,
    `sent_at="${m.at}"`,
  ];
  return `<通道消息 ${attrs.join(" ")}>\n${m.text}\n</通道消息>`;
}

/** 注入前打印的一行暗淡预览。 */
export function formatChannelPreview(m: ChannelMessage): string {
  const body = m.text.replace(/\s+/g, " ").trim();
  const clipped = body.length > 60 ? `${body.slice(0, 60)}…` : body;
  const who = m.senderLabel || m.senderId;
  return `› [${m.channel}] ${who}：${clipped}`;
}

/** 未授权发送者的回执文案（不含任何可被当成指令的内容）。 */
export const PAIR_HINT = "未授权。请在终端运行 /channel pair telegram 获取配对码，然后把配对码发给我。";

/** 配对成功回执。 */
export const PAIRED_NOTICE = "配对成功，已加入白名单。现在可以直接发消息了。";

/** 通道不可用的回执。 */
export const CHANNEL_OFF_NOTICE = "该通道当前未启用。";
