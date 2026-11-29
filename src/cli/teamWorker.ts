/**
 * teamWorker.ts — Agent Teams 队友进程主循环（issue #92）。
 *
 * 队友就是一个完整 neo 会话：复用 bootstrap + startSession 装配，mailbox 已启用，
 * 因此有独立 session id / profile / inbox，能被 send_message 寻址。输入层换成：
 *   1. 先把初始 assignment 排进 REPL 队列跑一轮；
 *   2. 之后靠 createRepl 自带的 mailboxTick / runIdleTick 把 inbox 消息变成 turn；
 *   3. 长跑队友不受 autoTurnLimit 截断（每拍清零）。
 * 退出走 cleanupEphemeralResources + closeMailbox，不调 repl.shutdown（它会 process.exit）。
 */
import { createRepl } from "./repl.ts";
import type { AppSession } from "./sessionStart.ts";
import { addMember, loadTeam, setMemberStatus } from "../team/store.ts";

export async function runTeamWorker(s: AppSession, teamId: string): Promise<number> {
  const args = s.args as AppSession["args"] & { teamRole?: string | null };
  const name = args.name ?? "";
  const role = args.teamRole ?? "teammate";
  const sessionId = s.sess.meta.id;

  // 用真实 session id 覆盖队长拉起时的 worker-<pid> 占位项。
  try {
    addMember(teamId, { session: sessionId, name, role: role ?? "teammate" });
  } catch {
    // 队伍文件还没建好（手动启动队友）时不影响会话本身。
  }

  const repl = createRepl(s);
  const assignment = (s.args.rest ?? []).join(" ").trim();

  let stopped = false;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    try {
      setMemberStatus(teamId, sessionId, "idle");
    } catch {
      // best-effort
    }
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  process.once("SIGHUP", stop);

  // 首轮：初始任务当作用户轮次排进队列。只要不含 "/" 前缀就不会被当命令解析。
  // 附上队长 session id，队友才知道把结果 send_message 回给谁（不靠猜名字）。
  if (assignment) {
    const team = loadTeam(teamId);
    const lead = team?.leadSession ?? "";
    const framed = lead
      ? `你是团队 ${teamId} 的队友 @${name}（${role}）。你的任务：\n${assignment}\n\n完成后用 send_message 把结果发回队长（target: ${lead}）。`
      : assignment;
    repl.queue.push({ text: framed, attachments: [], origin: "user" });
    repl.runDrainSafely();
  }

  // 队友是长跑实例：每拍放开自动轮链上限，让 inbox 里的后续任务持续被消费。
  const keepAlive = setInterval(() => {
    if (stopped) return;
    repl.autoTurnChain = 0;
    try {
      repl.runIdleTick();
    } catch {
      // 单拍失败不结束队友进程
    }
  }, 1000);
  (keepAlive as unknown as { unref?: () => void }).unref?.();

  // 常驻直到信号；createRepl 的 mailboxTick 负责实际轮询与 drain。
  await new Promise<void>((resolve) => {
    const check = setInterval(() => {
      if (stopped) {
        clearInterval(check);
        resolve();
      }
    }, 200);
    (check as unknown as { unref?: () => void }).unref?.();
  });

  clearInterval(keepAlive);
  try {
    setMemberStatus(teamId, sessionId, "done");
  } catch {
    // best-effort
  }
  await s.cleanupEphemeralResources?.();
  s.closeMailbox();
  return 0;
}
