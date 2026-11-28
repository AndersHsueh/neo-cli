#!/usr/bin/env bun
/**
 * GitHub Action 的执行入口（由 action.yml 调用）。
 *
 * 流程：读 webhook payload → 判定是否触发 → 生成 settings.json →
 *       跑 `neo -p ... --output-format stream-json -y` → 解析结果 → 写 GITHUB_OUTPUT。
 *
 * 设计取舍：所有可测逻辑都在 src/github/*.ts 的纯函数里；本脚本只做 I/O 编排。
 */
import { existsSync, readFileSync, appendFileSync } from "node:fs";
import { resolve, dirname } from "node:path";

import { parseGithubEvent, resolveMode } from "../src/github/parseEvent.ts";
import { buildPrompt } from "../src/github/prompt.ts";
import { writeSettings } from "../src/github/settings.ts";
import { parseStreamJson, exitCodeFor } from "../src/github/result.ts";

function env(name: string): string {
  return process.env[name] ?? "";
}

function log(msg: string): void {
  console.log(`[neo-action] ${msg}`);
}

function setOutput(key: string, value: string): void {
  const out = env("GITHUB_OUTPUT");
  if (!out) return;
  // 多行值用 heredoc 分隔符；单行直接写。
  if (value.includes("\n")) {
    const delimiter = `NEO_EOF_${Math.random().toString(36).slice(2)}`;
    appendFileSync(out, `${key}<<${delimiter}\n${value}\n${delimiter}\n`, "utf8");
  } else {
    appendFileSync(out, `${key}=${value}\n`, "utf8");
  }
}

/** 把 settings.json 加进本 checkout 的本地 exclude，防止模型 git add -A 时误提交。 */
function excludeSettingsFromGit(cwd: string): void {
  try {
    const excl = resolve(cwd, ".git/info/exclude");
    if (!existsSync(dirname(excl))) return;
    const line = "\n# neo github action runtime config\nsettings.json\n";
    const current = existsSync(excl) ? readFileSync(excl, "utf8") : "";
    if (!current.includes("settings.json")) appendFileSync(excl, line, "utf8");
  } catch {
    // 非致命：worktree 的 .git 是文件而非目录时会走到这里，忽略即可。
  }
}

/** 给触发评论加个 👀，表示已接单；失败不影响主流程。 */
function ackReaction(repository: string, commentId: string | null, isReview: boolean): void {
  if (!commentId || !repository) return;
  const kind = isReview ? "pulls/comments" : "issues/comments";
  try {
    const proc = Bun.spawnSync(
      [
        "gh",
        "api",
        `repos/${repository}/${kind}/${commentId}/reactions`,
        "-f",
        "content=eyes",
        "--silent",
      ],
      { stdout: "ignore", stderr: "ignore" },
    );
    if (proc.exitCode === 0) log("已给触发评论加 👀");
  } catch {
    // gh 不可用 / 无权限 —— best effort。
  }
}

