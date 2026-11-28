/**
 * voice/exec.ts — 语音模块执行外部命令的最小可注入层。
 *
 * 遵守项目纪律：任何执行外部命令的代码都走 src/shell.ts 的
 * getShell + prepareShellInvocation，不写死任何具体 shell 路径。这里只把 spawn 包成
 * 可注入的接口，便于单测模拟（不真的录音）。
 */
import { getShell, prepareShellInvocation, type ShellConfig } from "../shell.ts";

/** Bun.Subprocess 的结构子集；注入的假对象只需满足这些字段。 */
export interface VoiceChild {
  pid?: number;
  exitCode: number | null;
  exited: Promise<number>;
  kill(signal?: string): void;
  stdout?: ReadableStream<Uint8Array>;
  stderr?: ReadableStream<Uint8Array>;
}

export interface VoiceSpawnOptions {
  env: Record<string, string | undefined>;
  stdout: "pipe";
  stderr: "pipe";
  cwd?: string;
}

export type VoiceSpawn = (argv: string[], opts: VoiceSpawnOptions) => VoiceChild;

export const defaultVoiceSpawn: VoiceSpawn = (argv, opts) =>
  Bun.spawn(argv, opts as Parameters<typeof Bun.spawn>[1]) as unknown as VoiceChild;

/** 把子进程的输出流读成文本（Bun 的流可直接交给 Response）。 */
export async function readVoiceStream(stream: ReadableStream<Uint8Array> | undefined): Promise<string> {
  if (!stream) return "";
  try {
    return await new Response(stream).text();
  } catch {
    return "";
  }
}

export interface VoiceExecOptions {
  shellConfig?: ShellConfig;
  spawn?: VoiceSpawn;
  env?: Record<string, string | undefined>;
}

/** 跑一条命令并收集 stdout / stderr / 退出码。 */
export async function runVoiceCommand(
  command: string,
  opts: VoiceExecOptions = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const spec = getShell(opts.shellConfig ? { shell: opts.shellConfig } : undefined);
  const inv = prepareShellInvocation(spec, command, opts.env ?? process.env);
  const spawn = opts.spawn ?? defaultVoiceSpawn;
  const child = spawn(inv.argv, { env: inv.env, stdout: "pipe", stderr: "pipe" });
  // 三个 concurrently：避免管道写满导致死锁（等 exited 之前必须把流读干）。
  const [stdout, stderr, code] = await Promise.all([
    readVoiceStream(child.stdout),
    readVoiceStream(child.stderr),
    child.exited,
  ]);
  return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}
