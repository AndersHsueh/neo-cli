/**
 * issue #161：非交互 `-p` / 位置参数路径读取管道 stdin 的纯函数与拼装。
 *
 * 契约（Leo 2026-12-13）：读到 EOF、不设超时；上限 10 MiB；含 NUL 拒收；
 * 追加格式 `<提示词>\n\n<stdin>\n<内容>\n</stdin>`。
 */

/** 10 MiB（10 × 1024 × 1024 字节）。超过则退出码 2，不发请求、不静默截断。 */
export const STDIN_MAX_BYTES = 10 * 1024 * 1024;

/** 开始读 stdin 前打到 stderr 的提示（方案 A：用提示代替超时）。 */
export const STDIN_READING_HINT = "正在读取 stdin…（不需要请用 </dev/null）";

export type StdinReadOk = { ok: true; text: string; bytes: number };
export type StdinReadErr = {
  ok: false;
  reason: "too_large" | "nul";
  message: string;
  bytes: number;
};
export type StdinReadResult = StdinReadOk | StdinReadErr;

/** 空管道 / 纯空白：不追加，与改前请求体一致。 */
export function stdinHasContent(text: string): boolean {
  return text.trim().length > 0;
}

/** 把管道内容拼进已展开的提示词（斜杠拦截与 @ 展开之后）。 */
export function appendStdinBlock(prompt: string, stdin: string): string {
  return `${prompt}\n\n<stdin>\n${stdin}\n</stdin>`;
}

function errTooLarge(bytes: number): StdinReadErr {
  return {
    ok: false,
    reason: "too_large",
    message: `stdin 超过 ${STDIN_MAX_BYTES} 字节上限（已读 ${bytes} 字节），已拒绝，未截断、未发请求`,
    bytes,
  };
}

function errNul(bytes: number): StdinReadErr {
  return {
    ok: false,
    reason: "nul",
    message: "stdin 含有 NUL 字节（\\0），已拒绝，未发请求",
    bytes,
  };
}

/**
 * 读到 EOF。不设超时；调用方须先 `installFatalSignalHandlers`，并先打
 * {@link STDIN_READING_HINT}。
 *
 * `maxBytes` 默认 {@link STDIN_MAX_BYTES}；超过或遇 NUL 立即停读并返回错误。
 */
export async function readStdinLimited(
  source: AsyncIterable<Uint8Array | string | Buffer> = process.stdin,
  maxBytes: number = STDIN_MAX_BYTES,
): Promise<StdinReadResult> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of source) {
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : typeof chunk === "string"
        ? Buffer.from(chunk)
        : Buffer.from(chunk);
    if (buf.includes(0)) {
      return errNul(total + buf.length);
    }
    total += buf.length;
    if (total > maxBytes) {
      return errTooLarge(total);
    }
    chunks.push(buf);
  }
  return { ok: true, text: Buffer.concat(chunks).toString("utf8"), bytes: total };
}
