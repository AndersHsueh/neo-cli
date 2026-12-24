/**
 * #181 回合进行中斜杠命令分档。
 *
 * 口径（Anders 2026-12-24）：
 *  - interrupt：/resume、/clear、/new —— 立即中断本轮并生效；丢掉未做完的动作与已排队后续输入
 *  - immediate：只读查看 —— 立刻执行且不打断当前回复
 *  - defer：写 settings、带选择器、改上下文（/compact /rewind 等）—— 排到回合末尾
 *
 * 同名命令按参数形态分类，不按命令名一刀切。
 */
export type MidTurnSlashPolicy = "interrupt" | "immediate" | "defer";

/** 只读查看：立即执行、不打断。带会改状态的子命令时不要放这里。 */
const IMMEDIATE = new Set([
  "status",
  "cost",
  "context",
  "help",
  "?",
  "sessions",
  "peers",
  "tools",
  "mcp",
  "hooks",
  "why",
  "todos",
  "last",
  "checkpoints",
  "history",
  "env",
  "doctor",
  "checkup",
  "skills",
  "agents",
]);

/**
 * 无参时会开选择器（TTY）或列出可选值。
 * 合同：带选择器的命令排到回合末尾 —— 即使无参语义是「查看」。
 */
const PICKER_WHEN_BARE = new Set([
  "tier",
  "provider",
  "model",
  "theme",
  "output-style",
  "advisor",
]);

export function classifyMidTurnSlash(line: string): MidTurnSlashPolicy {
  const trimmed = line.trim();
  if (!trimmed.startsWith("/")) return "defer";
  const body = trimmed.slice(1).trim();
  if (body === "") return "defer";
  const [rawName, ...rest] = body.split(/\s+/);
  const name = (rawName ?? "").toLowerCase();
  const arg = rest.join(" ").trim();

  if (name === "resume" || name === "clear" || name === "new") return "interrupt";

  // /tasks 无参 = 列表；带 cancel 等子命令 = 改状态
  if (name === "tasks") return arg === "" ? "immediate" : "defer";
  // /plugin 无参、list、info = 只读查看；install/enable/disable/update/remove 等会改插件状态
  if (name === "plugin") {
    const sub = (rest[0] ?? "").toLowerCase();
    return sub === "" || sub === "list" || sub === "info" ? "immediate" : "defer";
  }
  // /export 会在 .neo/exports 写 markdown 文件 → 排到回合末尾
  // /ps 无参或纯列表 = 查看；kill/stop = 改状态
  if (name === "ps") return /\b(kill|stop)\b/i.test(arg) ? "defer" : "immediate";

  if (PICKER_WHEN_BARE.has(name)) return "defer";
  if (IMMEDIATE.has(name)) return "immediate";
  return "defer";
}
