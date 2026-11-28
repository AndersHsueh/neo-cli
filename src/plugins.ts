/**
 * 插件包与安装管理（issue #38）。
 *
 * 一个插件包 = 一个 git 仓库，根目录放 neo-plugin.json，声明 skills / hooks /
 * mcpServers 三类资产。本模块负责：清单解析与校验、安装状态读写、git 安装/更新/
 * 卸载，以及把已启用插件的资产展开成「原始数据」交给既有加载器解析。
 *
 * 两条硬约束：
 *  1. **不做运行时循环依赖**：本模块不 import config.ts 的运行时函数。hooks/MCP
 *     的 parser 留在 config.ts 调用，plugins 只吐展开后的原始对象。
 *  2. **store 路径必须注入**：默认 ~/.neo/plugins，但每个入口都从 opts.store 读，
 *     测试用沙箱路径，绝不写用户真实目录。
 *
 * 与技能/hooks/MCP 加载器的关系见 docs/plugin-system-prd.md。
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { writeFileSync } from "node:fs";

/** 原子写 JSON（tmp + rename），与 mailbox/state.ts 同口径；内联以避免跨模块依赖。 */
function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  try {
    renameSync(tmp, path);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* best-effort */
    }
    throw e;
  }
}

const MANIFEST_FILE = "neo-plugin.json";
const STATE_FILE = "installed.json";
const STATE_VERSION = 1;
const PLUGIN_DIR_TOKEN = "${PLUGIN_DIR}";

/** 插件名白名单：同时作为安装目录名，禁止 . 与 .. 及路径分隔符。 */
const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

export function isValidPluginName(name: string): boolean {
  return NAME_RE.test(name);
}

export interface PluginManifest {
  name: string;
  version: string;
  description?: string;
  author?: string;
  /** 相对插件根的技能父目录（内含 <skill>/SKILL.md）。 */
  skills: string[];
  hooks?: unknown;
  mcpServers?: unknown;
}

export interface InstalledPlugin {
  name: string;
  /** 安装来源：git URL 或本地路径原文。 */
  source: string;
  version: string;
  enabled: boolean;
  installedAt: string;
  updatedAt?: string;
  dir: string;
}

export interface PluginStoreState {
  version: number;
  plugins: Record<string, InstalledPlugin>;
}

export interface PluginScanOptions {
  store: string;
  safeMode?: boolean;
}

export interface PluginAssets {
  /** 已展开为绝对路径的技能父目录，追加进 cfg.skillsExtraPaths。 */
  skillsExtraPaths: string[];
  /** 每个元素是一份展开后的 hooks 原始对象，交给 parseHooksConfig。 */
  hooksRaw: unknown[];
  /** 每个元素是一份展开后的 mcpServers 原始对象，交给 parseMcpServers。 */
  mcpServersRaw: unknown[];
  /** 贡献了资产的启用插件名（用于诊断展示）。 */
  sources: string[];
}

export function emptyPluginAssets(): PluginAssets {
  return { skillsExtraPaths: [], hooksRaw: [], mcpServersRaw: [], sources: [] };
}

export function defaultPluginsStore(): string {
  return join(homedir(), ".neo", "plugins");
}

export function installedStatePath(store: string): string {
  return join(store, STATE_FILE);
}

export function pluginDir(store: string, name: string): string {
  return join(store, name);
}

/** 目录是否落在 store 之内（防篡改 state.dir 指向外部路径）。 */
function insideStore(store: string, dir: string): boolean {
  const r = relative(resolve(store), resolve(dir));
  return r !== "" && r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r);
}

/* ------------------------------------------------------------------ */
/* 清单解析与校验                                                      */
/* ------------------------------------------------------------------ */

export type ManifestResult =
  | { ok: true; manifest: PluginManifest }
  | { ok: false; error: string };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** 解析 neo-plugin.json 文本。字段非法一律报错，不静默丢弃。 */
