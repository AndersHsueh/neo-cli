/**
 * voice/recorder.ts — 启动本机录音进程，支持结束 / 取消 / 超时。
 *
 * 录音靠用户可配置的命令模板（{file} 输出路径、{seconds} 时长），
 * 通过 src/shell.ts 执行；neo 不内置任何音频采集代码。
 * 结束用 SIGINT 让 ffmpeg/arecord 正常收尾文件，取消用 SIGKILL 并删临时文件。
 */
import { unlinkSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getShell, prepareShellInvocation, type ShellConfig } from "../shell.ts";
import { renderRecordCommand } from "./availability.ts";
import { defaultVoiceSpawn, readVoiceStream, type VoiceChild, type VoiceSpawn } from "./exec.ts";

let seq = 0;

/** 临时音频路径（可被测试注入）。 */
export function tempAudioPath(): string {
  seq += 1;
  return join(tmpdir(), `neo-voice-${process.pid}-${Date.now()}-${seq}.wav`);
}

export interface RecordingHandle {
  readonly filePath: string;
  readonly cancelled: boolean;
  readonly timedOut: boolean;
  /** 请求正常结束（SIGINT），让录音进程写出完整文件。 */
  stop(): void;
  /** 取消（SIGKILL + 删文件），不留半截转写。 */
  cancel(): void;
  /** 等进程退出并校验文件；结果永不 reject。 */
  wait(): Promise<
    | { ok: true; filePath: string }
    | { ok: false; error: string; cancelled: boolean }
  >;
}

export interface StartRecordingOptions {
  /** 命令模板（含 {file} / {seconds}），来自 availability 或用户配置。 */
  template: string;
  maxDurationMs: number;
  shellConfig?: ShellConfig;
  spawn?: VoiceSpawn;
  /** 注入音频路径，便于单测。 */
  filePath?: string;
}

export function startRecording(opts: StartRecordingOptions): RecordingHandle {
  const filePath = opts.filePath ?? tempAudioPath();
  const seconds = Math.max(1, Math.round(opts.maxDurationMs / 1000));
  const command = renderRecordCommand(opts.template, filePath, seconds);
  const spec = getShell(opts.shellConfig ? { shell: opts.shellConfig } : undefined);
  const inv = prepareShellInvocation(spec, command, process.env);
  const spawn = opts.spawn ?? defaultVoiceSpawn;
  const child: VoiceChild = spawn(inv.argv, { env: inv.env, stdout: "pipe", stderr: "pipe" });

  let cancelled = false;
  let timedOut = false;
  const stderrP = readVoiceStream(child.stderr);
  const timer = setTimeout(() => {
    timedOut = true;
    handle.stop();
  }, opts.maxDurationMs);
  timer.unref?.();

  const handle: RecordingHandle = {
    filePath,
    get cancelled() {
      return cancelled;
    },
    get timedOut() {
      return timedOut;
    },
    stop() {
      clearTimeout(timer);
      try {
        child.kill("SIGINT");
      } catch {
        // 进程已退出：正常，交由 wait 的退出码判定。
      }
    },
    cancel() {
      clearTimeout(timer);
      cancelled = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // 同上。
      }
      cleanupAudio(filePath);
    },
    async wait() {
      // 注意：不能在 wait() 开头清超时 —— consume() 会在录音刚开始时就调用 wait()，
      // 那样 max_duration 永远不会触发。超时只在 stop/cancel/真正到点（stop）时清，
      // 进程自然退出后再清一次，避免留下悬挂定时器。
      const code = await child.exited;
      clearTimeout(timer);
      const errText = await stderrP;
      if (cancelled) return { ok: false, error: "", cancelled: true };
      if (code !== 0) {
        return {
          ok: false,
          error: errText.slice(-500) || `录音进程退出码 ${code}`,
          cancelled: false,
        };
      }
      try {
        if (statSync(filePath).size === 0) {
          return { ok: false, error: "录音文件为空（麦克风不可用或没有采到声音）", cancelled: false };
        }
      } catch {
        return { ok: false, error: "录音文件未生成", cancelled: false };
      }
      return { ok: true, filePath };
    },
  };
  return handle;
}

/** 删除临时音频（幂等）。 */
export function cleanupAudio(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch {
    // 已删除或不存在：无需处理。
  }
}
