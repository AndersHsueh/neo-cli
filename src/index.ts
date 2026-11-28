#!/usr/bin/env bun
/**
 * neo 组合根：解析参数、组装会话、跑 REPL。
 *
 * 斜杠命令在 cli/commands.ts，shell 直通在 cli/shell.ts，
 * 会话落盘在 cli/sessions.ts，Agent 循环在 agent/loop.ts。
 * 这里只负责把它们接起来。新增命令不要改本文件。
 */
import { bootstrap } from "./cli/bootstrap.ts";
import { startSession } from "./cli/sessionStart.ts";
import { runOneshotOrPiped } from "./cli/oneshot.ts";
import { runInteractive } from "./cli/inputLayer.ts";

async function main(): Promise<number> {
  // issue #103：常驻进程入口在 bootstrap 之前短路 —— daemon 不需要 settings.json，
  // 也不该被首用向导 / 参数校验挡住。
  if (process.argv.slice(2).includes("automation-daemon")) {
    const { runDaemon } = await import("./automation/daemonMain.ts");
    await runDaemon({ log: (line) => console.log(line) });
    // 常驻：绝不返回到组合根的 process.exit，否则 daemon 刚起就被杀。
    await new Promise<never>(() => {});
  }
  const boot = await bootstrap();
  if (typeof boot === "number") return boot;
  const s = await startSession(boot);
  const oneshot = await runOneshotOrPiped(s);
  if (oneshot !== null) return oneshot;
  return await runInteractive(s);
}

const code = await main();
process.exit(code);
