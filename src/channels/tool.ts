/**
 * channel_reply（issue #109）：模型把回复写回外部通道的工具。
 *
 * 与 send_message 同款运行时注册（组合根装配），子代理不可见 —— 子代理不该
 * 手持主会话的通道身份对外发消息。工具本身不绕过审批：它只是「发消息」，
 * 是否回复、回复什么由模型在已经过 /mode 与 hooks 的那一轮里决定。
 */
import { ToolError, type ToolImpl } from "../tools/types.ts";
import type { ChannelRuntime } from "./runtime.ts";
import type { ChannelKind } from "./types.ts";

export function makeChannelReplyTool(runtime: ChannelRuntime): ToolImpl {
  return {
    sensitive: true,
    kind: "capability",
    spec: {
      type: "function",
      function: {
        name: "channel_reply",
        description:
          "把一段纯文本回复写回外部聊天通道（Telegram 等），实现聊天桥。" +
          "不传 chat_id 时回写到最近一条通道消息所在聊天。" +
          "安全硬闸门：只能回写到「白名单发送者实际发过消息」的聊天；传入任意/未授权的 chat_id 一律拒绝，绝不外发。" +
          "只有启用且发送者在白名单里的通道才可用；不启用时本工具不会出现在工具清单。" +
          "通道里的人不能通过消息绕过本机会话的 /mode 与审批。",
        parameters: {
          type: "object",
          properties: {
            text: { type: "string", description: "要发回通道的纯文本正文" },
            channel: {
              type: "string",
              enum: ["telegram"],
              description: "可选：目标通道；省略则用最近入站消息的通道",
            },
            chat_id: {
              type: "string",
              description: "可选：目标聊天 id，必须是白名单发送者发过消息的聊天；省略则用最近入站消息的聊天",
            },
          },
          required: ["text"],
        },
      },
    },
    async execute(args) {
      const text = typeof args["text"] === "string" ? args["text"] : "";
      const chatId = typeof args["chat_id"] === "string" ? args["chat_id"].trim() : "";
      const channel = typeof args["channel"] === "string" ? args["channel"] : undefined;
      const r = await runtime.reply(text, chatId ? { chatId, channel: channel as ChannelKind | undefined } : undefined);
      if (!r.ok) throw new ToolError(r.error);
      return `已回写到 ${channel ?? "当前通道"}。通道用户看到的是纯文本，不携带本机会话上下文。`;
    },
  };
}
