/**
 * issue #178：neo 发起的删除默认移走，覆盖写先留底。
 *
 * 执行层兜底，不靠提示词自觉：
 *  - shell / monitor 把 rm、find、cp、ssh 换成守卫脚本；
 *  - 没有系统垃圾桶时落到该机器的 ~/temp/neo-trash/，并记下原路径；
 *  - 真正 unlink 只在用户明文点名清理 ~/temp 里的具体文件时发生；
 *  - 移动或留底失败就停，不改回直接删除。
 *
 * 拦不住的路径见 docs/trash-guard-178-prd.md。用户自己敲的 `!cmd` 不走这里。
 */
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { contentText, type Message } from "./llm.ts";
import { toolTmpDir } from "./runtimeTmp.ts";
import type { ShellKind } from "./shell.ts";

export class TrashGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TrashGuardError";
  }
}

function sourceDir(): string {
  return join(import.meta.dir, "trash-guard");
}

export function trashGuardRoot(): string {
  return join(toolTmpDir(), "trash-guard");
}

export function trashGuardBin(): string {
  return join(trashGuardRoot(), "bin");
}

function installFile(src: string, dest: string, mode: number): void {
  mkdirSync(dirname(dest), { recursive: true });
  const next = readFileSync(src);
  if (existsSync(dest)) {
    try {
      const prev = readFileSync(dest);
      if (prev.equals(next)) {
        chmodSync(dest, mode);
        return;
      }
    } catch {
      /* rewrite */
    }
  }
  writeFileSync(dest, next);
  chmodSync(dest, mode);
}

/** 把守卫脚本落到运行时目录。失败抛错，调用方不得改回直接删除。 */
export function ensureTrashGuardInstalled(): { root: string; bin: string } {
  const srcRoot = sourceDir();
  const root = trashGuardRoot();
  const bin = trashGuardBin();
  mkdirSync(bin, { recursive: true });
  installFile(join(srcRoot, "neo-trash-lib.sh"), join(root, "neo-trash-lib.sh"), 0o644);
  for (const name of ["rm", "find", "cp", "ssh"] as const) {
    installFile(join(srcRoot, name), join(bin, name), 0o755);
  }
  return { root, bin };
}

function shQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function fishQuote(value: string): string {
  return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
}

/** 用户原文上限，避免把几十 KB 粘贴塞进命令行触发 ARG_MAX。 */
export const USER_TEXT_LIMIT = 4096;

export function clipUserText(text: string): string {
  return text.length <= USER_TEXT_LIMIT ? text : text.slice(0, USER_TEXT_LIMIT);
}

export interface GuardWrapInput {
  command: string;
  kind: ShellKind;
  userText?: string;
}

export interface GuardWrapResult {
  command: string;
  env: Record<string, string>;
}

/** 给 neo 发起的 shell 命令套上 PATH 守卫。登录 preamble 之后仍要再前置一次 PATH。 */
export function wrapAgentShellCommand(input: GuardWrapInput): GuardWrapResult {
  const { bin } = ensureTrashGuardInstalled();
  const userText = clipUserText(input.userText ?? "");
  const env = {
    NEO_TRASH: "1",
    NEO_TRASH_GUARD_BIN: bin,
    NEO_TRASH_USER_TEXT: userText,
  };
  if (input.kind === "fish") {
    const prefix =
      `set -gx NEO_TRASH 1; ` +
      `set -gx NEO_TRASH_GUARD_BIN ${fishQuote(bin)}; ` +
      `set -gx PATH ${fishQuote(bin)} \$PATH; `;
    return { command: `${prefix}${input.command}`, env };
  }
  if (input.kind === "pwsh" || input.kind === "powershell" || input.kind === "cmd") {
    // Windows 本轮不改写命令；覆盖留底仍由 write_file / edit_file 负责。
    return { command: input.command, env };
  }
  const prefix =
    `NEO_TRASH=1; NEO_TRASH_GUARD_BIN=${shQuote(bin)}; ` +
    `PATH=${shQuote(bin)}:\$PATH; export NEO_TRASH NEO_TRASH_GUARD_BIN PATH; `;
  return { command: `${prefix}${input.command}`, env };
}

export function lastHumanText(messages: readonly Message[], prompt?: string): string {
  if (prompt && prompt.trim() !== "") return prompt;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "user") continue;
    const text = contentText(m.content);
    if (text && text.trim() !== "") return text;
  }
  return "";
}

function trashHome(): string {
  const home = process.env["HOME"];
  if (home && home.trim() !== "") return home;
  return homedir();
}

function encodePath(absPath: string): string {
  return encodeURIComponent(absPath);
}

function neoTrashRoot(): string {
  return join(trashHome(), "temp", "neo-trash");
}

function stampUtc(): string {
  return new Date().toISOString().replaceAll("-", "").replaceAll(":", "").replace(/\.\d+Z$/, "Z");
}

function uniqueDestDir(root: string, absPath: string): string {
  const base = `${stampUtc()}--${encodePath(absPath)}`;
  let dest = join(root, base);
  let n = 0;
  while (existsSync(dest)) {
    n += 1;
    dest = join(root, `${base}--${n}`);
  }
  return dest;
}

/**
 * 覆盖写之前复制旧内容到 ~/temp/neo-trash/。失败抛 TrashGuardError，调用方不得继续写。
 * 文件不存在则什么都不做。
 */
export function backupBeforeOverwrite(absPath: string): void {
  const path = resolve(absPath);
  if (!existsSync(path)) return;
  let st;
  try {
    st = statSync(path);
  } catch (e) {
    throw new TrashGuardError(`覆盖前留底失败：无法读取 ${path}（${(e as Error).message}）`);
  }
  const root = neoTrashRoot();
  try {
    mkdirSync(root, { recursive: true });
  } catch (e) {
    throw new TrashGuardError(`覆盖前留底失败：无法创建 ${root}（${(e as Error).message}）。未改动 ${path}`);
  }
  const destDir = uniqueDestDir(root, path);
  try {
    mkdirSync(destDir, { recursive: true });
    const dest = join(destDir, basename(path));
    if (st.isDirectory()) cpSync(path, dest, { recursive: true });
    else copyFileSync(path, dest);
    writeFileSync(join(destDir, ".neo-origin"), `${path}\n`, "utf8");
  } catch (e) {
    throw new TrashGuardError(`覆盖前留底失败：${path}（${(e as Error).message}）。未改动原文件`);
  }
}
