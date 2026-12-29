import { resolve } from "node:path";
import { ConfigError, loadConfig, type Config } from "../config.ts";
import { bindProject, resolveProject } from "../project.ts";
import { c } from "../ui/theme.ts";
import {
  MISSING_SETTINGS_MESSAGE,
  runFirstUseOnboard,
  shouldEnterFirstUseOnboard,
  shouldFailForMissingSettings,
} from "./firstUseOnboard.ts";

/** Keep project discovery, onboarding and provider lookup on the same CLI working directory. */
export async function loadCliConfig(overrides: Partial<Config>, print: string | null): Promise<Config | number> {
  const projectMode = Boolean(process.env.NEO_PROJECTS_FILE);
  if (projectMode) {
    try {
      overrides.cwd = resolve(overrides.cwd ?? process.cwd());
      resolveProject(overrides.cwd);
    } catch (e) {
      console.error(c.err("Project 配置错误 " + (e as Error).message));
      return 2;
    }
  }
  const settings = projectMode ? { settingsDir: overrides.cwd, skipSpawnDir: true } : {};
  let cfg: Config;
  try {
    cfg = loadConfig(overrides, settings);
    // Only an interactive terminal may enter the first-use wizard.
    const flags = {
      settingsPath: cfg.settingsPath,
      print,
      isAcp: false,
      stdinIsTTY: process.stdin.isTTY === true,
      stdoutIsTTY: process.stdout.isTTY === true,
    };
    if (shouldEnterFirstUseOnboard(flags)) {
      const onboard = await runFirstUseOnboard();
      if (!onboard.ok) return onboard.exitCode;
      cfg = loadConfig(overrides, settings);
    } else if (shouldFailForMissingSettings(flags)) {
      console.error(c.err(`✖ ${MISSING_SETTINGS_MESSAGE}`));
      return 2;
    }
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    console.error(c.err(`✖ 配置错误：${e.message}`));
    return 2;
  }
  try {
    bindProject(cfg);
    return cfg;
  } catch (e) {
    console.error(c.err("Project 配置错误 " + (e as Error).message));
    return 2;
  }
}
