/**
 * issue #103：/automation 命令解析与展示（纯函数，便于单测）。
 *
 * 形态：
 *  /automation                          列出
 *  /automation add <名称> --every 2h [--cwd <目录>] -- <提示>
 *  /automation add <名称> --cron "0 9 * * 1-5" [--cwd <目录>] -- <提示>
 *  /automation pause|resume|rm <id>
 *  /automation runs [id]
 *  /automation daemon start|stop|status
 */
import { fitAfterPrefix } from "../ui/theme.ts";
import { describeSchedule, nextRunAfter } from "./schedule.ts";
import type { Automation, AutomationRun, AutomationState } from "./types.ts";

export type ParsedAutomationCommand =
  | { kind: "list" }
  | { kind: "help" }
  | {
      kind: "add";
      name: string;
      every?: string;
      cron?: string;
      cwd?: string;
      prompt: string;
    }
  | { kind: "set"; action: "pause" | "resume"; id: string }
  | { kind: "remove"; id: string }
  | { kind: "runs"; id?: string }
  | { kind: "daemon"; action: "start" | "stop" | "status" }
  | { kind: "error"; message: string };

export const AUTOMATION_USAGE =
  "用法：/automation 列表 · /automation add <名称> --every 2h [--cwd <目录>] -- <提示> · " +
  "/automation add <名称> --cron \"0 9 * * 1-5\" -- <提示> · " +
  "/automation pause|resume|rm <id> · /automation runs [id] · /automation daemon start|stop|status";

export function parseAutomationCommand(arg: string): ParsedAutomationCommand {
  const text = arg.trim();
  if (text === "" || text === "list" || text === "ls") return { kind: "list" };
  if (text === "help" || text === "?") return { kind: "help" };
  const [head, ...rest] = text.split(/\s+/);
  const tail = rest.join(" ").trim();

  if (head === "add") {
    // 用 "--" 分隔提示，提示里允许任意空格与 --flag 字面量。
    const sep = tail.indexOf(" -- ");
    const atStart = tail.startsWith("-- ");
    if (sep === -1 && !atStart) return { kind: "error", message: `缺少 -- 分隔符。${AUTOMATION_USAGE}` };
    const flagPart = atStart ? "" : tail.slice(0, sep);
    const prompt = (atStart ? tail.slice(3) : tail.slice(sep + 4)).trim();
    if (!prompt) return { kind: "error", message: `缺少提示。${AUTOMATION_USAGE}` };
    const nameMatch = /^(\S+)\s+(.*)$/.exec(flagPart);
    const name = nameMatch?.[1] ?? "";
    if (!name) return { kind: "error", message: `缺少任务名称。${AUTOMATION_USAGE}` };
    const flagText = nameMatch?.[2] ?? "";
    const flags: Record<string, string> = {};
    const flagRe = /--(every|cron|cwd)\s+("([^"]*)"|'([^']*)'|(\S+))/g;
    let m: RegExpExecArray | null;
    while ((m = flagRe.exec(flagText)) !== null) {
      flags[m[1] ?? ""] = m[3] ?? m[4] ?? m[5] ?? "";
    }
    const unknown = flagText.replace(flagRe, "").trim();
    if (unknown) return { kind: "error", message: `无法识别的参数：${unknown}。${AUTOMATION_USAGE}` };
    return {
      kind: "add",
      name,
      ...(flags["every"] ? { every: flags["every"] } : {}),
      ...(flags["cron"] ? { cron: flags["cron"] } : {}),
      ...(flags["cwd"] ? { cwd: flags["cwd"] } : {}),
      prompt,
    };
  }
  if (head === "pause" || head === "resume") {
    if (!tail) return { kind: "error", message: `缺少任务 id。${AUTOMATION_USAGE}` };
    return { kind: "set", action: head, id: tail };
  }
  if (head === "rm" || head === "remove" || head === "del") {
    if (!tail) return { kind: "error", message: `缺少任务 id。${AUTOMATION_USAGE}` };
    return { kind: "remove", id: tail };
  }
  if (head === "runs") return { kind: "runs", ...(tail ? { id: tail } : {}) };
  if (head === "daemon") {
    if (tail === "start" || tail === "stop" || tail === "status") return { kind: "daemon", action: tail };
    return { kind: "error", message: `daemon 只支持 start / stop / status。${AUTOMATION_USAGE}` };
  }
  return { kind: "error", message: `未知子命令 /automation ${head}。${AUTOMATION_USAGE}` };
}

function whenLabel(a: Automation, now: number): string {
  if (!a.enabled) return "已暂停";
  const secs = Math.max(0, Math.round((a.nextRunAt - now) / 1000));
  return `${secs}s 后`;
}

export function formatAutomationList(state: AutomationState, now: number, width?: number): string[] {
  if (state.automations.length === 0) {
    return ["当前没有本地定时任务（/automation add <名称> --every 2h -- <提示> 创建）"];
  }
  return state.automations.map((a) => {
    const flag = a.enabled ? "●" : "○";
    const prefix = `${flag} ${a.id}  ${a.name} · ${describeSchedule(a.schedule)} · ${whenLabel(a, now)} · `;
    return `${prefix}${fitAfterPrefix(prefix, a.prompt, width)}`;
  });
}

export function formatAutomationRuns(runs: AutomationRun[], width?: number): string[] {
  if (runs.length === 0) return ["暂无运行记录"];
  // 只展示最近 20 条。这是条数上限，不是按码元截文案。
  return runs.slice(0, 20).map((r) => {
    const at = new Date(r.startedAt).toLocaleString();
    const mark = r.status === "ok" ? "✓" : r.status === "error" ? "✖" : "…";
    const prefix = `${mark} ${at}  ${r.automationId}  exit=${r.exitCode ?? "-"}  `;
    const tail = r.error || r.output.split("\n").slice(-1)[0] || "";
    return `${prefix}${fitAfterPrefix(prefix, tail, width)}`;
  });
}

/** add 成功后算首次触发时间；cron 无匹配时返回 null（由调用方报错）。 */
export function firstRunAt(
  schedule: Automation["schedule"],
  now: number,
): number | null {
  return nextRunAfter(schedule, now, now);
}