export function parseManifest(text: string): ManifestResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { ok: false, error: `清单不是合法 JSON：${(e as Error).message}` };
  }
  if (!isRecord(raw)) return { ok: false, error: "清单顶层必须是对象。" };

  const name = typeof raw["name"] === "string" ? raw["name"].trim() : "";
  if (!isValidPluginName(name)) {
    return { ok: false, error: `插件名非法 "${name}"（只允许小写字母/数字/连字符，且以字母数字开头）。` };
  }
  const version = typeof raw["version"] === "string" ? raw["version"].trim() : "";
  if (!version) return { ok: false, error: "清单缺少非空 version。" };

  const skillsRaw = raw["skills"];
  const skills: string[] = [];
  if (skillsRaw !== undefined && skillsRaw !== null) {
    if (!Array.isArray(skillsRaw)) return { ok: false, error: "skills 必须是字符串数组。" };
    for (const s of skillsRaw) {
      if (typeof s !== "string" || s.trim() === "") {
        return { ok: false, error: "skills 含有非字符串或空条目。" };
      }
      skills.push(s.trim());
    }
  }

  if (raw["hooks"] !== undefined && !isRecord(raw["hooks"]) && !Array.isArray(raw["hooks"])) {
    return { ok: false, error: "hooks 必须是对象或数组。" };
  }
  if (
    raw["mcpServers"] !== undefined &&
    !isRecord(raw["mcpServers"]) &&
    !Array.isArray(raw["mcpServers"])
  ) {
    return { ok: false, error: "mcpServers 必须是对象或数组。" };
  }

  return {
    ok: true,
    manifest: {
      name,
      version,
      ...(typeof raw["description"] === "string" ? { description: raw["description"] } : {}),
      ...(typeof raw["author"] === "string" ? { author: raw["author"] } : {}),
      skills,
      ...(raw["hooks"] !== undefined ? { hooks: raw["hooks"] } : {}),
      ...(raw["mcpServers"] !== undefined ? { mcpServers: raw["mcpServers"] } : {}),
    },
  };
}

/** 读取插件目录下的清单。 */
export function readManifest(dir: string): ManifestResult {
  const file = join(dir, MANIFEST_FILE);
  if (!existsSync(file)) return { ok: false, error: `插件目录缺少 ${MANIFEST_FILE}：${dir}` };
  try {
    return parseManifest(readFileSync(file, "utf8"));
  } catch (e) {
    return { ok: false, error: `读取清单失败：${(e as Error).message}` };
  }
}

/** 校验清单里的 skills 相对路径不越出插件根，返回绝对路径。 */
export function resolveSkillDirs(dir: string, manifest: PluginManifest): string[] {
  const root = resolve(dir);
  const out: string[] = [];
  for (const rel of manifest.skills) {
    const target = isAbsolute(rel) ? resolve(rel) : resolve(root, rel);
    const r = relative(root, target);
    if (r === ".." || r.startsWith(`..${sep}`) || isAbsolute(r)) {
      throw new Error(`技能路径 "${rel}" 越出插件根。`);
    }
    out.push(target);
  }
  return [...new Set(out)];
}

/* ------------------------------------------------------------------ */
/* 占位符展开                                                          */
/* ------------------------------------------------------------------ */

/** 递归把所有字符串里的 ${PLUGIN_DIR} 替换为插件绝对目录。 */
export function expandPluginDir(value: unknown, dir: string): unknown {
  if (typeof value === "string") return value.split(PLUGIN_DIR_TOKEN).join(dir);
  if (Array.isArray(value)) return value.map((v) => expandPluginDir(v, dir));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = expandPluginDir(v, dir);
    return out;
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* 安装状态                                                            */
/* ------------------------------------------------------------------ */

export function emptyState(): PluginStoreState {
  return { version: STATE_VERSION, plugins: {} };
}

/** 读 installed.json；缺失/损坏返回空状态，不抛错（插件是增强项）。 */
export function readState(store: string): PluginStoreState {
  const file = installedStatePath(store);
  if (!existsSync(file)) return emptyState();
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!isRecord(raw) || !isRecord(raw["plugins"])) return emptyState();
    const plugins: Record<string, InstalledPlugin> = {};
    for (const [name, v] of Object.entries(raw["plugins"])) {
      if (!isRecord(v) || !isValidPluginName(name)) continue;
      const dir = typeof v["dir"] === "string" ? v["dir"] : pluginDir(store, name);
      plugins[name] = {
        name,
        source: typeof v["source"] === "string" ? v["source"] : "",
        version: typeof v["version"] === "string" ? v["version"] : "",
        enabled: v["enabled"] !== false,
        installedAt: typeof v["installedAt"] === "string" ? v["installedAt"] : "",
        ...(typeof v["updatedAt"] === "string" ? { updatedAt: v["updatedAt"] } : {}),
        dir,
      };
    }
    return { version: STATE_VERSION, plugins };
  } catch {
    return emptyState();
  }
}