async function main(): Promise<number> {
  const eventName = env("GITHUB_EVENT_NAME");
  const eventPath = env("GITHUB_EVENT_PATH");
  const cwd = env("GITHUB_WORKSPACE") || process.cwd();
  const actionPath = env("NEO_ACTION_PATH") || process.cwd();

  let payload: Record<string, unknown> = {};
  if (eventPath && existsSync(eventPath)) {
    try {
      payload = JSON.parse(readFileSync(eventPath, "utf8"));
    } catch (e) {
      log(`无法解析 GITHUB_EVENT_PATH：${e instanceof Error ? e.message : String(e)}`);
      return 1;
    }
  } else {
    log("GITHUB_EVENT_PATH 不存在，按空的 workflow_dispatch payload 处理");
  }

  // workflow_dispatch：action 的 inputs（prompt / issue-number）以 INPUT_* 环境变量
  // 送达，而 GitHub 的 dispatch payload 里只有调用 workflow 自己声明的 inputs。
  // 把 action inputs 合并进 payload.inputs，让 parseGithubEvent 有一个统一入口。
  if (eventName === "workflow_dispatch") {
    const inputs = (payload["inputs"] as Record<string, unknown> | undefined) ?? {};
    if (env("INPUT_PROMPT")) inputs["prompt"] = env("INPUT_PROMPT");
    if (env("INPUT_ISSUE_NUMBER")) inputs["issue_number"] = env("INPUT_ISSUE_NUMBER");
    if (env("INPUT_MODE")) inputs["mode"] = env("INPUT_MODE");
    payload["inputs"] = inputs;
  }

  const parsed = parseGithubEvent(eventName, payload, {
    triggerWord: env("INPUT_TRIGGER_WORD") || undefined,
  });
  if (!parsed.shouldRun || !parsed.context) {
    log(`跳过：${parsed.skipReason ?? "未满足触发条件"}`);
    setOutput("ran", "false");
    setOutput("summary", `skipped: ${parsed.skipReason ?? "not triggered"}`);
    return 0;
  }
  const ctx = parsed.context;
  const mode = resolveMode(ctx, env("INPUT_MODE") || null);
  log(`触发成功：event=${eventName} mode=${mode} #${ctx.number ?? "?"}`);
  setOutput("ran", "true");
  setOutput("mode", mode);

  ackReaction(ctx.repository, ctx.commentId, ctx.review !== null);
  excludeSettingsFromGit(cwd);

  const settings = writeSettings(cwd, {
    NEO_API_KEY: env("NEO_API_KEY") || undefined,
    NEO_BASE_URL: env("NEO_BASE_URL") || undefined,
    NEO_MODEL: env("NEO_MODEL") || undefined,
    NEO_PROVIDER: env("NEO_PROVIDER") || undefined,
    NEO_TIER: env("NEO_TIER") || undefined,
    NEO_CLASSIFIER_MODEL: env("NEO_CLASSIFIER_MODEL") || undefined,
  });
  log(`已生成 settings.json（${settings.path}，密钥不打印）`);

  const prompt = buildPrompt(ctx, mode);
  const entry = resolve(actionPath, "src/index.ts");
  log(`启动 neo -p（${mode}，提示词 ${prompt.length} 字符）`);

  let stdout = "";
  let stderrTail = "";
  let spawnCode = 1;
  try {
    const proc = Bun.spawn(["bun", "run", entry, "-p", prompt, "--output-format", "stream-json", "-y"], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env },
    });
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    stdout = out;
    stderrTail = err.slice(-4000);
    spawnCode = await proc.exited;
  } catch (e) {
    log(`neo 进程启动失败：${e instanceof Error ? e.message : String(e)}`);
    if (stderrTail) log(`stderr（尾部）：\n${stderrTail}`);
    setOutput("status", "failed");
    setOutput("summary", `neo 进程启动失败：${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }

  const lines = stdout.split("\n");
  const result = parseStreamJson(lines);
  const code = exitCodeFor(result, spawnCode);
  log(`neo 结束：exit=${spawnCode} status=${result.status ?? "(none)"} provider=${result.provider ?? "?"} model=${result.model ?? "?"}`);

  setOutput("status", result.status ?? (code === 0 ? "completed" : "failed"));
  setOutput("exit_code", String(code));
  setOutput("summary", result.summary || result.error || stderrTail.trim() || "(无摘要)");
  if (result.error) log(`错误：${result.error.slice(0, 1000)}`);

  // 把 stream-json 原文写到 runner 临时文件，便于失败时排查（不进仓库）。
  const rawPath = env("RUNNER_TEMP");
  if (rawPath) {
    try {
      const { writeFileSync } = await import("node:fs");
      writeFileSync(resolve(rawPath, "neo-stream-json.jsonl"), stdout, "utf8");
      log("原始事件已写至 $RUNNER_TEMP/neo-stream-json.jsonl");
    } catch {
      // 非致命。
    }
  }

  return code;
}

const code = await main();
process.exit(code);
