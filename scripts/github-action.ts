#!/usr/bin/env bun
/**
 * GitHub Action 的执行入口（由 action.yml 调用）。
 *
 * 流程：读 webhook payload → 判定是否触发（含 actor 白名单）→ 把 settings.json 写进
 *       action 源码目录（loadConfig 的 packageRoot 候选）→ 从中性空目录跑
 *       `neo -C <workspace> -p ... --output-format stream-json -y` → 解析结果 → GITHUB_OUTPUT。
 *
 * 安全口径（Boris 复审 #72 + should-fix）：
 *  - settings.json（0600）写到 action 源码目录 —— 它是 loadConfig 的 packageRoot() 固定候选，
 *    不进 GITHUB_WORKSPACE，也不是子进程的 cwd（cwd 用 $RUNNER_TEMP 下的中性空目录）。
 *  - 子进程 env 剥离 NEO_API_KEY / NEO_BASE_URL / NEO_ACTION_PATH —— 密钥既不在 env 里，
 *    配置路径也不通过 env 暴露给 agent 的 shell。
 *  - agent 的工作根由 -C workspace 指定：shell / 文件工具的相对路径都落在目标仓库。
 *  - 诚实的边界：agent 仍可用绝对路径猜到 action 目录并读到 settings.json；本方案防的是
 *    「密钥出现在仓库文件 / cwd / 子进程 env」，不是把密钥变成绝对不可读。
 *  - 触发词带边界、只 created/opened、actor 白名单。
 *
 * 设计取舍：所有可测逻辑都在 src/github/*.ts 的纯函数里；本脚本只做 I/O 编排。
 */
import { existsSync, readFileSync, appendFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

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

/** 逗号分隔的 actor 白名单；空串 = 不追加。 */
function actorList(name: string): string[] {
  return env(name)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

async function main(): Promise<number> {
  const eventName = env("GITHUB_EVENT_NAME");
  const eventPath = env("GITHUB_EVENT_PATH");
  // workdir 输入：相对 GITHUB_WORKSPACE 的子目录，作为 neo 的 -C 工作根。
  const workspace = resolve(env("GITHUB_WORKSPACE") || process.cwd(), env("NEO_ACTION_WORKDIR") || ".");
  // action 源码目录（github.action_path）：settings 写这里、spawn cwd 也在这里。
  // 它在 workspace 之外，且不在目标仓库的 git 树里。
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

  // workflow_dispatch：action 的 inputs 以 INPUT_* 环境变量送达，合并进 payload.inputs。
  if (eventName === "workflow_dispatch") {
    const inputs = (payload["inputs"] as Record<string, unknown> | undefined) ?? {};
    if (env("INPUT_PROMPT")) inputs["prompt"] = env("INPUT_PROMPT");
    if (env("INPUT_ISSUE_NUMBER")) inputs["issue_number"] = env("INPUT_ISSUE_NUMBER");
    if (env("INPUT_MODE")) inputs["mode"] = env("INPUT_MODE");
    payload["inputs"] = inputs;
  }

  const parsed = parseGithubEvent(eventName, payload, {
    triggerWord: env("INPUT_TRIGGER_WORD") || undefined,
    allowedActors: actorList("INPUT_ALLOWED_ACTORS"),
    actor: env("GITHUB_ACTOR"),
  });
  if (!parsed.shouldRun || !parsed.context) {
    log(`跳过：${parsed.skipReason ?? "未满足触发条件"}`);
    setOutput("ran", "false");
    setOutput("summary", `skipped: ${parsed.skipReason ?? "not triggered"}`);
    return 0;
  }
  const ctx = parsed.context;
  const mode = resolveMode(ctx, env("INPUT_MODE") || null);
  log(`触发成功：event=${eventName} mode=${mode} #${ctx.number ?? "?"} actor=${ctx.actorLogin}`);
  setOutput("ran", "true");
  setOutput("mode", mode);

  ackReaction(ctx.repository, ctx.commentId, ctx.review !== null);

  // settings 写到 action 源码目录 —— 它是 neo loadConfig 的 packageRoot() 固定候选，
  // 不进 GITHUB_WORKSPACE，也不是子进程 cwd。
  const settings = writeSettings(actionPath, {
    NEO_API_KEY: env("NEO_API_KEY") || undefined,
    NEO_BASE_URL: env("NEO_BASE_URL") || undefined,
    NEO_MODEL: env("NEO_MODEL") || undefined,
    NEO_PROVIDER: env("NEO_PROVIDER") || undefined,
    NEO_TIER: env("NEO_TIER") || undefined,
    NEO_CLASSIFIER_MODEL: env("NEO_CLASSIFIER_MODEL") || undefined,
  });
  log(`已生成 settings.json（${settings.path}，action 目录内、非 cwd，权限 0600；密钥不打印）`);

  // 子进程 cwd 用中性空目录：agent 的 pwd 不再是密钥所在目录。
  const runDir = resolve(env("RUNNER_TEMP") || actionPath, "neo-github-action-run");
  mkdirSync(runDir, { recursive: true });

  const prompt = buildPrompt(ctx, mode);
  const entry = resolve(actionPath, "src/index.ts");
  log(`启动 neo -C ${workspace} -p（${mode}，提示词 ${prompt.length} 字符）`);

  let stdout = "";
  let stderrTail = "";
  let spawnCode = 1;
  try {
    // cwd=中性空目录 → agent 的 pwd 不是密钥目录；loadConfig 仍按 packageRoot() 候选
    // 命中 action 目录里的 settings.json。-C=workspace → agent 工作根仍是目标仓库。
    // env 剥离密钥与配置路径：agent 的 shell 子进程都看不到。
    const childEnv = { ...process.env };
    delete childEnv["NEO_API_KEY"];
    delete childEnv["NEO_BASE_URL"];
    delete childEnv["NEO_ACTION_PATH"];
    const proc = Bun.spawn(
      ["bun", "run", entry, "-C", workspace, "-p", prompt, "--output-format", "stream-json", "-y"],
      {
        cwd: runDir,
        stdout: "pipe",
        stderr: "pipe",
        env: childEnv,
      },
    );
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

  // 原始事件写到 runner 临时目录（不在仓库里），便于失败排查。
  const rawPath = env("RUNNER_TEMP");
  if (rawPath) {
    try {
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