export function writeState(store: string, state: PluginStoreState): void {
  writeJsonAtomic(installedStatePath(store), state);
}

/* ------------------------------------------------------------------ */
/* 资产收集（供 config.ts 合并）                                       */
/* ------------------------------------------------------------------ */

/**
 * 扫描已启用插件，返回展开后的原始资产。不调用任何 parser，避免运行时循环依赖。
 * safeMode 或 store 不存在时返回空资产。
 */
export function collectEnabledPluginAssets(opts: PluginScanOptions): PluginAssets {
  const out = emptyPluginAssets();
  if (opts.safeMode) return out;
  const state = readState(opts.store);
  for (const name of Object.keys(state.plugins).sort()) {
    const entry = state.plugins[name]!;
    if (!entry.enabled) continue;
    const dir = entry.dir;
    // 与 removePlugin 同口径：state 可能被篡改，dir 必须仍在 store 内才读取。
    if (!insideStore(opts.store, dir)) continue;
    if (!existsSync(dir)) continue;
    const parsed = readManifest(dir);
    if (!parsed.ok) continue;
    const m = parsed.manifest;
    if (m.name !== name) continue;
    let dirs: string[];
    try {
      dirs = resolveSkillDirs(dir, m);
    } catch {
      dirs = [];
    }
    out.skillsExtraPaths.push(...dirs.filter((d) => existsSync(d)));
    if (m.hooks !== undefined) out.hooksRaw.push(expandPluginDir(m.hooks, dir));
    if (m.mcpServers !== undefined) out.mcpServersRaw.push(expandPluginDir(m.mcpServers, dir));
    out.sources.push(name);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* git 操作与安装管理                                                  */
/* ------------------------------------------------------------------ */

export interface GitResult {
  ok: boolean;
  error?: string;
}

export interface PluginDeps {
  /** 执行 git，返回 { ok, error }。测试可注入，避免依赖真实网络。 */
  git?: (args: string[], cwd: string) => GitResult;
  now?: () => string;
}

function defaultGit(args: string[], cwd: string): GitResult {
  try {
    const p = Bun.spawnSync(["git", ...args], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (p.exitCode === 0) return { ok: true };
    const err = p.stderr.toString().trim().split("\n").slice(-3).join(" ");
    return { ok: false, error: err || `git 退出码 ${p.exitCode}` };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

export interface InstallResult {
  ok: boolean;
  error?: string;
  plugin?: InstalledPlugin;
  /** 清单校验失败等可恢复错误，用于清理临时目录。 */
  tmpDir?: string;
}

/**
 * 从 git URL 或本地路径安装插件。
 * 先 clone 到临时目录，校验清单通过后再原子 rename 到目标目录。
 */
export function installPlugin(store: string, source: string, deps: PluginDeps = {}): InstallResult {
  const git = deps.git ?? defaultGit;
  const now = deps.now ?? (() => new Date().toISOString());
  if (!source.trim()) return { ok: false, error: "缺少安装源（git URL 或本地路径）。" };

  mkdirSync(store, { recursive: true });
  const tmpParent = mkdtempSync(join(store, ".install-"));
  const tmpClone = join(tmpParent, "repo");
  const cloned = git(["clone", "--depth", "1", "--", source, tmpClone], store);
  if (!cloned.ok) {
    rmSync(tmpParent, { recursive: true, force: true });
    return { ok: false, error: `clone 失败：${cloned.error ?? ""}` };
  }
  const parsed = readManifest(tmpClone);
  if (!parsed.ok) {
    rmSync(tmpParent, { recursive: true, force: true });
    return { ok: false, error: parsed.error };
  }
  const name = parsed.manifest.name;
  const state = readState(store);
  if (state.plugins[name]) {
    rmSync(tmpParent, { recursive: true, force: true });
    return { ok: false, error: `插件 "${name}" 已安装；先 /plugin remove ${name}。` };
  }
  const target = pluginDir(store, name);
  if (existsSync(target)) {
    rmSync(tmpParent, { recursive: true, force: true });
    return { ok: false, error: `目标目录已存在：${target}` };
  }
  try {
    renameSync(tmpClone, target);
  } catch (e) {
    rmSync(tmpParent, { recursive: true, force: true });
    return { ok: false, error: `移动到目标目录失败：${(e as Error).message}` };
  }
  rmSync(tmpParent, { recursive: true, force: true });

  const entry: InstalledPlugin = {
    name,
    source: source.trim(),
    version: parsed.manifest.version,
    enabled: true,
    installedAt: now(),
    dir: target,
  };
  state.plugins[name] = entry;
  writeState(store, state);
  return { ok: true, plugin: entry };
}

export interface ToggleResult {
  ok: boolean;
  error?: string;
  plugin?: InstalledPlugin;
}

function mutateInstalled(
  store: string,
  name: string,
  fn: (entry: InstalledPlugin, state: PluginStoreState) => void,
): ToggleResult {
  const state = readState(store);
  const entry = state.plugins[name];
  if (!entry) return { ok: false, error: `插件 "${name}" 未安装。` };
  fn(entry, state);
  writeState(store, state);
  return { ok: true, plugin: entry };
}

export function setPluginEnabled(store: string, name: string, enabled: boolean): ToggleResult {
  return mutateInstalled(store, name, (entry) => {
    entry.enabled = enabled;
  });
}

export function updatePlugin(
  store: string,
  name: string,
  deps: PluginDeps = {},
): ToggleResult {
  const git = deps.git ?? defaultGit;
  const now = deps.now ?? (() => new Date().toISOString());
  const state = readState(store);
  const entry = state.plugins[name];
  if (!entry) return { ok: false, error: `插件 "${name}" 未安装。` };
  if (!existsSync(entry.dir)) return { ok: false, error: `插件目录不存在：${entry.dir}` };
  const pulled = git(["pull", "--ff-only"], entry.dir);
  if (!pulled.ok) return { ok: false, error: `更新失败（原安装未改动）：${pulled.error ?? ""}` };
  // pull 成功但新清单非法：不谎报 ok，也不把非法版本写进状态。
  const parsed = readManifest(entry.dir);
  if (!parsed.ok) return { ok: false, error: `更新后清单非法，状态未更新：${parsed.error}` };
  if (parsed.manifest.name !== name) {
    return { ok: false, error: `更新后清单名字变为 "${parsed.manifest.name}"，与登记的 "${name}" 不符，状态未更新。` };
  }
  entry.version = parsed.manifest.version;
  entry.updatedAt = now();
  writeState(store, state);
  return { ok: true, plugin: entry };
}

export function removePlugin(store: string, name: string): ToggleResult {
  const state = readState(store);
  const entry = state.plugins[name];
  if (!entry) return { ok: false, error: `插件 "${name}" 未安装。` };
  const dir = entry.dir;
  // 只删 state.dir 指向的目录，且必须在 store 之内 —— 防止被篡改的 state 删到别处。
  if (!insideStore(store, dir)) {
    return { ok: false, error: "插件目录不在 store 内，拒绝删除。" };
  }
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    return { ok: false, error: `删除目录失败：${(e as Error).message}` };
  }
  delete state.plugins[name];
  writeState(store, state);
  return { ok: true, plugin: entry };
}

/** 列出已安装插件（按名字排序），供 /plugin 展示。 */
export function listInstalled(store: string): InstalledPlugin[] {
  const state = readState(store);
  return Object.keys(state.plugins)
    .sort()
    .map((n) => state.plugins[n]!);
}

/** 插件目录里是否有可发现的资产（诊断展示用；只读）。 */
export function countAssets(dir: string, manifest: PluginManifest): {
  skills: number;
  hooks: number;
  mcp: number;
} {
  let skills = 0;
  for (const rel of manifest.skills) {
    const base = resolve(dir, rel);
    if (!existsSync(base)) continue;
    try {
      for (const n of readdirSync(base)) {
        if (existsSync(join(base, n, "SKILL.md")) && statSync(join(base, n)).isDirectory()) skills++;
      }
    } catch {
      /* ignore */
    }
  }
  let hooks = 0;
  if (isRecord(manifest.hooks)) {
    for (const v of Object.values(manifest.hooks)) if (Array.isArray(v)) hooks += v.length;
  }
  let mcp = 0;
  if (Array.isArray(manifest.mcpServers)) mcp = manifest.mcpServers.length;
  else if (isRecord(manifest.mcpServers)) mcp = Object.keys(manifest.mcpServers).length;
  return { skills, hooks, mcp };
}
