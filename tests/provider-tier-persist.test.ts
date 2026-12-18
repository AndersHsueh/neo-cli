/**
 * /provider 与 /tier 选择保存（Anders 2026-12-18 授权）。
 *
 * 口径：
 *  - /provider <name> 或 TTY 选择器切换成功后，把 default_provider 写进启动时实际载入的那份
 *    settings.json（cfg.settingsPath）；一份都没有时写用户级 ~/.neo/settings.json。
 *  - /tier <name>、TTY 选择器、快捷命令 /fast /balanced /deep /deep_reasoning /default 同理，写 default_model_tier。
 *  - 失败、取消、只查询不写盘；/auto、/model 不写盘；直接调用 applyTier（分类器自动切档、顾问临时切档走的路径）不写盘。
 *  - 只改这两个键，其余键保留；目标损坏或顶层不是对象时不覆盖，只告警；成功提示写明文件路径。
 *
 * 隔离：每个用例独立 mkdtemp，HOME / USERPROFILE / NEO_ENV_HOME 指向沙箱；不碰真实 ~/.neo。
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { handleSessionCommands } from "../src/cli/commandSession.ts";
import type { CommandContext } from "../src/cli/commandContext.ts";
import { applyTier, loadConfig, type Config } from "../src/config.ts";
import { Console } from "../src/ui/console.ts";

const ROOT = mkdtempSync(join(tmpdir(), "neo-provider-tier-persist-"));
const SAVED_ENV: Record<string, string | undefined> = {};
const ENV_KEYS = ["HOME", "USERPROFILE", "NEO_ENV_HOME", "NEO_PROVIDER", "NEO_TIER"];
for (const k of ENV_KEYS) SAVED_ENV[k] = process.env[k];
const SAVED_CWD = process.cwd();

afterAll(() => {
  process.chdir(SAVED_CWD);
  for (const k of ENV_KEYS) {
    if (SAVED_ENV[k] === undefined) delete process.env[k];
    else process.env[k] = SAVED_ENV[k];
  }
  rmSync(ROOT, { recursive: true, force: true });
});

interface Box {
  dir: string;
  proj: string;
  home: string;
  user: string;
  project: string;
}

function provider(name: string, model: string) {
  return {
    provider_name: name,
    api_type: ["openai"],
    base_url: "http://127.0.0.1:9/v1",
    api_key: "sk-test-" + name,
    default_model_name: model,
    deep_reasoning_model_name: model + "-deep",
    balanced_model_name: model + "-bal",
    fast_model_name: model + "-fast",
    vision: false,
    tools: true,
    reasoning: false,
  };
}

function settingsBody(extra: Record<string, unknown> = {}): string {
  return (
    JSON.stringify(
      {
        default_provider: "alpha",
        default_model_tier: "default",
        providers: [provider("alpha", "a-model"), provider("beta", "b-model")],
        theme: "carbon",
        custom_keep: { nested: [1, 2, 3] },
        ...extra,
      },
      null,
      2,
    ) + "\n"
  );
}

/** 建沙箱：独立项目目录与假 HOME；cwd 切到项目目录。 */
function box(): Box {
  const dir = mkdtempSync(join(ROOT, "case-"));
  const proj = join(dir, "proj");
  const home = join(dir, "home");
  mkdirSync(proj, { recursive: true });
  mkdirSync(join(home, ".neo"), { recursive: true });
  process.env["HOME"] = home;
  process.env["USERPROFILE"] = home;
  process.env["NEO_ENV_HOME"] = home;
  delete process.env["NEO_PROVIDER"];
  delete process.env["NEO_TIER"];
  process.chdir(proj);
  return { dir, proj, home, user: join(home, ".neo", "settings.json"), project: join(proj, "settings.json") };
}

function readJson(p: string): Record<string, unknown> {
  return JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
}

interface Harness {
  cfg: Config;
  ctx: CommandContext;
  out: () => string;
}

