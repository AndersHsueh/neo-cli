/**
 * voice/availability.ts — 语音输入可用性与平台默认录音命令（纯逻辑，无副作用）。
 *
 * 首期（issue #97 验收 4）：只在真交互 TTY、非 -p、非 acp 的本地会话提供；
 * 无后端 / 无录音手段 / 不支持平台时给明确原因，绝不静默失败。
 */

import type { VoiceConfig } from "./config.ts";

export interface AvailabilityInput {
  /** process.stdin.isTTY === true。 */
  isTTY: boolean;
  /** process.stdout.isTTY === true。 */
  stdoutIsTTY: boolean;
  /** -p / 一次性模式（args.print !== null）。 */
  printMode: boolean;
  /** acp 服务模式。 */
  acpMode: boolean;
  platform: NodeJS.Platform;
  cfg: VoiceConfig;
  /** 查询命令是否在 PATH 上；测试注入，默认调用方传 Bun.which。 */
  which: (name: string) => string | null;
}

export type Availability =
  | { ok: true; recordCommand: string }
  | { ok: false; reason: string };

/**
 * 平台默认录音命令模板。占位符：{file} 输出音频路径、{seconds} 时长上限秒数。
 * 首期只支持 POSIX 上常见的 ffmpeg / sox，以及 Linux 的 arecord；Windows 不提供默认
 * （声卡/设备名因机器而异，硬编码必然错），要求用户显式配 record_command。
 */
export function defaultRecordCommand(
  platform: NodeJS.Platform,
  which: (name: string) => string | null,
): string | null {
  if (platform === "win32") return null;
  if (which("ffmpeg")) {
    if (platform === "darwin") {
      // avfoundation 的 :0 通常是内置麦克风；设备号因机器而异，用户可用 record_command 覆盖。
      return 'ffmpeg -y -f avfoundation -i ":0" -t {seconds} {file}';
    }
    return "ffmpeg -y -f alsa -i default -t {seconds} {file}";
  }
  if (platform === "linux" && which("arecord")) {
    return "arecord -d {seconds} -f S16_LE -t wav {file}";
  }
  if (which("sox")) {
    const dev = platform === "darwin" ? "default" : "default";
    return `sox -t ${platform === "darwin" ? "coreaudio" : "alsa"} ${dev} -t wav {file} trim 0 {seconds}`;
  }
  return null;
}

/**
 * 判定当前环境能否使用语音输入。顺序刻意先挡非交互场景，再查后端与录音手段，
 * 让拒绝原因对用户最有指导性。
 */
export function checkVoiceAvailability(input: AvailabilityInput): Availability {
  if (input.printMode) {
    return { ok: false, reason: "语音输入只在交互式会话可用，-p / 一次性模式不支持。" };
  }
  if (input.acpMode) {
    return { ok: false, reason: "语音输入只在本地交互 TUI 可用，neo acp 模式不支持。" };
  }
  if (!input.isTTY || !input.stdoutIsTTY) {
    return { ok: false, reason: "语音输入需要真实终端（TTY）；当前 stdin/stdout 不是 TTY。" };
  }
  if (!input.cfg.backend) {
    return {
      ok: false,
      reason:
        "未配置转写后端。请在 settings.json 的 voice.backend 配 command（本机转写命令）或 http（OpenAI 兼容 /audio/transcriptions 端点）；不绑定任何一家账号。",
    };
  }
  const template = input.cfg.recordCommand ?? defaultRecordCommand(input.platform, input.which);
  if (!template) {
    return {
      ok: false,
      reason:
        "找不到可用的录音命令。请安装 ffmpeg/sox（Linux 也可 arecord），或在 settings.json 的 voice.record_command 里显式配置（用 {file} 表示输出音频路径）。",
    };
  }
  return { ok: true, recordCommand: template };
}

/** 把模板渲染成真实命令：替换 {file} / {seconds}。 */
export function renderRecordCommand(template: string, file: string, seconds: number): string {
  return template.replaceAll("{file}", file).replaceAll("{seconds}", String(seconds));
}
