/** Opt-in CLI project boundary. The registry is operator-owned, never discovered from repository files. */
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

interface Rate {
  provider: string;
  model: string;
  input: number;
  output: number;
}

export interface Project {
  pricingUSDPerMillion?: Rate[];
  id: string;
  name: string;
  directories: string[];
  knowledge?: { provider: "karpathy-wiki"; root: string };
  stateDir: string;
  mailbox: string;
  file: string;
}

function canonical(path: string): string {
  if (!isAbsolute(path)) throw Error("Project 路径必须为绝对路径");
  try {
    return realpathSync(path);
  } catch (error) {
    // A disconnected drive or an unavailable knowledge base should not disable the board.
    if (
      (error as NodeJS.ErrnoException).code !== "ENOENT" ||
      dirname(path) === path
    )
      throw error;
    return join(canonical(dirname(path)), basename(path));
  }
}

function contains(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

function registry(file: string): Project[] {
  const config = realpathSync(file);
  const input = JSON.parse(readFileSync(config, "utf8")).projects;
  if (!Array.isArray(input)) throw Error("Project 配置应包含 projects 数组");
  const projects: Project[] = [];
  const ids = new Set<string>(),
    dirs = new Set<string>();
  for (const raw of input) {
    const id = raw?.id;
    if (
      typeof id !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id) ||
      ids.has(id.toLowerCase())
    )
      throw Error("Project id 无效或重复");
    ids.add(id.toLowerCase());
    if (!Array.isArray(raw.directories) || !raw.directories.length)
      throw Error(id + " 必须绑定工作目录");
    const directories = raw.directories.map((dir: string) => {
      const path = canonical(dir);
      if (dirs.has(path)) throw Error("重复绑定目录 " + path);
      dirs.add(path);
      return path;
    });
    const stateDir = join(dirname(config), ".neo-projects", id);
    const project: Project = {
      id,
      name: typeof raw.name === "string" ? raw.name : id,
      directories,
      stateDir,
      mailbox: join(stateDir, "mailbox"),
      file: config,
    };
    if (raw.pricingUSDPerMillion !== undefined) {
      if (!Array.isArray(raw.pricingUSDPerMillion))
        throw Error("pricingUSDPerMillion 必须为数组");
      const seen = new Set<string>();
      project.pricingUSDPerMillion = raw.pricingUSDPerMillion.map(
        (rate: Rate) => {
          if (
            !rate ||
            typeof rate.provider !== "string" ||
            !rate.provider.trim() ||
            typeof rate.model !== "string" ||
            !rate.model.trim() ||
            ![rate.input, rate.output].every(
              (x) => Number.isFinite(x) && x >= 0,
            )
          )
            throw Error(id + " 缺少有效的供应商、模型或单价");
          const key = JSON.stringify([rate.provider, rate.model]);
          if (seen.has(key)) throw Error(id + " 同一模型重复配置单价");
          seen.add(key);
          return {
            provider: rate.provider,
            model: rate.model,
            input: rate.input,
            output: rate.output,
          };
        },
      );
    }
    if (raw.knowledge !== undefined) {
      if (raw.knowledge?.provider !== "karpathy-wiki")
        throw Error("未知 knowledge provider");
      const root = canonical(raw.knowledge.root);
      project.knowledge = { provider: "karpathy-wiki", root };
    }
    for (const path of [
      stateDir,
      project.mailbox,
      ...[
        "sessions",
        "teams",
        "user-wiki",
        "user-wiki/wiki",
        "memory",
        "journal",
      ].map((name) => join(stateDir, name)),
    ]) {
      if (canonical(path) !== path)
        throw Error("Project 状态目录不允许符号链接");
    }
    projects.push(project);
  }
  for (const p of projects) {
    const root = p.knowledge?.root;
    if (!root) continue;
    for (const q of projects) {
      if (p === q) continue;
      const other = q.knowledge?.root;
      if (
        (other && (contains(root, other) || contains(other, root))) ||
        q.directories.some((dir) => contains(dir, root) || contains(root, dir))
      )
        throw Error("禁止跨项目共享知识目录 " + root);
    }
  }
  return projects;
}

export function projectById(
  id: string,
  file = process.env.NEO_PROJECTS_FILE,
): Project {
  if (!file) throw Error("未设置 NEO_PROJECTS_FILE");
  const project = registry(file).find((p) => p.id === id);
  if (!project) throw Error("未知 Project " + id);
  return project;
}

export function resolveProject(
  cwd = process.cwd(),
  file = process.env.NEO_PROJECTS_FILE,
): Project | undefined {
  if (!file) return undefined;
  const path = realpathSync(cwd);
  const match = registry(file)
    .flatMap((p) => p.directories.map((dir) => ({ dir, p })))
    .filter(({ dir }) => contains(dir, path))
    .sort((a, b) => b.dir.length - a.dir.length)[0];
  if (!match) throw Error("工作目录没有绑定 Project " + path);
  return match.p;
}

