import type { Message } from "../llm.ts";

// role=user 也承载信箱、摘要、工具图片等合成消息。只信任本进程明确的真人来源，
// 不向协议或会话 JSON 添加字段。回滚后从剩余历史中查找，不复用已移除的文本。
const humanInputs = new WeakMap<Message, string>();

export function userMessage({ text, images }: { text: string; images: readonly string[] }, human: boolean, original = text): Message {
  const message: Message = {
    role: "user",
    content: images.length === 0 ? text : [
      { type: "text", text },
      ...images.map((url) => ({ type: "image_url" as const, image_url: { url } })),
    ],
  };
  // 记录展开前的短文本，避免引用文件、管道和大段粘贴主导下一轮。
  if (human && !images.length) {
    humanInputs.set(message, Array.from(original.slice(0, 480)).slice(0, 240).join(""));
  }
  return message;
}

export function previousHumanText(messages: readonly Message[]): string | undefined {
  const last = messages.findLast(m => humanInputs.has(m));
  return last && humanInputs.get(last);
}
