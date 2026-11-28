/**
 * voiceCommand.ts — /voice 斜杠命令实现（issue #97）。
 *
 * 所有入口都非阻塞（录音/转写在 controller 后台跑），所以本处理器同步返回即可。
 * 控制器不存在（非交互 TTY / -p / ACP）时给明确说明，不静默吞掉。
 */
import { c } from "../ui/theme.ts";
import type { CommandContext } from "./commandContext.ts";

export async function handleVoiceCommand(arg: string, ctx: CommandContext): Promise<void> {
  const v = ctx.voiceController;
  if (!v) {
    ctx.ui.warn("语音输入仅在本地交互 TTY 可用；-p / 非 TTY / neo acp 模式不支持。");
    ctx.ui.info("如需配置转写后端，见 settings.json 的 voice 段（command 或 http，不绑定任何账号）。");
    return;
  }
  const sub = arg.trim().toLowerCase();
  switch (sub) {
    case "on":
      v.enable();
      return;
    case "off":
      v.disable();
      return;
    case "start":
      v.beginRecording();
      return;
    case "stop":
      v.stop();
      return;
    case "cancel":
      v.cancel();
      return;
    case "status":
      ctx.ui.line(c.text(v.describe()));
      return;
    case "":
      v.toggle();
      return;
    default:
      ctx.ui.warn(`未知参数 /voice ${arg}。用法：/voice [on|off|start|stop|cancel|status]`);
  }
}