function checkMemoryRoot(p: Project, path: string) {
  const memory = join(realpathSync(path), ".neo", "wiki");
  for (const dir of [memory, join(memory, "wiki"), join(memory, "raw")]) {
    if (
      canonical(dir) !== dir ||
      p.knowledge?.root === dir ||
      isSharedKnowledge(p, dir)
    )
      throw Error("Project 自动记忆与共享资料必须分离，且不允许符号链接");
  }
}

export function checkProjectSession(
  p: Project,
  meta: { id: string; path: string; cwd: string; additionalDirs?: string[] },
) {
  const file = join(p.stateDir, "sessions", meta.id + ".json");
  if (
    !meta.id ||
    /[\\/]/.test(meta.id) ||
    meta.path !== file ||
    realpathSync(file) !== file
  )
    throw Error("会话文件不属于当前 Project");
  checkProjectPath(p, meta.cwd);
  for (const dir of meta.additionalDirs ?? []) checkProjectPath(p, dir);
}

export function checkProjectPath(p: Project, path: string) {
  if (resolveProject(path, p.file)?.id !== p.id)
    throw Error("禁止跨 Project 切换目录，请另开终端");
  checkMemoryRoot(p, path);
}

export function bindProject(cfg: {
  cwd: string;
  project?: Project;
  memory: { userWikiDir: string; userLevelDir: string; journalDir: string };
}) {
  const p = resolveProject(cfg.cwd);
  if (!p) return;
  checkMemoryRoot(p, cfg.cwd);
  mkdirSync(p.stateDir, { recursive: true, mode: 0o700 });
  if (realpathSync(p.stateDir) !== p.stateDir)
    throw Error("Project 状态目录不允许符号链接");
  cfg.project = p;
  process.env.NEO_PROJECTS_FILE = p.file;
  process.env.NEO_MAILBOX_DIR = p.mailbox;
  process.env.NEO_TEAMS_DIR = join(p.stateDir, "teams");
  process.env.NEO_SESSIONS_DIR = join(p.stateDir, "sessions");
  process.env.NEO_USER_WIKI_DIR = cfg.memory.userWikiDir = join(
    p.stateDir,
    "user-wiki",
  );
  process.env.NEO_MEMORY_DIR = cfg.memory.userLevelDir = join(
    p.stateDir,
    "memory",
  );
  process.env.NEO_MEMORY_JOURNAL_DIR = cfg.memory.journalDir = join(
    p.stateDir,
    "journal",
  );
}

export interface ProjectUsage {
  prompt: number;
  completion: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}
export function recordProjectUsage(
  p: Project,
  session: string,
  provider: string,
  model: string,
  usage: ProjectUsage,
) {
  const price = p.pricingUSDPerMillion?.find(
    (r) => r.provider === provider && r.model === model,
  );
  // Preserve the estimate on each row so changing prices won't rewrite prior usage.
  const estimatedUSD = price
    ? (price.input * usage.prompt + price.output * usage.completion) / 1e6
    : null;
  const row = {
    id: crypto.randomUUID(),
    project: p.id,
    session,
    at: new Date().toISOString(),
    provider,
    model,
    ...usage,
    estimatedUSD,
    costUSD: null,
  };
  appendFileSync(join(p.stateDir, "usage.jsonl"), JSON.stringify(row) + "\n", {
    mode: 0o600,
  });
}

export function usageSummary(p: Project, session?: string) {
  let estimate = 0;
  const summary = {
    calls: 0,
    prompt: 0,
    completion: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    unpricedCalls: 0,
    estimatedUSD: null as number | null,
    costUSD: null,
  };
  const file = join(p.stateDir, "usage.jsonl");
  if (!statSync(file, { throwIfNoEntry: false })) return summary;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    const row = JSON.parse(line);
    if (row.project !== p.id) throw Error("用量归属异常");
    if (session !== undefined && session !== row.session) continue;
    if (row.estimatedUSD == null) summary.unpricedCalls++;
    else if (Number.isFinite(row.estimatedUSD) && row.estimatedUSD >= 0)
      estimate += row.estimatedUSD;
    else throw Error("费用估算异常");
    for (const k of [
      "prompt",
      "completion",
      "reasoning",
      "cacheRead",
      "cacheWrite",
    ] as const) {
      if (!Number.isFinite(row[k]) || row[k] < 0) throw Error("用量记录异常");
      summary[k] += row[k];
    }
    summary.calls++;
  }
  if (summary.calls && !summary.unpricedCalls) summary.estimatedUSD = estimate;
  return summary;
}

export function isSharedKnowledge(p: Project | undefined, path: string) {
  const root = p?.knowledge?.root;
  if (!root) return false;
  const dest = canonical(path);
  return (
    contains(join(root, "raw"), dest) || contains(join(root, "wiki"), dest)
  );
}