function harness(pick?: string | null): Harness {
  const cfg = loadConfig({}, { settingsDir: process.cwd() });
  const lines: string[] = [];
  const ui = new Console(false, false, {
    stdoutIsTTY: false,
    write: (s: string) => {
      lines.push(s);
    },
  });
  const agent = {
    noteModelChange: () => {},
    send: async () => {},
    toolFailureStreak: 0,
  };
  const classifier = {
    name: "rule",
    use: () => {},
  };
  const selectDeps = {
    router: { on: () => () => {} },
    present: async () => (pick === undefined ? null : pick),
  };
  const ctx = { agent, ui, cfg, classifier, selectDeps, meta: {} } as unknown as CommandContext;
  return {
    cfg,
    ctx,
    out: () => lines.join("").replace(/\u001B\[[0-9;]*[A-Za-z]/g, ""),
  };
}

/** 按 handleCommand 的拆分方式执行一条斜杠命令。 */
async function run(h: Harness, line: string): Promise<void> {
  const [cmdRaw, ...rest] = line.slice(1).split(/\s+/);
  const cmd = (cmdRaw ?? "").toLowerCase();
  const arg = rest.join(" ").trim();
  const handled = await handleSessionCommands(cmd, arg, rest, h.ctx);
  expect(handled).toBe(true);
}

async function withTTY<T>(fn: () => Promise<T>): Promise<T> {
  const stdin = process.stdin as unknown as { isTTY?: boolean };
  const prev = stdin.isTTY;
  stdin.isTTY = true;
  try {
    return await fn();
  } finally {
    stdin.isTTY = prev;
  }
}

let b: Box;
beforeEach(() => {
  b = box();
});
afterEach(() => {
  process.chdir(SAVED_CWD);
});

describe("保存目标：启动时实际载入的那份 settings.json", () => {
  test("P1 项目目录有 settings.json 时，/provider 写项目那份，用户级不动", async () => {
    writeFileSync(b.project, settingsBody());
    writeFileSync(b.user, settingsBody({ marker: "user" }));
    const userBefore = readFileSync(b.user, "utf8");
    const h = harness();
    expect(h.cfg.settingsPath).toBe(b.project);
    await run(h, "/provider beta");
    expect(h.cfg.providerName).toBe("beta");
    expect(readJson(b.project)["default_provider"]).toBe("beta");
    expect(readFileSync(b.user, "utf8")).toBe(userBefore);
    expect(h.out()).toContain(b.project);
  });

  test("P2 项目目录有 settings.json 时，/tier 写项目那份，用户级不动", async () => {
    writeFileSync(b.project, settingsBody());
    writeFileSync(b.user, settingsBody({ marker: "user" }));
    const userBefore = readFileSync(b.user, "utf8");
    const h = harness();
    await run(h, "/tier fast");
    expect(h.cfg.modelTier).toBe("fast");
    expect(readJson(b.project)["default_model_tier"]).toBe("fast");
    expect(readFileSync(b.user, "utf8")).toBe(userBefore);
    expect(h.out()).toContain(b.project);
  });

  test("P3 没有更靠前文件时，/provider 与 /tier 写用户级", async () => {
    writeFileSync(b.user, settingsBody());
    const h = harness();
    expect(h.cfg.settingsPath).toBe(b.user);
    await run(h, "/provider beta");
    await run(h, "/tier balanced");
    const saved = readJson(b.user);
    expect(saved["default_provider"]).toBe("beta");
    expect(saved["default_model_tier"]).toBe("balanced");
    expect(existsSync(b.project)).toBe(false);
    expect(h.out()).toContain(b.user);
  });

  test("P4 一份 settings 都不存在时，写用户级 ~/.neo/settings.json，重载后 providers 仍来自模板", async () => {
    const h = harness();
    expect(h.cfg.settingsPath).toBeNull();
    const before = h.cfg.providers.map((p) => p.name);
    await run(h, "/tier fast");
    expect(existsSync(b.user)).toBe(true);
    expect(existsSync(b.project)).toBe(false);
    expect(readJson(b.user)).toEqual({ default_model_tier: "fast" });
    const again = loadConfig({}, { settingsDir: b.proj });
    expect(again.settingsPath).toBe(b.user);
    expect(again.modelTier).toBe("fast");
    expect(again.providers.map((p) => p.name)).toEqual(before);
  });
});

describe("快捷命令与 TTY 选择器", () => {
  test("P5 快捷命令 /fast /balanced /deep /deep_reasoning /default 都保存档位", async () => {
    writeFileSync(b.user, settingsBody());
    for (const [cmd, tier] of [
      ["fast", "fast"],
      ["balanced", "balanced"],
      ["deep", "deep_reasoning"],
      ["deep_reasoning", "deep_reasoning"],
      ["default", "default"],
    ] as const) {
      const h = harness();
      await run(h, "/" + cmd);
      expect(h.cfg.modelTier).toBe(tier);
      expect(readJson(b.user)["default_model_tier"]).toBe(tier);
    }
  });

  test("P6 /tier 简写保存为规范档位名", async () => {
    writeFileSync(b.user, settingsBody());
    const h = harness();
    await run(h, "/tier deep");
    expect(readJson(b.user)["default_model_tier"]).toBe("deep_reasoning");
  });

  test("P7 TTY 选择器选中 provider / tier 后保存", async () => {
    writeFileSync(b.user, settingsBody());
    const hp = harness("beta");
    await withTTY(() => run(hp, "/provider"));
    expect(hp.cfg.providerName).toBe("beta");
    expect(readJson(b.user)["default_provider"]).toBe("beta");

    const ht = harness("fast");
    await withTTY(() => run(ht, "/tier"));
    expect(ht.cfg.modelTier).toBe("fast");
    expect(readJson(b.user)["default_model_tier"]).toBe("fast");
  });

  test("P8 TTY 选择器取消不写盘", async () => {
    writeFileSync(b.user, settingsBody());
    const before = readFileSync(b.user, "utf8");
    await withTTY(() => run(harness(null), "/provider"));
    await withTTY(() => run(harness(null), "/tier"));
    expect(readFileSync(b.user, "utf8")).toBe(before);
  });
});

describe("不该写盘的情况", () => {
  test("P9 /provider 切换失败不写盘", async () => {
    writeFileSync(b.user, settingsBody());
    const before = readFileSync(b.user, "utf8");
    const h = harness();
    await run(h, "/provider no-such-provider");
    expect(h.cfg.providerName).toBe("alpha");
    expect(readFileSync(b.user, "utf8")).toBe(before);
  });

  test("P10 /tier 未知档位不写盘；/tier 无参查询不写盘", async () => {
    writeFileSync(b.user, settingsBody());
    const before = readFileSync(b.user, "utf8");
    const h = harness();
    await run(h, "/tier no-such-tier");
    await run(h, "/tier");
    expect(readFileSync(b.user, "utf8")).toBe(before);
  });

  test("P11 /auto 与 /model 不写盘", async () => {
    writeFileSync(b.user, settingsBody());
    const before = readFileSync(b.user, "utf8");
    const h = harness();
    await run(h, "/auto off");
    await run(h, "/model some-other-model");
    expect(h.cfg.model).toBe("some-other-model");
    expect(readFileSync(b.user, "utf8")).toBe(before);
  });

  test("P12 分类器自动切档 / 顾问临时切档（直接 applyTier）不写盘", async () => {
    writeFileSync(b.user, settingsBody());
    const before = readFileSync(b.user, "utf8");
    const cfg = loadConfig({}, { settingsDir: b.proj });
    expect(applyTier(cfg, "fast").ok).toBe(true);
    expect(cfg.modelTier).toBe("fast");
    expect(readFileSync(b.user, "utf8")).toBe(before);
  });
});

describe("保留与损坏保护", () => {
  test("P13 只改这两个键，其余键与 providers 列表原样保留", async () => {
    writeFileSync(b.project, settingsBody());
    const orig = readJson(b.project);
    const h = harness();
    await run(h, "/provider beta");
    await run(h, "/tier fast");
    const saved = readJson(b.project);
    expect(saved["default_provider"]).toBe("beta");
    expect(saved["default_model_tier"]).toBe("fast");
    expect(Object.keys(saved)).toEqual(Object.keys(orig));
    for (const k of Object.keys(orig)) {
      if (k === "default_provider" || k === "default_model_tier") continue;
      expect(saved[k]).toEqual(orig[k]);
    }
  });

  test("P14 目标文件启动后被改坏（非法 JSON）时不覆盖，只告警，不谎称已保存", async () => {
    writeFileSync(b.user, settingsBody());
    const h = harness();
    const broken = '{ "default_provider": "alpha", ';
    writeFileSync(b.user, broken);
    await run(h, "/provider beta");
    expect(h.cfg.providerName).toBe("beta");
    expect(readFileSync(b.user, "utf8")).toBe(broken);
    const out = h.out();
    expect(out).toContain("未覆盖");
    expect(out).not.toContain("已保存");
  });

  test("P15 目标文件顶层不是对象时不覆盖", async () => {
    writeFileSync(b.user, settingsBody());
    const h = harness();
    writeFileSync(b.user, "[1, 2, 3]\n");
    await run(h, "/tier fast");
    expect(readFileSync(b.user, "utf8")).toBe("[1, 2, 3]\n");
    expect(h.out()).toContain("未覆盖");
  });

  test("P16 写盘失败（目标是目录）时告警，不谎称已保存", async () => {
    writeFileSync(b.user, settingsBody());
    const h = harness();
    rmSync(b.user);
    mkdirSync(b.user);
    await run(h, "/provider beta");
    expect(h.out()).not.toContain("已保存");
    expect(h.out()).toMatch(/未保存|失败/);
  });
});

describe("重启后生效", () => {
  test("P17 重新 loadConfig 后 provider 与 tier 是刚保存的值", async () => {
    writeFileSync(b.project, settingsBody());
    const h = harness();
    await run(h, "/provider beta");
    await run(h, "/tier balanced");
    const again = loadConfig({}, { settingsDir: b.proj });
    expect(again.providerName).toBe("beta");
    expect(again.modelTier).toBe("balanced");
    // 不改启动时 manualProvider 语义：保存的 default_provider 不带手动指定标记。
    expect(again.manualProvider ?? null).toBeNull();
  });

  test("P18 启动时 NEO_PROVIDER / NEO_TIER 仍优先于保存值", async () => {
    writeFileSync(b.project, settingsBody());
    const h = harness();
    await run(h, "/provider beta");
    await run(h, "/tier balanced");
    process.env["NEO_PROVIDER"] = "alpha";
    process.env["NEO_TIER"] = "fast";
    try {
      const again = loadConfig({}, { settingsDir: b.proj });
      expect(again.providerName).toBe("alpha");
      expect(again.modelTier).toBe("fast");
    } finally {
      delete process.env["NEO_PROVIDER"];
      delete process.env["NEO_TIER"];
    }
  });
});
