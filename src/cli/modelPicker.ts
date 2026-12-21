import type { Config } from "../config.ts";
import { probeModel } from "../llm.ts";
import { select, type SelectDeps } from "../ui/select.ts";

const frames = ["|", "/", "-", "\\"];
const concurrency = 4;

export function chooseModel(cfg: Config, models: string[], deps: SelectDeps, timeoutMs = 10_000) {
  const initial = Math.max(0, models.indexOf(cfg.model));
  const status = new Map<string, string>();
  let frame = 0;
  const options = models.map((model) => ({
    value: model,
    label: model,
    hint: model === cfg.model ? "当前" : undefined,
    suffix: () => status.get(model) ?? frames[frame]!,
  }));
  return select("切换到哪个模型？", options, {
    ...deps,
    initial,
    watch(repaint) {
      const menu = new AbortController();
      // 当前项优先，不改变菜单顺序。让动画时钟合并同一帧内的多次响应。
      const unique = new Set([models[initial]!, ...models]);
      const pending = unique.values();
      const timer = setInterval(() => {
        frame = (frame + 1) % frames.length;
        if (status.size === unique.size) clearInterval(timer);
        repaint();
      }, 120);

      async function worker() {
        for (const model of pending) {
          const start = performance.now();
          const signal = AbortSignal.any([menu.signal, AbortSignal.timeout(timeoutMs)]);
          const ok = await probeModel(cfg, model, signal);
          if (menu.signal.aborted) return;
          const ms = Math.round(performance.now() - start);
          status.set(model, ok ? `[${ms}ms]` : "[Off-line]");
        }
      }
      for (let i = 0; i < Math.min(unique.size, concurrency); i++) void worker();
      return () => {
        clearInterval(timer);
        menu.abort();
      };
    },
  });
}
