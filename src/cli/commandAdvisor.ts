/**
 * /advisor 斜杠命令（issue #162）。
 *
 * 独立文件：commandSystem / commandSession 已近行数上限。
 */
import {
  advisorWeakWarning,
  describeAdvisorBinding,
  ensureAdvisorBinding,
  parseAdvisorToken,
  persistAdvisorSettings,
} from "../config/advisor.ts";
import type { AdvisorConfig, ModelTier } from "../config/types.ts";
import { MODEL_TIERS, tierChoiceLabel, tierDisplayName } from "../config/types.ts";
import { userSettingsPath } from "../config/settingsPath.ts";
import { select } from "../ui/select.ts";
import { c } from "../ui/theme.ts";
import type { CommandContext } from "./commandContext.ts";

function printStatus(ctx: CommandContext): void {
  const { ui, agent, cfg } = ctx;
  const st = agent.advisorState;
  ui.blank();
  ui.kv("顾问", st.enabled ? c.accent("开") : c.muted("关"));
  ui.kv("绑定", describeAdvisorBinding(st));
  ui.kv("本会话咨询次数", String(st.consultCount));
  const warn = advisorWeakWarning(cfg.modelTier, st);
  if (warn) ui.warn(warn);
  ui.line(c.dim("用法：/advisor on|off|status|<档位>|<provider>/<model>"));
  ui.blank();
}

function applyState(
  ctx: CommandContext,
  next: AdvisorConfig,
  opts: { persist: boolean; announceDefault?: boolean },
): void {
  const bound = ensureAdvisorBinding(next);
  ctx.agent.setAdvisorState(bound);
  ctx.cfg.advisor = bound;
  ctx.agent.refreshSystemPrompt();
  ctx.meta.advisor = {
    enabled: bound.enabled === true,
    ...(bound.tier ? { tier: bound.tier } : {}),
    ...(bound.provider ? { provider: bound.provider } : {}),
    ...(bound.model ? { model: bound.model } : {}),
  };
  if (opts.persist) {
    try {
      persistAdvisorSettings(bound, userSettingsPath());
    } catch (e) {
      ctx.ui.warn("写回 settings.advisor 失败：" + (e instanceof Error ? e.message : String(e)));
    }
  }
  const warn = advisorWeakWarning(ctx.cfg.modelTier, bound);
  if (warn) ctx.ui.warn(warn);
  if (
    opts.announceDefault &&
    bound.tier === "deep_reasoning" &&
    !next.tier &&
    !(next.provider && next.model)
  ) {
    ctx.ui.info("尚未绑定顾问模型，已默认 deep_reasoning（deep）。");
  }
}

export async function handleAdvisorCommand(arg: string, ctx: CommandContext): Promise<void> {
  const { ui, agent, selectDeps } = ctx;
  const token = arg.trim();

  if (token === "") {
    if (!process.stdin.isTTY) {
      printStatus(ctx);
      return;
    }
    ui.stopSpinner();
    ui.blank();
    const cur = agent.advisorState;
    const options = [
      {
        label: "关闭顾问",
        hint: cur.enabled ? undefined : "当前",
        value: "off",
      },
      ...MODEL_TIERS.map((t) => ({
        label: "档位 · " + tierDisplayName(t),
        hint: cur.enabled && cur.tier === t && !cur.provider ? "当前" : undefined,
        value: t,
      })),
    ];
    let initial = 0;
    if (!cur.enabled) initial = 0;
    else if (cur.tier && !cur.provider) {
      const i = options.findIndex((o) => o.value === cur.tier);
      if (i >= 0) initial = i;
    }
    const choice = await select("顾问：开关与档位", options, { ...selectDeps, initial });
    if (!choice) {
      ui.info("已取消。");
      return;
    }
    if (choice === "off") {
      applyState(ctx, { ...cur, enabled: false }, { persist: true });
      ui.success("顾问已关闭（绑定保留）。");
      return;
    }
    applyState(ctx, { enabled: true, tier: choice as ModelTier }, { persist: true });
    ui.success("顾问已开启 · " + tierChoiceLabel(choice));
    return;
  }

  const parsed = parseAdvisorToken(token);
  if (parsed.kind === "invalid") {
    ui.warn(parsed.reason);
    return;
  }
  if (parsed.kind === "status") {
    printStatus(ctx);
    return;
  }
  if (parsed.kind === "off") {
    applyState(ctx, { ...agent.advisorState, enabled: false }, { persist: true });
    ui.success("顾问已关闭（绑定保留）。");
    return;
  }
  if (parsed.kind === "on") {
    const cur = agent.advisorState;
    applyState(
      ctx,
      { ...cur, enabled: true },
      { persist: true, announceDefault: !(cur.tier || (cur.provider && cur.model)) },
    );
    ui.success("顾问已开启 · " + describeAdvisorBinding(agent.advisorState));
    return;
  }
  if (parsed.kind === "tier") {
    applyState(ctx, { enabled: true, tier: parsed.tier }, { persist: true });
    ui.success("顾问已开启 · " + tierChoiceLabel(parsed.tier));
    return;
  }
  applyState(
    ctx,
    { enabled: true, provider: parsed.provider, model: parsed.model },
    { persist: true },
  );
  ui.success("顾问已开启 · " + parsed.provider + "/" + parsed.model);
}
