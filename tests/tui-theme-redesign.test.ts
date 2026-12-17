/**
 * TUI 现代改版 & 三套主题（暖炭陶墨 / 曜石微光 / 日光纸白）专项验收测试。
 *
 * 覆盖：
 *  1. 默认主题为 `carbon`（暖炭陶墨），三套主题 RGB 与名称映射正确，旧 `"matrix"` 兼容映射到 `obsidian`；
 *  2. `/theme` 命令：无参非 TTY 列表、status/list、英文/中文/别名直切、TTY 交互 select 选择、持久化到临时 settings.json；
 *  3. 项目版本自动探测：`package.json` / `Cargo.toml` / `pyproject.toml` / 目录名回退；
 *  4. 0 像素错位硬不变量：Banner、输入框（全模式）、审批浮层、选择/回滚浮层、askUser、`/` 菜单、`?` 帮助面板，
 *     在 40 / 60 / 80 / 104 / 120 列下，所有含框线行去 ANSI 后 `displayWidth === width`，且 Banner 与输入框 100% 同宽。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { handleCommand } from "../src/cli/commands.ts";
import { handleThemeCommand } from "../src/cli/commandTheme.ts";
import type { CommandContext } from "../src/cli/commandContext.ts";
import { loadConfig } from "../src/config.ts";
import { COMMANDS } from "../src/input/commands.ts";
import { stripAnsi } from "../src/tui/ansi.ts";
import { Composer, type ComposerDeps, type ComposerStatus } from "../src/tui/composer.ts";
import { detectProjectInfo, formatProjectLabel } from "../src/tui/projectInfo.ts";
import {
  DEFAULT_THEME,
  THEME_LIST,
  THEME_PALETTES,
  banner,
  c,
  displayWidth,
  getTheme,
  normalizeThemeName,
  palette,
  persistThemeSetting,
  setTheme,
} from "../src/ui/theme.ts";
import { captureConsole } from "./helpers.ts";

const tempDirs: string[] = [];

function mkTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  setTheme(DEFAULT_THEME);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeComposer(width: number, statusOver: Partial<ComposerStatus> = {}): Composer {
  const stdin = new EventEmitter() as unknown as NodeJS.ReadStream;
  (stdin as unknown as { isTTY: boolean }).isTTY = true;
  (stdin as unknown as { setRawMode: (v: boolean) => void }).setRawMode = () => {};
  (stdin as unknown as { isRaw: boolean }).isRaw = false;
  const status: ComposerStatus = {
    projectLabel: "acme-api v1.4.2",
    model: "glm-5.3-flash",
    tier: "balanced",
    mode: "ask",
    branch: "feat/tui",
    ctxUsage: 0.42,
    elapsedMs: 12_000,
    active: false,
    tokensTotal: 14_200,
    ...statusOver,
  };
  const deps: ComposerDeps = {
    stdin,
    stdout: { write: () => {}, columns: width, rows: 28 },
    columns: () => width,
    rows: () => 28,
    getStatus: () => status,
    getTitle: () => ({ prefix: "Agent", text: "Neo", matrix: true }),
    commands: COMMANDS,
    files: () => ["src/ui/theme.ts"],
    onSubmit: () => {},
    onExit: () => {},
    now: () => 1_000_000,
  };
  const composer = new Composer(deps);
  composer.start();
  return composer;
}

function assertAllBoxRowsAligned(rows: string[], width: number, label: string): void {
  const bordered = rows.map(stripAnsi).filter((r) => /[╭╮╰╯│]/.test(r));
  expect(bordered.length, `${label} 应包含框线行`).toBeGreaterThanOrEqual(3);
  for (const row of bordered) {
    expect(displayWidth(row), `${label} 行宽应严格等于 ${width}: ${JSON.stringify(row)}`).toBe(width);
    expect(/^[╭╰│]/.test(row), `${label} 左边框错误: ${JSON.stringify(row)}`).toBe(true);
    expect(/[╮╯│]$/.test(row), `${label} 右边框错误: ${JSON.stringify(row)}`).toBe(true);
  }
}

describe("T1 默认主题与三套主题切换", () => {
  test("默认主题是 carbon（暖炭陶墨），config 默认值也为 carbon", () => {
    expect(DEFAULT_THEME).toBe("carbon");
    expect(getTheme()).toBe("carbon");
    expect(palette.phosphor).toEqual(THEME_PALETTES.carbon.phosphor);

    const dir = mkTempDir("neo-cfg-theme-");
    writeFileSync(join(dir, "settings.json"), "{}\n");
    const prev = process.cwd();
    try {
      process.chdir(dir);
      expect(loadConfig().theme).toBe("carbon");
    } finally {
      process.chdir(prev);
    }
  });

  test("THEME_LIST 含全部三套主题，支持英文/中文/别名解析，旧 matrix 映射 obsidian", () => {
    expect(THEME_LIST.map((t) => t.name)).toEqual(["carbon", "obsidian", "daylight"]);
    expect(normalizeThemeName("carbon")).toBe("carbon");
    expect(normalizeThemeName("暖炭陶墨")).toBe("carbon");
    expect(normalizeThemeName("暖炭")).toBe("carbon");
    expect(normalizeThemeName("obsidian")).toBe("obsidian");
    expect(normalizeThemeName("曜石微光")).toBe("obsidian");
    expect(normalizeThemeName("matrix")).toBe("obsidian");
    expect(normalizeThemeName("daylight")).toBe("daylight");
    expect(normalizeThemeName("日光纸白")).toBe("daylight");
    expect(normalizeThemeName("light")).toBe("daylight");
    expect(normalizeThemeName("unknown-theme")).toBeNull();
  });

  test("setTheme 原地更新 palette，c.accent 立即随主题变化", () => {
    const prevForce = process.env["FORCE_COLOR"];
    const prevNo = process.env["NO_COLOR"];
    process.env["FORCE_COLOR"] = "1";
    delete process.env["NO_COLOR"];
    try {
      setTheme("carbon");
      const carbonAccent = c.accent("NEO");
      expect(carbonAccent).toContain("38;2;232;146;107");

      setTheme("obsidian");
      const obsidianAccent = c.accent("NEO");
      expect(obsidianAccent).toContain("38;2;46;229;157");
      expect(obsidianAccent).not.toBe(carbonAccent);

      setTheme("daylight");
      const daylightAccent = c.accent("NEO");
      expect(daylightAccent).toContain("38;2;13;130;93");
      expect(daylightAccent).not.toBe(obsidianAccent);
    } finally {
      if (prevForce === undefined) delete process.env["FORCE_COLOR"];
      else process.env["FORCE_COLOR"] = prevForce;
      if (prevNo === undefined) delete process.env["NO_COLOR"];
      else process.env["NO_COLOR"] = prevNo;
    }
  });
});

describe("T2 /theme 斜杠命令与持久化", () => {
  test("persistThemeSetting 只更新 theme 字段并保留其它配置项", () => {
    const dir = mkTempDir("neo-theme-persist-");
    const settingsPath = join(dir, "settings.json");
    writeFileSync(settingsPath, JSON.stringify({ model: "glm-5.3-flash", nested: { a: 1 } }, null, 2));

    persistThemeSetting("daylight", settingsPath);
    const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    expect(parsed.theme).toBe("daylight");
    expect(parsed.model).toBe("glm-5.3-flash");
    expect(parsed.nested).toEqual({ a: 1 });
  });

  test("/theme 切主题支持中文与英文名，更新 cfg.theme 并支持 list/非法名提示", async () => {
    const dir = mkTempDir("neo-cmd-theme-");
    const settingsPath = join(dir, "settings.json");
    const cfg = { theme: "carbon" };
    const { ui, out } = captureConsole();
    const ctx = { ui, cfg } as unknown as CommandContext;

    await handleThemeCommand("曜石微光", ctx, settingsPath);
    expect(getTheme()).toBe("obsidian");
    expect(cfg.theme).toBe("obsidian");
    expect(stripAnsi(out())).toContain("曜石微光");

    await handleThemeCommand("daylight", ctx, settingsPath);
    expect(getTheme()).toBe("daylight");
    expect(cfg.theme).toBe("daylight");
    const saved = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    expect(saved.theme).toBe("daylight");

    const { ui: ui2, out: out2 } = captureConsole();
    await handleThemeCommand("nope", { ui: ui2, cfg } as unknown as CommandContext, settingsPath);
    expect(stripAnsi(out2())).toContain("未知主题");
    expect(getTheme()).toBe("daylight");

    const { ui: ui3, out: out3 } = captureConsole();
    await handleThemeCommand("list", { ui: ui3, cfg } as unknown as CommandContext, settingsPath);
    const listText = stripAnsi(out3());
    expect(listText).toContain("暖炭陶墨");
    expect(listText).toContain("曜石微光");
    expect(listText).toContain("日光纸白");
  });

  test("/theme 无参在交互模式下打开 select 菜单并应用选中项", async () => {
    const dir = mkTempDir("neo-cmd-theme-tty-");
    const settingsPath = join(dir, "settings.json");
    const cfg = { theme: "carbon" };
    const { ui } = captureConsole();
    let seenTitle = "";
    let seenChoices = 0;
    const ctx = {
      ui,
      cfg,
      selectDeps: {
        isTTY: true,
        present: async (title: string, items: Array<{ label: string; value: string }>) => {
          seenTitle = title;
          seenChoices = items.length;
          return "daylight";
        },
      },
    } as unknown as CommandContext;

    await handleThemeCommand("", ctx, settingsPath);
    expect(seenTitle).toContain("主题");
    expect(seenChoices).toBe(3);
    expect(getTheme()).toBe("daylight");
    expect(cfg.theme).toBe("daylight");
  });
});


describe("T2b #167 /theme 写回启动实际载入的 settings.json（方案 A）", () => {
  const savedEnv: Record<string, string | undefined> = {};

  /** 隔离 HOME：用户级 settings 落到临时目录，绝不触碰真实 ~/.neo/settings.json。 */
  function isolateHome(): { home: string; userPath: string; proj: string } {
    for (const k of ["HOME", "USERPROFILE"]) savedEnv[k] = process.env[k];
    const home = mkTempDir("neo-167-home-");
    process.env["HOME"] = home;
    process.env["USERPROFILE"] = home;
    mkdirSync(join(home, ".neo"), { recursive: true });
    const proj = mkTempDir("neo-167-proj-");
    return { home, userPath: join(home, ".neo", "settings.json"), proj };
  }

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
      delete savedEnv[k];
    }
  });

  function readJson(path: string): Record<string, unknown> {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  }

  test("经 handleCommand 分发：写回项目级生效文件，原有键保留，用户级文件不被改，重启后主题仍为新值", async () => {
    const { userPath, proj } = isolateHome();
    const projSettings = join(proj, "settings.json");
    writeFileSync(projSettings, JSON.stringify({ theme: "carbon", model: "glm-5.3-flash", nested: { a: 1 } }, null, 2));
    const userBefore = JSON.stringify({ theme: "obsidian", keep: true }, null, 2);
    writeFileSync(userPath, userBefore);

    const cfg = loadConfig({}, { settingsDir: proj });
    expect(cfg.settingsPath).toBe(projSettings);
    const { ui, out } = captureConsole();
    await handleCommand("/theme daylight", { ui, cfg } as unknown as CommandContext);

    const saved = readJson(projSettings);
    expect(saved.theme).toBe("daylight");
    expect(saved.model).toBe("glm-5.3-flash");
    expect(saved.nested).toEqual({ a: 1 });
    expect(readFileSync(userPath, "utf8")).toBe(userBefore);
    expect(loadConfig({}, { settingsDir: proj }).theme).toBe("daylight");
    const text = stripAnsi(out());
    expect(text).toContain("已切换主题");
    expect(text).toContain("已写入 " + projSettings);
  });

  test("经 handleCommand 分发：项目级文件原本没有 theme 键时新增 theme，其余键保留", async () => {
    const { userPath, proj } = isolateHome();
    const projSettings = join(proj, "settings.json");
    writeFileSync(projSettings, JSON.stringify({ model: "glm-5.3-flash" }, null, 2));
    const userBefore = JSON.stringify({ theme: "carbon" }, null, 2);
    writeFileSync(userPath, userBefore);

    const cfg = loadConfig({}, { settingsDir: proj });
    expect(cfg.settingsPath).toBe(projSettings);
    expect(cfg.theme).toBe("carbon");
    const { ui } = captureConsole();
    await handleCommand("/theme 曜石微光", { ui, cfg } as unknown as CommandContext);

    expect(readJson(projSettings)).toEqual({ model: "glm-5.3-flash", theme: "obsidian" });
    expect(readFileSync(userPath, "utf8")).toBe(userBefore);
    expect(loadConfig({}, { settingsDir: proj }).theme).toBe("obsidian");
  });

  test("生效文件就是用户级时，行为不变：写用户级文件", async () => {
    const { userPath, proj } = isolateHome();
    const userBefore = JSON.stringify({ theme: "carbon", keep: 1 }, null, 2);
    writeFileSync(userPath, userBefore);

    const cfg = loadConfig({}, { settingsDir: proj });
    expect(cfg.settingsPath).toBe(userPath);
    const { ui } = captureConsole();
    await handleCommand("/theme daylight", { ui, cfg } as unknown as CommandContext);
    expect(readJson(userPath)).toEqual({ theme: "daylight", keep: 1 });
    expect(existsSync(join(proj, "settings.json"))).toBe(false);
    expect(loadConfig({}, { settingsDir: proj }).theme).toBe("daylight");
  });

  test("cfg.settingsPath === null（一份 settings.json 都不存在）时创建并写用户级文件", async () => {
    const { home, userPath, proj } = isolateHome();
    rmSync(join(home, ".neo"), { recursive: true, force: true });
    const cfg = loadConfig({}, { settingsDir: proj });
    expect(cfg.settingsPath).toBeNull();
    const { ui, out } = captureConsole();
    await handleCommand("/theme daylight", { ui, cfg } as unknown as CommandContext);
    expect(readJson(userPath).theme).toBe("daylight");
    expect(stripAnsi(out())).toContain("已写入 " + userPath);
    expect(loadConfig({}, { settingsDir: proj }).theme).toBe("daylight");
  });

  for (const [label, content] of [
    ["非法 JSON", '{ "theme": "carbon", '],
    ["数组 []", "[]"],
    ["null", "null"],
  ] as const) {
    test("目标文件损坏（" + label + "）时不覆盖原文件、给出告警且不误报「已写入」", async () => {
      const { userPath, proj } = isolateHome();
      const projSettings = join(proj, "settings.json");
      writeFileSync(projSettings, content);
      // 损坏文件仍是「第一份存在的文件」；非法 JSON 时 loadConfig 本身会拒绝启动，
      // 这里直接构造 cfg，令 settingsPath 指向该文件，覆盖写回路径。
      const cfg = { theme: "carbon", settingsPath: projSettings };
      const { ui, out } = captureConsole();
      await handleCommand("/theme daylight", { ui, cfg } as unknown as CommandContext);
      expect(readFileSync(projSettings, "utf8")).toBe(content);
      expect(getTheme()).toBe("daylight");
      expect(cfg.theme).toBe("daylight");
      const text = stripAnsi(out());
      expect(text).toContain("写回 settings.theme 失败");
      expect(text).toContain("已切换主题");
      expect(text).not.toContain("已写入");
      expect(existsSync(userPath)).toBe(false);
    });
  }

  test("显式传入 settingsPath 仍优先于 cfg.settingsPath", async () => {
    const { userPath, proj } = isolateHome();
    const projSettings = join(proj, "settings.json");
    writeFileSync(projSettings, JSON.stringify({ theme: "carbon" }, null, 2));
    const explicitDir = mkTempDir("neo-167-explicit-");
    const explicit = join(explicitDir, "settings.json");
    const cfg = loadConfig({}, { settingsDir: proj });
    expect(cfg.settingsPath).toBe(projSettings);
    const { ui } = captureConsole();
    await handleThemeCommand("daylight", { ui, cfg } as unknown as CommandContext, explicit);
    expect(readJson(explicit).theme).toBe("daylight");
    expect(readJson(projSettings).theme).toBe("carbon");
    expect(existsSync(userPath)).toBe(false);
  });

  test("persistThemeSetting 对损坏或非对象文件抛错且不改文件", () => {
    const dir = mkTempDir("neo-167-corrupt-");
    for (const content of ["{bad", "[]", "null", '"str"', "42"]) {
      const p = join(dir, "settings.json");
      writeFileSync(p, content);
      expect(() => persistThemeSetting("daylight", p)).toThrow();
      expect(readFileSync(p, "utf8")).toBe(content);
    }
  });
});

