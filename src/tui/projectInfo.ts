/**
 * tui/projectInfo.ts — 从当前工作目录探测项目名与版本号（供底部状态栏展示）。
 *
 * 探测顺序：package.json → Cargo.toml → pyproject.toml → 目录名兜底（无版本号）。
 * 纯只读、出错静默回退，绝不阻断状态栏渲染。
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

export interface ProjectInfo {
  name: string;
  version: string | null;
}

function cleanVersion(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().replace(/^v/i, "");
  return v !== "" ? v : null;
}

function cleanName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const n = raw.trim();
  return n !== "" ? n : null;
}

function parseTomlSection(text: string, sectionHeader: string): { name: string | null; version: string | null } {
  const lines = text.split(/\r?\n/);
  let inSection = false;
  let name: string | null = null;
  let version: string | null = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      inSection = line === `[${sectionHeader}]`;
      continue;
    }
    if (!inSection) continue;
    const nm = /^name\s*=\s*["']([^"']+)["']/.exec(line);
    if (nm && !name) name = cleanName(nm[1]);
    const vm = /^version\s*=\s*["']([^"']+)["']/.exec(line);
    if (vm && !version) version = cleanVersion(vm[1]);
  }
  return { name, version };
}

/** 探测 cwd 对应项目的名称与版本；没有任何清单文件时回退目录名且 version=null。 */
export function detectProjectInfo(cwd: string): ProjectInfo {
  const fallbackName = basename(cwd.replace(/[\\/]+$/, "")) || cwd;

  const pkgPath = join(cwd, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
      const name = cleanName(parsed["name"]) ?? fallbackName;
      const version = cleanVersion(parsed["version"]);
      return { name, version };
    } catch {
      // 损坏的 JSON 静默回退
    }
  }

  const cargoPath = join(cwd, "Cargo.toml");
  if (existsSync(cargoPath)) {
    try {
      const { name, version } = parseTomlSection(readFileSync(cargoPath, "utf8"), "package");
      return { name: name ?? fallbackName, version };
    } catch {
      // 忽略读错
    }
  }

  const pyPath = join(cwd, "pyproject.toml");
  if (existsSync(pyPath)) {
    try {
      const text = readFileSync(pyPath, "utf8");
      const proj = parseTomlSection(text, "project");
      if (proj.name || proj.version) return { name: proj.name ?? fallbackName, version: proj.version };
      const poetry = parseTomlSection(text, "tool.poetry");
      if (poetry.name || poetry.version) return { name: poetry.name ?? fallbackName, version: poetry.version };
    } catch {
      // 忽略读错
    }
  }

  return { name: fallbackName, version: null };
}

/** 格式化状态栏左端项目标识，例如 `acme-api v1.4.2` 或 `notes`。 */
export function formatProjectLabel(cwd: string): string {
  const info = detectProjectInfo(cwd);
  return info.version ? `${info.name} v${info.version}` : info.name;
}
