/**
 * 解析 neo -p --output-format stream-json 的 JSONL 输出。
 *
 * 只取最后一条 type=result 的事件作为终态；同时收集 NEO_DONE 摘要行。
 * 纯函数，便于 bun test 覆盖。
 */
export interface ParsedResult {
  status: string | null;
  exitCode: number | null;
  provider: string | null;
  model: string | null;
  error: string | null;
  /** 所有 assistant_message 的文本拼接（可能很大，调用方自行截断）。 */
  transcript: string;
  /** 以 NEO_DONE: 开头的最后一行。 */
  summary: string | null;
  /** 解析失败的坏行数。 */
  badLines: number;
}

interface Envelope {
  type?: unknown;
  seq?: unknown;
  data?: unknown;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

export function parseStreamJson(lines: string[]): ParsedResult {
  const out: ParsedResult = {
    status: null,
    exitCode: null,
    provider: null,
    model: null,
    error: null,
    transcript: "",
    summary: null,
    badLines: 0,
  };
  for (const line of lines) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      out.badLines++;
      continue;
    }
    const env = asRecord(parsed) as Envelope | null;
    if (!env || typeof env.type !== "string") {
      out.badLines++;
      continue;
    }
    const data = asRecord(env.data) ?? {};
    if (env.type === "assistant_message") {
      const content = data["content"];
      if (typeof content === "string") out.transcript += content + "\n";
      else if (Array.isArray(content)) {
        for (const part of content) {
          const p = asRecord(part);
          if (p && typeof p["text"] === "string") out.transcript += p["text"] + "\n";
        }
      }
    } else if (env.type === "result") {
      out.status = typeof data["status"] === "string" ? data["status"] : null;
      out.exitCode = typeof data["exit_code"] === "number" ? data["exit_code"] : null;
      out.provider = typeof data["provider"] === "string" ? data["provider"] : null;
      out.model = typeof data["model"] === "string" ? data["model"] : null;
      const err = asRecord(data["error"]);
      out.error = err && typeof err["message"] === "string" ? err["message"] : null;
    } else if (env.type === "error") {
      if (typeof data["message"] === "string") out.error = data["message"];
    }
  }
  // 摘要取最后一条 NEO_DONE 行。
  const doneLines = out.transcript
    .split("\n")
    .filter((l) => l.trim().startsWith("NEO_DONE:"));
  if (doneLines.length) out.summary = doneLines[doneLines.length - 1]!.trim();
  return out;
}

/** 把解析结果映射成进程退出码（与 neo 自身退出码约定一致）。 */
export function exitCodeFor(result: ParsedResult, fallback: number): number {
  if (result.exitCode !== null) return result.exitCode;
  return fallback;
}
