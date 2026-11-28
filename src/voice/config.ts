/**
 * voice/config.ts — 语音输入（issue #97）配置解析（纯逻辑，无 IO）。
 *
 * 设计纪律：
 *  - 默认关闭；只有显式 /voice on 才进入可录音态。
 *  - 转写后端可插拔：本机命令（command）或用户自配的 OpenAI 兼容 HTTP 端点（http），
 *    绝不绑定某一家账号。两种都不配时给出明确说明（availability.ts 负责），不静默失败。
 *  - 本模块刻意不放进 src/config.ts 的导出面（source-hygiene H1/H2 冻结了它），
 *    只由 config.ts 内部 import resolveVoiceConfig 填 cfg.voice。
 */

/** 转写后端：本机命令，命令读音频文件路径占位符 {file}，把转写文本写到 stdout。 */
export interface VoiceCommandBackend {
  kind: "command";
  /** 命令模板，{file} 会被替换成录音文件路径。 */
  command: string;
}

/** 转写后端：用户自配的 OpenAI 兼容 /v1/audio/transcriptions 端点。 */
export interface VoiceHttpBackend {
  kind: "http";
  /** 服务根地址，如 https://api.example.com/v1（会拼 /audio/transcriptions）。 */
  baseUrl: string;
  model: string;
  /** 可选 API key；留空表示端点不需要鉴权（本地服务常见）。 */
  apiKey?: string;
}

export type VoiceBackend = VoiceCommandBackend | VoiceHttpBackend;

export interface VoiceConfig {
  /** settings 里是否预开启。默认 false；运行时 /voice on 也会开。 */
  enabled: boolean;
  /**
   * 录音命令模板，{file} 替换为输出音频路径，{seconds} 替换为单次上限秒数。
   * 留空则按平台探测（见 availability.defaultRecordCommand），探测不到就明确报错。
   */
  recordCommand?: string;
  /** 转写后端。留空 = 未配置，checkVoiceAvailability 会给明确说明。 */
  backend?: VoiceBackend;
  /** 给转写后端的语言提示（如 zh、en）；不填则不传。 */
  language?: string;
  /** 转写完成后自动提交（默认 false = 插入光标处等用户回车）。 */
  autoSubmit: boolean;
  /** 单次录音上限毫秒（默认 120000）。到点自动停止并转写。 */
  maxDurationMs: number;
}

export const DEFAULT_VOICE: VoiceConfig = {
  enabled: false,
  autoSubmit: false,
  maxDurationMs: 120_000,
};

type Raw = Record<string, unknown>;

function isRaw(v: unknown): v is Raw {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function clampInt(v: unknown, min: number, max: number): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  return Math.min(max, Math.max(min, Math.floor(v)));
}

/** 解析 settings.voice 的 backend 段；非法形状返回 undefined + warning。 */
function parseBackend(raw: unknown, warnings: string[]): VoiceBackend | undefined {
  if (raw === undefined) return undefined;
  if (!isRaw(raw)) {
    warnings.push("voice.backend 必须是对象，已忽略。");
    return undefined;
  }
  const kind = typeof raw["kind"] === "string" ? raw["kind"].trim().toLowerCase() : "";
  if (kind === "command") {
    const command = typeof raw["command"] === "string" ? raw["command"].trim() : "";
    if (!command) {
      warnings.push("voice.backend.kind=command 缺少 command，已忽略。");
      return undefined;
    }
    return { kind: "command", command };
  }
  if (kind === "http") {
    const baseUrl = typeof raw["base_url"] === "string" ? raw["base_url"].trim() : "";
    const model = typeof raw["model"] === "string" ? raw["model"].trim() : "";
    if (!baseUrl || !model) {
      warnings.push("voice.backend.kind=http 需要 base_url 与 model，已忽略。");
      return undefined;
    }
    const apiKey = typeof raw["api_key"] === "string" && raw["api_key"] ? raw["api_key"] : undefined;
    return { kind: "http", baseUrl, model, ...(apiKey ? { apiKey } : {}) };
  }
  warnings.push(`voice.backend.kind="${kind}" 不认识（可选 command / http），已忽略。`);
  return undefined;
}

/**
 * 解析 settings.voice：
 *  - 缺省 / 非法形状 → 关闭 + 默认值的 VoiceConfig（不抛错，拼错的开关不该让 CLI 起不来）；
 *  - enabled / auto_submit 只认布尔；max_duration_ms 夹在 5s–30min。
 */
export function resolveVoiceConfig(raw: unknown): { config: VoiceConfig; warnings: string[] } {
  const warnings: string[] = [];
  if (raw === undefined) return { config: { ...DEFAULT_VOICE }, warnings };
  if (!isRaw(raw)) {
    return { config: { ...DEFAULT_VOICE }, warnings: ["voice 段必须是对象，已忽略。"] };
  }
  const enabled = typeof raw["enabled"] === "boolean" ? raw["enabled"] : DEFAULT_VOICE.enabled;
  const autoSubmit =
    typeof raw["auto_submit"] === "boolean" ? raw["auto_submit"] : DEFAULT_VOICE.autoSubmit;
  const maxRaw = clampInt(raw["max_duration_ms"], 5_000, 30 * 60_000);
  if (maxRaw === null && raw["max_duration_ms"] !== undefined) {
    warnings.push("voice.max_duration_ms 不是 5000–1800000 的整数，已回退默认值。");
  }
  const recordCommand =
    typeof raw["record_command"] === "string" && raw["record_command"].trim()
      ? raw["record_command"].trim()
      : undefined;
  const language =
    typeof raw["language"] === "string" && raw["language"].trim()
      ? raw["language"].trim()
      : undefined;
  const backend = parseBackend(raw["backend"], warnings);
  return {
    config: {
      enabled,
      autoSubmit,
      maxDurationMs: maxRaw ?? DEFAULT_VOICE.maxDurationMs,
      ...(recordCommand ? { recordCommand } : {}),
      ...(language ? { language } : {}),
      ...(backend ? { backend } : {}),
    },
    warnings,
  };
}