describe("T3 项目版本探测（status-bar 显示打开项目版本）", () => {
  test("package.json 返回 name + vVersion", () => {
    const dir = mkTempDir("neo-proj-pkg-");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "acme-api", version: "1.4.2" }));
    expect(detectProjectInfo(dir)).toEqual({ name: "acme-api", version: "1.4.2" });
    expect(formatProjectLabel(dir)).toBe("acme-api v1.4.2");
  });

  test("Cargo.toml 解析 [package] name/version", () => {
    const dir = mkTempDir("neo-proj-cargo-");
    writeFileSync(
      join(dir, "Cargo.toml"),
      `[workspace]\nmembers = []\n\n[package]\nname = "ferris-cli"\nversion = "0.8.1"\n`,
    );
    expect(formatProjectLabel(dir)).toBe("ferris-cli v0.8.1");
  });

  test("pyproject.toml 解析 [project] name/version", () => {
    const dir = mkTempDir("neo-proj-py-");
    writeFileSync(
      join(dir, "pyproject.toml"),
      `[project]\nname = "data-pipe"\nversion = "2.3.0"\n`,
    );
    expect(formatProjectLabel(dir)).toBe("data-pipe v2.3.0");
  });

  test("无清单或损坏 JSON 时回退目录名", () => {
    const dir = mkTempDir("neo-proj-fallback-");
    writeFileSync(join(dir, "package.json"), "{ broken");
    const label = formatProjectLabel(dir);
    expect(label).toContain("neo-proj-fallback-");
    expect(label).not.toContain(" v");
  });
});

