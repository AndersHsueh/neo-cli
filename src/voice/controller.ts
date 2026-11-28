/**
 * voice/controller.ts — 语音输入状态机（issue #97）。
 *
 * 状态：disabled → armed → recording → transcribing → armed。
 *  - disabled：默认（关闭）。F8 / 无参 /voice 第一下只开启（→armed），**不录音**；
 *    再按一下才开始录音。/voice on 同样是只开启不录音。
 *  - armed：已开但没在录；/voice（或 start）开始录音。
 *  - recording：正在录；/voice stop 结束并转写；/voice cancel 取消。
 *  - transcribing：转写中；此时忽略新的开始请求，避免重入。
 *
 * 关键：所有命令入口都**非阻塞**。录音与转写在后台跑，一个后台 waiter 独占
 * 生命周期；命令只是发信号（stop/cancel），不 await 音频IO。否则 drain 循环
 * 会被录音阻塞，用户就没机会敲 /voice stop 了。
 *
 * 控制器不直接碰终端或 composer：副作用（提示 / 插入 / 重绘）全部注入，纯逻辑可单测。
 * F8/Esc 只做最小按键接线（keys.ts 加一个 F8 动作 + composer 加一个可选 voice deps 回调），
 * 不改插入/粘贴/提交逻辑，与 #98 多模态附件路径完全隔离。
 */
import type { VoiceConfig } from "./config.ts";
import type { AvailabilityInput } from "./availability.ts";
import { checkVoiceAvailability } from "./availability.ts";
import { startRecording, cleanupAudio, type RecordingHandle } from "./recorder.ts";
import { transcribeAudio } from "./transcribe.ts";

export type VoiceState = "disabled" | "armed" | "recording" | "transcribing";

export interface VoiceDeps {
  cfg: VoiceConfig;
  availability: Omit<AvailabilityInput, "cfg">;
  /** 录音 handle 工厂；测试可注入。 */
  start?: typeof startRecording;
  /** 转写函数；测试可注入。 */
  transcribe?: typeof transcribeAudio;
  /** 给用户看的一句话提示。 */
  notify: (text: string) => void;
  /** 把转写文本插入输入框光标处（不自动提交）。 */
  insertText: (text: string) => void;
  /** 转写完成后立即提交（autoSubmit=true）。 */
  submit?: () => void;
  /** 状态变化后请求重绘，让状态行/提示反映录音中。 */
  redraw?: () => void;
}

export class VoiceController {
  state: VoiceState;
  private handle: RecordingHandle | null = null;
  /**
   * 代次令牌：每次开始/取消/关闭都 +1。异步的 consume/runTranscription 在 await
   * 回来后必须比对代次，否则「转写中取消」仍会把转写结果插进输入框（Boris 评审）。
   */
  private generation = 0;
  /** 最近一次错误，供 /voice status 展示。 */
  lastError: string | null = null;

  constructor(private readonly deps: VoiceDeps) {
    this.state = deps.cfg.enabled ? "armed" : "disabled";
  }

  private get cfg(): VoiceConfig {
    return this.deps.cfg;
  }

  /** /voice on：先做可用性检查，通过才进入 armed。 */
  enable(): boolean {
    const avail = checkVoiceAvailability({ ...this.deps.availability, cfg: this.cfg });
    if (!avail.ok) {
      this.lastError = avail.reason;
      this.deps.notify(`语音输入不可用：${avail.reason}`);
      return false;
    }
    this.state = "armed";
    this.lastError = null;
    this.deps.notify("语音输入已开启：输入 /voice 或 /voice start 开始录音，/voice stop 结束；/voice cancel 取消。");
    this.deps.redraw?.();
    return true;
  }

  /** /voice off：录音中先取消，再回到 disabled。 */
  disable(): void {
    this.generation += 1; // 使在途 consume/runTranscription 立即失效
    if (this.handle) {
      this.handle.cancel();
      this.handle = null;
    }
    this.state = "disabled";
    this.lastError = null;
    this.deps.notify("语音输入已关闭。");
    this.deps.redraw?.();
  }

  /**
   * 无参 /voice：开 / 开始 / 结束 的状态机切换。非阻塞。
   */
  toggle(): void {
    if (this.state === "disabled") {
      this.enable();
      return;
    }
    if (this.state === "armed") {
      this.beginRecording();
      return;
    }
    if (this.state === "recording") {
      this.stop();
      return;
    }
    this.deps.notify("正在转写，请稍候。");
  }

