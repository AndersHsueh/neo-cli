/**
 * /btw 旁支提问（issue #61）。从 Agent 类体拆出，避免 loop.ts 超行数上限。
 */
import { isRecallMessage } from "../memory/port.ts";
import type { Agent } from "./loop.ts";

export async function askSide(
  this: Agent,
  question: string,
): Promise<{ ok: true; answer: string } | { ok: false; error: string }> {
  const snapshot = [...this.messages].filter((m) => !isRecallMessage(m));
  snapshot.push({ role: "user", content: question });
  try {
    const res = await this.streamFn(this.opt.cfg, snapshot, [], {});
    if (res.usage) this.recordUsage(res.usage);
    const answer = (res.content ?? "").trim();
    if (answer === "") return { ok: false, error: "模型返回了空回答" };
    return { ok: true, answer };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: msg || "模型调用失败" };
  }
}
