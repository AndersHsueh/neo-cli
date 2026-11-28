/**
 * voice/transcribe.ts — 把录音文件转成文字，后端可插拔。
 *
 * 两种后端（issue #97 验收 3，不绑定任何一家账号）：
 *  - command：本机转写命令模板（如 whisper），{file} 替换为音频路径，stdout = 转写文本；
 *  - http：用户自配的 OpenAI 兼容 /audio/transcriptions 端点，multipart 上传。
 * 未配置 / 失败都返回明确错误，不静默吞掉。
 */
import { readFile } from "node:fs/promises";

import type { ShellConfig } from "../shell.ts";
import type { VoiceBackend } from "./config.ts";
import { runVoiceCommand, type VoiceSpawn } from "./exec.ts";

export type TranscribeResult = { ok: true; text: string } | { ok: false; error: string };

export interface TranscribeDeps {
  shellConfig?: ShellConfig;
  spawn?: VoiceSpawn;
  fetch?: typeof fetch;
  readFile?: (path: string) => Promise<Uint8Array>;
  env?: Record<string, string | undefined>;
}

export async function transcribeAudio(
  file: string,
  backend: VoiceBackend,
  language: string | undefined,
  deps: TranscribeDeps = {},
): Promise<TranscribeResult> {
  if (backend.kind === "command") {
    const command = backend.command.replaceAll("{file}", file);
    let run: Awaited<ReturnType<typeof runVoiceCommand>>;
    try {
      run = await runVoiceCommand(command, {
        shellConfig: deps.shellConfig,
        spawn: deps.spawn,
        env: deps.env,
      });
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    if (run.code !== 0) {
      return { ok: false, error: run.stderr.slice(-500) || `转写命令退出码 ${run.code}` };
    }
    const text = run.stdout.trim();
    return text ? { ok: true, text } : { ok: false, error: "转写命令没有输出文本" };
  }

  const fetchFn = deps.fetch ?? fetch;
  const readFn = deps.readFile ?? ((p: string) => readFile(p));
  try {
    const bytes = await readFn(file);
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(bytes)]), "audio.wav");
    form.append("model", backend.model);
    if (language) form.append("language", language);
    const headers: Record<string, string> = {};
    if (backend.apiKey) headers["Authorization"] = `Bearer ${backend.apiKey}`;
    const url = `${backend.baseUrl.replace(/\/+$/, "")}/audio/transcriptions`;
    const res = await fetchFn(url, { method: "POST", headers, body: form });
    if (!res.ok) {
      return { ok: false, error: `转写接口返回 ${res.status}：${(await res.text()).slice(0, 300)}` };
    }
    const json = (await res.json()) as { text?: unknown };
    const text = typeof json.text === "string" ? json.text.trim() : "";
    return text ? { ok: true, text } : { ok: false, error: "转写接口未返回 text 字段" };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
