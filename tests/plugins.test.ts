/**
 * plugins.test.ts — 插件包与安装管理（issue #38）。
 * 全程用临时目录 + 注入的假 git，不联网、不碰用户真实 ~/.neo。
 */
import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  collectEnabledPluginAssets,
  expandPluginDir,
  installPlugin,
  isValidPluginName,
  listInstalled,
  parseManifest,
  readManifest,
  readState,
  removePlugin,
  resolveSkillDirs,
  setPluginEnabled,
  updatePlugin,
  writeState,
  type GitResult,
  type PluginDeps,
} from "../src/plugins.ts";
import { mergePluginsIntoConfig } from "../src/pluginMerge.ts";
import { parseMcpServers } from "../src/config.ts";
import { emptyHooksConfig } from "../src/hooks/types.ts";
import type { Config } from "../src/config/types.ts";

function sandbox(): string {
  return mkdtempSync(join(tmpdir(), "plugins-test-"));
}

function writeManifest(dir: string, obj: unknown): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "neo-plugin.json"), JSON.stringify(obj));
}

/** 假 git：clone 时把源目录当作一个已备好的仓库复制到目标。 */
function fakeGit(sourceDir: string): (args: string[], cwd: string) => GitResult {
  return (args, cwd) => {
    if (args[0] === "clone") {
      const target = args[args.length - 1]!;
      try {
        cpSync(sourceDir, resolve(cwd, target), { recursive: true });
        return { ok: true };
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    }
    if (args[0] === "pull") return { ok: true };
    return { ok: false, error: `unexpected git ${args.join(" ")}` };
  };
}

const GOOD_MANIFEST = {
  name: "team-review",
  version: "1.0.0",
  description: "审查包",
  skills: ["skills"],
  hooks: {
    enabled: true,
    PostToolUse: [{ command: `${"${PLUGIN_DIR}"}/run.js`, timeout: 5 }],
  },
  mcpServers: {
    internal: { command: "node", args: [`${"${PLUGIN_DIR}"}/mcp.js`] },
  },
};

describe("清单解析", () => {
  test("合法清单", () => {
    const r = parseManifest(JSON.stringify(GOOD_MANIFEST));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.manifest.name).toBe("team-review");
      expect(r.manifest.skills).toEqual(["skills"]);
    }
  });

  test("非法名字 / 缺 version / skills 非数组", () => {
    expect(parseManifest(JSON.stringify({ ...GOOD_MANIFEST, name: "Bad_Name" })).ok).toBe(false);
    expect(parseManifest(JSON.stringify({ ...GOOD_MANIFEST, version: "" })).ok).toBe(false);
    expect(parseManifest(JSON.stringify({ ...GOOD_MANIFEST, skills: "no" })).ok).toBe(false);
    expect(parseManifest("not json").ok).toBe(false);
  });

  test("插件名规则", () => {
    expect(isValidPluginName("abc-123")).toBe(true);
    expect(isValidPluginName("-abc")).toBe(false);
    expect(isValidPluginName("a/b")).toBe(false);
  });

  test("skills 路径穿越被拒", () => {
    const root = sandbox();
    writeManifest(root, { ...GOOD_MANIFEST, skills: ["../outside"] });
    const m = readManifest(root);
    expect(m.ok).toBe(true);
    if (m.ok) expect(() => resolveSkillDirs(root, m.manifest)).toThrow();
    rmSync(root, { recursive: true, force: true });
  });
});

describe("占位符展开", () => {
  test("递归替换字符串", () => {
    const r = expandPluginDir(GOOD_MANIFEST.hooks, "/plugins/demo") as {
      PostToolUse: Array<{ command: string }>;
    };
    expect(r.PostToolUse[0]!.command).toBe("/plugins/demo/run.js");
  });
});