  /** 开始录音（非阻塞）：创建 handle 后由一个后台 waiter 独占其生命周期。 */
  beginRecording(): void {
    if (this.state !== "armed") return;
    const avail = checkVoiceAvailability({ ...this.deps.availability, cfg: this.cfg });
    if (!avail.ok) {
      this.lastError = avail.reason;
      this.deps.notify(`语音输入不可用：${avail.reason}`);
      return;
    }
    const start = this.deps.start ?? startRecording;
    let handle: RecordingHandle;
    try {
      handle = start({
        template: avail.recordCommand,
        maxDurationMs: this.cfg.maxDurationMs,
      });
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e);
      this.deps.notify(`无法开始录音：${this.lastError}`);
      return;
    }
    this.generation += 1;
    const gen = this.generation;
    this.handle = handle;
    this.state = "recording";
    this.deps.notify("● 录音中… 输入 /voice stop 结束并转写，/voice cancel 取消。");
    this.deps.redraw?.();
    // 后台独占 waiter：只有它消费 handle.wait()，避免 stop 与 waiter 双重消费。
    void this.consume(handle, gen);
  }

  /** 结束录音（发信号，非阻塞）：真正的结果处理在 consume。 */
  stop(): void {
    if (this.state !== "recording" || !this.handle) return;
    this.state = "transcribing";
    this.deps.redraw?.();
    this.handle.stop();
  }

  /** 取消当前录音：删临时文件，回 armed，不插入任何文本。 */
  cancel(): void {
    if (this.state !== "recording" && this.state !== "transcribing") {
      this.deps.notify("当前没有正在进行的录音。");
      return;
    }
    this.generation += 1; // 关键：使在途 runTranscription 的 await 结果作废，不再 insertText
    this.handle?.cancel();
    this.handle = null;
    this.state = "armed";
    this.deps.notify("已取消本次录音，没有插入文字。");
    this.deps.redraw?.();
  }

  /** 后台 waiter：录音结束（手动 stop / 超时 / 异常）后的唯一处理入口。 */
  private async consume(handle: RecordingHandle, gen: number): Promise<void> {
    const result = await handle.wait();
    // 代次不符 = await 期间被 cancel/disable/新一轮取代：整段作废，绝不转写/插入。
    if (gen !== this.generation || this.handle !== handle) return;
    this.handle = null;
    if (!result.ok && result.cancelled) {
      this.state = "armed";
      return;
    }
    if (!result.ok) {
      this.state = "armed";
      this.lastError = result.error;
      this.deps.notify(`录音失败：${result.error}`);
      this.deps.redraw?.();
      return;
    }
    if (handle.timedOut) {
      this.deps.notify("录音达到时长上限，自动结束并转写。");
    }
    await this.runTranscription(result.filePath, gen);
  }

  private async runTranscription(file: string, gen: number): Promise<void> {
    // 进入转写前再校验一次代次（consume 到此处无 await，但保留防线）。
    if (gen !== this.generation) {
      cleanupAudio(file);
      return;
    }
    this.state = "transcribing";
    this.deps.redraw?.();
    const backend = this.cfg.backend;
    if (!backend) {
      this.state = "armed";
      this.deps.notify("未配置转写后端，无法转写。");
      this.lastError = "未配置转写后端";
      cleanupAudio(file);
      this.deps.redraw?.();
      return;
    }
    const transcribe = this.deps.transcribe ?? transcribeAudio;
    const result = await transcribe(file, backend, this.cfg.language);
    cleanupAudio(file);
    // 关键防线：转写 await 期间用户 cancel/disable 了 → generation 已变 →
    // 结果整段作废，绝不 insertText / submit / 改写状态（Boris 评审项 2）。
    if (gen !== this.generation) return;
    this.state = "armed";
    this.deps.redraw?.();
    if (!result.ok) {
      this.lastError = result.error;
      this.deps.notify(`转写失败：${result.error}`);
      return;
    }
    this.lastError = null;
    this.deps.insertText(result.text);
    this.deps.notify(`听写完成（${result.text.length} 字），已插入输入框。`);
    if (this.cfg.autoSubmit) this.deps.submit?.();
  }

  /** /voice status 的描述（供命令输出）。 */
  describe(): string {
    const stateLabel: Record<VoiceState, string> = {
      disabled: "关闭",
      armed: "已开启（待录音）",
      recording: "● 录音中",
      transcribing: "转写中…",
    };
    const lines = [`语音输入：${stateLabel[this.state]}`];
    if (this.lastError) lines.push(`最近错误：${this.lastError}`);
    if (this.state === "disabled") {
      lines.push("用 /voice on 开启（首期仅本地交互 TTY；-p / acp 不支持）。");
    } else {
      lines.push("/voice 开始/结束 · /voice cancel 取消 · /voice off 关闭");
    }
    return lines.join("\n");
  }
}