describe("T4 全宽严格对齐不变量（Banner / Composer / 所有浮层 0 错位）", () => {
  test("Banner 与 Composer 在 40/60/80/104/120 列下完全同宽且每行 displayWidth === width", () => {
    for (const width of [40, 60, 80, 104, 120]) {
      const b = banner({
        model: "glm-5.3-flash",
        baseUrl: "https://api.example.com/v1",
        modelTier: "balanced",
        columns: width,
        cwd: "/Users/dev/项目/neo-cli",
        sessionTag: "Neo#4 · zsh",
      });
      const bRows = b.split("\n");
      assertAllBoxRowsAligned(bRows, width, `banner@${width}`);

      const composer = makeComposer(width);
      try {
        const cRows = composer.compose().rows;
        assertAllBoxRowsAligned(cRows, width, `composer@${width}`);
        // Banner 首行宽度与输入框首行宽度完全一致
        const bTop = stripAnsi(bRows.find((r) => r.includes("╭")) ?? "");
        const cTop = stripAnsi(cRows.find((r) => r.includes("╭")) ?? "");
        expect(displayWidth(bTop)).toBe(displayWidth(cTop));
      } finally {
        composer.stop();
      }
    }
  });

  test("所有权限模式与浮层（审批 / 选择 / askUser / `/` 菜单 / `?` 帮助）严格全宽对齐", async () => {
    const width = 104;
    for (const mode of ["ask", "auto-edit", "auto-all", "plan"] as const) {
      const composer = makeComposer(width, { mode });
      try {
        assertAllBoxRowsAligned(composer.compose().rows, width, `composer-${mode}`);
      } finally {
        composer.stop();
      }
    }

    const composer = makeComposer(width);
    try {
      // `?` 帮助面板
      composer.handleKey("?", { ch: "?" });
      assertAllBoxRowsAligned(composer.compose().rows, width, "help-panel");
      composer.handleKey(undefined, { name: "escape" });

      // `/` 命令菜单（含匹配与空态）
      composer.handleKey("/", { ch: "/", name: "/" });
      assertAllBoxRowsAligned(composer.compose().rows, width, "slash-menu");
      for (const ch of "zzzz") composer.handleKey(ch, { ch, name: ch });
      assertAllBoxRowsAligned(composer.compose().rows, width, "slash-menu-empty");
      composer.handleKey(undefined, { name: "escape" });
      composer.buf.clear();

      // 危险审批浮层
      const askP = composer.ask("执行 shell 命令：rm -rf dist && git push origin main？");
      assertAllBoxRowsAligned(composer.compose().rows, width, "ask-modal");
      composer.handleKey(undefined, { name: "escape" });
      await askP;

      // 选择/回滚浮层（含中文宽字符）
      const selP = composer.choose("时光回滚 · 选择目标轮次", [
        { label: "第 3 轮 · 重构登录认证逻辑并补单测", value: 3 },
        { label: "第 2 轮 · 修复 SQLite 锁竞争问题", value: 2 },
        { label: "第 1 轮 · 初始化主题配置文件", value: 1 },
      ]);
      assertAllBoxRowsAligned(composer.compose().rows, width, "select-modal");
      composer.handleKey(undefined, { name: "escape" });
      await selP;

      // askUser 浮层
      const userP = composer.askUser({
        header: "架构确认",
        question: "希望采用哪种缓存策略？",
        context: "当前服务并发峰值约 2000 QPS",
        options: [
          { label: "本地 LRU 缓存", description: "零外部依赖，适合单机部署" },
          { label: "Redis 集群", description: "支持多实例共享状态" },
        ],
      });
      assertAllBoxRowsAligned(composer.compose().rows, width, "askUser-modal");
      composer.handleKey(undefined, { name: "escape" });
      await userP;
    } finally {
      composer.stop();
    }
  });
});