describe("安装状态与生命周期", () => {
  test("安装 → 列出 → 禁用 → 启用 → 更新 → 卸载", () => {
    const store = sandbox();
    const source = sandbox();
    writeManifest(source, GOOD_MANIFEST);
    const deps: PluginDeps = { git: fakeGit(source), now: () => "2026-01-01T00:00:00Z" };

    const installed = installPlugin(store, "git@example:team/repo.git", deps);
    expect(installed.ok).toBe(true);
    expect(installed.plugin!.name).toBe("team-review");
    expect(existsSync(join(store, "team-review", "neo-plugin.json"))).toBe(true);
    expect(listInstalled(store).length).toBe(1);

    // 重复安装被拒
    expect(installPlugin(store, "git@example:team/repo.git", deps).ok).toBe(false);

    expect(setPluginEnabled(store, "team-review", false).ok).toBe(true);
    expect(readState(store).plugins["team-review"]!.enabled).toBe(false);
    expect(setPluginEnabled(store, "team-review", true).ok).toBe(true);

    expect(updatePlugin(store, "team-review", deps).ok).toBe(true);
    expect(readState(store).plugins["team-review"]!.updatedAt).toBe("2026-01-01T00:00:00Z");

    expect(removePlugin(store, "team-review").ok).toBe(true);
    expect(existsSync(join(store, "team-review"))).toBe(false);
    expect(listInstalled(store).length).toBe(0);

    rmSync(store, { recursive: true, force: true });
    rmSync(source, { recursive: true, force: true });
  });

  test("clone 失败与清单缺失不留下半装状态", () => {
    const store = sandbox();
    const bad: PluginDeps = { git: () => ({ ok: false, error: "boom" }) };
    expect(installPlugin(store, "whatever", bad).ok).toBe(false);
    expect(listInstalled(store).length).toBe(0);
    rmSync(store, { recursive: true, force: true });
  });

  test("状态损坏返回空而不抛", () => {
    const store = sandbox();
    mkdirSync(store, { recursive: true });
    writeFileSync(join(store, "installed.json"), "{broken");
    expect(readState(store).plugins).toEqual({});
    rmSync(store, { recursive: true, force: true });
  });
});

describe("资产收集与合并", () => {
  test("启用插件的技能/hooks/mcp 被收集并合并进 cfg", () => {
    const store = sandbox();
    const source = sandbox();
    writeManifest(source, GOOD_MANIFEST);
    mkdirSync(join(source, "skills", "review"), { recursive: true });
    writeFileSync(join(source, "skills", "review", "SKILL.md"), "---\ndescription: review\n---\nbody");
    expect(installPlugin(store, "local", { git: fakeGit(source) }).ok).toBe(true);

    const assets = collectEnabledPluginAssets({ store });
    expect(assets.sources).toEqual(["team-review"]);
    expect(assets.skillsExtraPaths.length).toBe(1);
    expect(assets.hooksRaw.length).toBe(1);
    expect(assets.mcpServersRaw.length).toBe(1);

    const cfg = {
      skillsExtraPaths: [],
      hooks: emptyHooksConfig(),
      mcpServers: [],
      pluginsStore: store,
      safeMode: false,
    } as unknown as Config;
    mergePluginsIntoConfig(cfg, parseMcpServers);
    expect(cfg.skillsExtraPaths!.length).toBe(1);
    expect(cfg.hooks.enabled).toBe(true);
    expect(cfg.hooks.hooks.PostToolUse.length).toBe(1);
    expect(cfg.hooks.hooks.PostToolUse[0]!.command).toContain(join(store, "team-review"));
    expect(cfg.mcpServers!.length).toBe(1);

    // 禁用后不再收集
    setPluginEnabled(store, "team-review", false);
    expect(collectEnabledPluginAssets({ store }).sources).toEqual([]);
    // safeMode 下也不收集
    setPluginEnabled(store, "team-review", true);
    expect(collectEnabledPluginAssets({ store, safeMode: true }).sources).toEqual([]);

    rmSync(store, { recursive: true, force: true });
    rmSync(source, { recursive: true, force: true });
  });

  test("本地 MCP 同名 server 优先于插件", () => {
    const store = sandbox();
    writeManifest(join(store, "_src"), GOOD_MANIFEST);
    const manifest = readManifest(join(store, "_src"));
    // 手工构造一个安装态指向该目录
    writeState(store, {
      version: 1,
      plugins: {
        demo: {
          name: "demo",
          source: "local",
          version: "1.0.0",
          enabled: true,
          installedAt: "",
          dir: join(store, "_src"),
        },
      },
    });
    const cfg = {
      skillsExtraPaths: [],
      hooks: emptyHooksConfig(),
      mcpServers: [{ name: "internal", transport: "stdio", command: "local", args: [], env: {}, enabled: true }],
      pluginsStore: store,
      safeMode: false,
    } as unknown as Config;
    if (manifest.ok) void manifest;
    mergePluginsIntoConfig(cfg, parseMcpServers);
    expect(cfg.mcpServers!.length).toBe(1);
    expect((cfg.mcpServers![0] as { command: string }).command).toBe("local");
    rmSync(store, { recursive: true, force: true });
  });
});
