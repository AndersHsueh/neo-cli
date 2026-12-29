/**
 * 配置类型、档位/协议常量和与加载过程无关的解析函数。
 *
 * 结构说明见 ../config.ts 文件头。本模块是叶子：不依赖 loadConfig。
 */
import type { EnvConfig } from "../env/types.ts";
import type { VoiceConfig } from "../voice/config.ts";
import type { ShellConfig } from "../shell.ts";
import type { HooksConfig } from "../hooks/types.ts";
import type { PromptSelectionConfig } from "../prompt/select.ts";
import type {
  InboundPolicy,
  MailboxConfig,
} from "../mailbox/types.ts";

class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export { ConfigError };

/**
 * issue #96：后台预压缩的默认触发比例（上下文使用率 0..1）。
 *
 * 缺省在 0.6 起后台生成摘要；压缩阈值缺省 0.75，于是留出约 15% 窗口的提前量。
 * 真正的取值由 settings 的 compact_prepare_ratio 覆盖，这里是缺省与夹紧的基准。
 */
export const DEFAULT_COMPACT_PREPARE_RATIO = 0.6;

/**
 * issue #96：预压缩触发比例的夹紧。
 *
 * 规则：比例必须**低于**压缩阈值（到阈值时直接用预备摘要，比率 ≥ 阈值就没有「提前」可言），
 * 且不低于 0.1（太低的比例会让预压缩几乎每轮都启动，白花 token）。
 * 越界的值不是报错而是夹回 —— 配置写错不该让会话直接起不来。
 */
export function resolvePrepareRatio(ratio: number, threshold: number): number {
  const upper = Math.max(0.1, threshold - 0.05);
  return Math.min(Math.max(ratio, 0.1), upper);
}

/**
 * issue #96：压缩相关配置的解析（阈值 + 后台预压缩开关/比例）。
 *
 * 放在类型模块而不是 config.ts：config.ts 的运行时导出被拆分残留守卫锁死
 * （tests/source-hygiene.test.ts H1），新解析函数只能从这里进。
 */
export function resolveCompactConfig(raw: Raw, dflt: Raw): {
  compactThreshold: number;
  compactBackground: boolean;
  compactPrepareRatio: number;
} {
  const threshold = num(raw["compact_threshold"], num(dflt["compact_threshold"], 0.75));
  const prepare = num(
    raw["compact_prepare_ratio"],
    num(dflt["compact_prepare_ratio"], DEFAULT_COMPACT_PREPARE_RATIO),
  );
  return {
    compactThreshold: threshold,
    compactBackground: bool(raw["compact_background"], bool(dflt["compact_background"], true)),
    compactPrepareRatio: resolvePrepareRatio(prepare, threshold),
  };
}

export function windowSourceFor(cfg: Config, providerWindow: number | null | undefined): "config" | "default" {
  if (providerWindow != null) return "config";
  return cfg.globalWindowExplicit ? "config" : "default";
}

export function num(v: unknown, d: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : d;
}
export function numOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
export function bool(v: unknown, d: boolean): boolean {
  return typeof v === "boolean" ? v : d;
}
/** 三态布尔：只认 true/false，其余（含缺失、"true" 字符串）一律 undefined = 未填。 */
export function boolOrUndef(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}
export function str(v: unknown, d: string): string {
  return typeof v === "string" && v.length > 0 ? v : d;
}

export function normalizeBaseUrl(u: string): string {
  return u.replace(/\/+$/, "");
}


/**
 * provider 的 API 协议。
 *
 * openai = OpenAI 兼容 /chat/completions；anthropic = Anthropic Messages /v1/messages。
 * 两者鉴权头与响应结构都不兼容，必须按声明的协议发请求，不能静默互相替代
 * （声明了多个协议时的回退见 llm.ts 的 endpointPlan）。
 */
export type ProviderType = "openai" | "anthropic";

/** 真正实现了请求层适配的类型。其余为「已声明但未接入」（未来新增协议时用）。 */
export const IMPLEMENTED_PROVIDER_TYPES: readonly ProviderType[] = ["openai", "anthropic"];

/** 协议优先级：两种都能通时优先 anthropic。 */
export const API_TYPE_PREFERENCE: readonly ProviderType[] = ["anthropic", "openai"];

export function isImplemented(type: ProviderType): boolean {
  return IMPLEMENTED_PROVIDER_TYPES.includes(type);
}

/** 模型档位。取值决定用 provider 下的哪个 *_model_name 字段。 */
export type ModelTier = "default" | "deep_reasoning" | "balanced" | "fast";

export const MODEL_TIERS: readonly ModelTier[] = [
  "default",
  "deep_reasoning",
  "balanced",
  "fast",
];

export const TIER_FIELD: Record<ModelTier, string> = {
  default: "default_model_name",
  deep_reasoning: "deep_reasoning_model_name",
  balanced: "balanced_model_name",
  fast: "fast_model_name",
};

export function isModelTier(v: string): v is ModelTier {
  return (MODEL_TIERS as readonly string[]).includes(v);
}

/**
 * 用户输入 → 规范档位名（v0.4.2）。内部/配置/路由仍用 `deep_reasoning`，
 * 这里只服务 `/tier`、`--tier`、task 等人类输入入口；大小写/空白不敏感。
 *
 * 为什么不在内部改名：`deep_reasoning_model_name` / `model_routes.deep_reasoning` /
 * 会话/测试/文档已按规范名落盘，改名需要 schema 迁移且会破坏旧 settings。
 */
export function normalizeTierName(input: string): ModelTier | null {
  const v = input.trim().toLowerCase();
  switch (v) {
    case "default":
    case "auto":
    case "dflt":
      return "default";
    case "deep_reasoning":
    case "deep-reasoning":
    case "deep":
    case "d":
    case "reasoning":
      return "deep_reasoning";
    case "balanced":
    case "balance":
    case "bal":
    case "b":
      return "balanced";
    case "fast":
    case "f":
      return "fast";
    default:
      return null;
  }
}

/** 展示用短名：内部 `deep_reasoning` → UI/命令里显示 `deep`；其余同名。 */
export function tierDisplayName(tier: ModelTier | string): string {
  return tier === "deep_reasoning" ? "deep" : tier;
}

/** 展示名 + 规范名（需区分时）：`deep (deep_reasoning)`；fast/balanced/default 只显示短名。 */
export function tierChoiceLabel(tier: ModelTier | string): string {
  const short = tierDisplayName(tier);
  return short === tier ? short : `${short} (${tier})`;
}

export interface ProviderConfig {
  name: string;
  /** 首选协议（= apiTypes[0]）。 */
  type: ProviderType;
  /**
   * 声明的全部协议，已按 API_TYPE_PREFERENCE 排序（anthropic 在前）。
   * 缺省 = [type]。多于一个时，请求层先用首选协议，遇到「该协议端点不存在」再回退下一个。
   */
  apiTypes?: ProviderType[];
  /** 首选协议对应的 base_url。 */
  baseUrl: string;
  /** 各协议各自的 base_url（未单独覆盖的回落到 base_url）。 */
  baseUrls?: Partial<Record<ProviderType, string>>;
  apiKey: string;
  /** 四个档位各自对应的模型 ID。 */
  models: Record<ModelTier, string>;
  /** 该 provider 的运行时参数；缺省时回落到全局值。 */
  maxTokens: number | null;
  temperature: number | null;
  contextWindow: number | null;
  /**
   * 模型能力的手写声明（P1）。undefined = 未填，交给 /models 探测补；
   * 填了就权威，探测结果不得覆盖。注意 maxTokens 是「请求输出预算」，不是能力上限。
   */
  vision?: boolean;
  tools?: boolean;
  reasoning?: boolean;
  /**
   * 模型单次输出上限（P3）。与 `maxTokens` 语义不同：后者是「本次请求要多少输出」，
   * 这里是「模型最多能给多少」。由探测写回填充，也可手写；null/undefined = 未填。
   * 展示口径仍遵循 P2：能力上限 ≠ cfg.maxTokens（见 buildModelCapabilityView）。
   */
  maxOutputTokens?: number | null;
  /**
   * 输出上限的**主动探测**配置（issue #8）。undefined = 未配置 = 关闭。
   * 只在交互启动、上限仍为空、`/models` 没给、7 天内没探过时才会真的发请求。
   */
  outputProbe?: OutputProbeSettings;
}

/** 档位 → 目标 {provider, model} 的绑定。跨供应商调度靠这个。 */
export interface RouteConfig {
  provider: string;
  model: string | null;
  /** 目标 provider 的协议未接入时，是否允许静默降级。 */
  fallbackAllowed: boolean;
}

/**
 * LLM 请求重试与超时策略（P0-1）。
 *
 * 只重试「尚未向用户输出任何增量」的失败；时间单位毫秒。
 * settings.json 的 `retry` 段可覆盖，缺省值见 DEFAULT_RETRY_CONFIG。
 */
export interface RetryConfig {
  /** 总尝试次数（含首次）。1 = 不重试。 */
  maxAttempts: number;
  /** 指数退避基数（毫秒）。 */
  baseDelayMs: number;
  /** 连接 + 首字节超时（毫秒）。 */
  connectTimeoutMs: number;
  /** 流式空闲超时（毫秒），每收到一个 chunk 重置。 */
  streamIdleTimeoutMs: number;
}

export const DEFAULT_RETRY_CONFIG: RetryConfig = {
  maxAttempts: 3,
  baseDelayMs: 500,
  connectTimeoutMs: 30_000,
  streamIdleTimeoutMs: 120_000,
};

/**
 * 工具并行策略（issue #11）。
 *
 * 刻意不做成 boolean：boolean 只有「全串行 / 全并行」两档，而全并行会让
 * write_file / edit_file / shell 之间失去顺序保证 —— 那不是我们要的。
 *  - "off"：请求体 parallel_tool_calls=false，本地一律串行（瘦网关兜底/排障用）；
 *  - "readonly"（默认）：请求体 true，本地只并行连续的可并行只读工具。
 */
export type ParallelToolCallsMode = "off" | "readonly";

export const DEFAULT_PARALLEL_TOOL_CALLS: ParallelToolCallsMode = "readonly";

/**
 * 解析 settings.parallel_tool_calls。接受 "off"/"readonly"（大小写不敏感），
 * 也接受布尔（true → readonly，false → off）方便手写；其余值一律回落到默认，
 * 不抛错 —— 一个拼错的开关不值得让整个 CLI 起不来。
 */
export function resolveParallelToolCalls(raw: unknown): ParallelToolCallsMode {
  if (typeof raw === "boolean") return raw ? "readonly" : "off";
  if (typeof raw === "string") {
    const v = raw.trim().toLowerCase();
    if (v === "off" || v === "false" || v === "none" || v === "serial") return "off";
    if (v === "readonly" || v === "read_only" || v === "true" || v === "on") return "readonly";
  }
  return DEFAULT_PARALLEL_TOOL_CALLS;
}

/**
 * 输出上限（`max_output_tokens`）主动探测的配置（issue #8）。
 *
 * 语义：只在「网关不给上限」时才会用请求去试边界，**默认关闭** —— 探测会真的花
 * 请求配额，必须是用户显式开启的能力，不能偷偷替所有人跑。
 */
export interface OutputProbeSettings {
  enabled: boolean;
  /** 一次探测最多发几个请求（1–8）。 */
  maxAttempts: number;
  /** 第一个候选预算；之后每档翻倍。 */
  start: number;
  /** 候选上限，防止为探极端值多花请求。 */
  cap: number;
}

export const DEFAULT_OUTPUT_PROBE: OutputProbeSettings = {
  enabled: false,
  maxAttempts: 3,
  start: 8_192,
  cap: 131_072,
};

function clampInt(v: unknown, min: number, max: number): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  return Math.min(max, Math.max(min, Math.floor(v)));
}

/**
 * 解析 settings 里的 `probe_max_output_tokens`：
 *  - 未配置（undefined）→ undefined，表示「用户没表达意图」，行为与今天完全一致；
 *  - 布尔简写 true/false → 只改 enabled；
 *  - 对象 → `{ enabled?: boolean, max_attempts?, start?, cap? }`，缺 enabled 视为开启；
 *  - 其它形状（字符串/数组/数字/null）→ undefined，不抛错 —— 拼错的开关不该让 CLI 起不来。
 *
 * 越界值夹紧：max_attempts 1–8、start ≥256、cap < start 时以 start 为准。
 */
export function resolveOutputProbe(raw: unknown): OutputProbeSettings | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "boolean") return { ...DEFAULT_OUTPUT_PROBE, enabled: raw };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const enabled = typeof rec["enabled"] === "boolean" ? rec["enabled"] : true;
  const maxAttempts = clampInt(rec["max_attempts"], 1, 8) ?? DEFAULT_OUTPUT_PROBE.maxAttempts;
  const start = clampInt(rec["start"], 256, Number.MAX_SAFE_INTEGER) ?? DEFAULT_OUTPUT_PROBE.start;
  const capRaw = clampInt(rec["cap"], 256, Number.MAX_SAFE_INTEGER) ?? DEFAULT_OUTPUT_PROBE.cap;
  return { enabled, maxAttempts, start, cap: Math.max(capRaw, start) };
}

/* ------------------------------------------------------------------ */
/* #59 有序模型备用链                                                  */
/* ------------------------------------------------------------------ */

/**
 * 备用链单项：明确的 provider + model。
 *
 * 与 `model_routes.<tier>.fallback_allowed`（档位目标协议不可用时向 default 降级）
 * 不是一回事：那是路由降级，这里是主模型请求失败后的有序备用链。
 */
export interface ModelTarget {
  provider: string;
  model: string;
}

/** 备用项上限：把「有界」变成可测试的配置约束，不是运行时自动截断。 */
export const MAX_MODEL_FALLBACKS = 8;

/** 校验一个 target：provider 必须存在且协议已接入，model 非空。 */
function assertModelTarget(target: ModelTarget, providers: ProviderConfig[], where: string): void {
  if (!target.provider || !target.model) {
    throw new ConfigError(`${where} 需要非空的 provider 与 model。`);
  }
  const p = providers.find((x) => x.name === target.provider);
  if (!p) {
    throw new ConfigError(
      `${where} 的 provider "${target.provider}" 不在 providers 列表中。` +
        `已配置：${providers.map((x) => x.name).join(", ") || "（无）"}`,
    );
  }
  if (!isImplemented(p.type)) {
    throw new ConfigError(
      `${where} 的 provider "${target.provider}" 声明为 ${p.type} 协议，但请求层尚未接入。` +
        `已实现：${IMPLEMENTED_PROVIDER_TYPES.join(", ")}。`,
    );
  }
}

/**
 * 严格解析 settings.model_fallback：只接受对象数组，不接受字符串简写、对象 map 或旧字段别名。
 * 缺省 / [] = 禁用；任何非法形状、未知 provider、空字段、重复项或超过 8 项都在模型请求前报错。
 */
export function resolveModelFallback(raw: unknown, providers: ProviderConfig[]): ModelTarget[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new ConfigError("settings.model_fallback 必须是对象数组（[{provider, model}, ...]）。");
  }
  if (raw.length > MAX_MODEL_FALLBACKS) {
    throw new ConfigError(`settings.model_fallback 最多 ${MAX_MODEL_FALLBACKS} 项（收到 ${raw.length} 项）。`);
  }
  const seen = new Set<string>();
  return raw.map((item, i) => {
    const where = `model_fallback[${i}]`;
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new ConfigError(`${where} 必须是 {provider, model} 对象。`);
    }
    const rec = item as Record<string, unknown>;
    const target: ModelTarget = {
      provider: typeof rec["provider"] === "string" ? rec["provider"].trim() : "",
      model: typeof rec["model"] === "string" ? rec["model"].trim() : "",
    };
    assertModelTarget(target, providers, where);
    const key = `${target.provider}\u0000${target.model}`;
    if (seen.has(key)) {
      throw new ConfigError(`${where} 与前面的备用项重复：${target.provider}:${target.model}。`);
    }
    seen.add(key);
    return target;
  });
}

/**
 * 解析 CLI --fallback <provider>:<model>：在第一个冒号分割，两侧 trim 后必须非空。
 * provider 名本身含冒号不支持，避免二义。
 */
export function parseFallbackTarget(text: string, providers: ProviderConfig[]): ModelTarget {
  const at = text.indexOf(":");
  if (at <= 0 || at === text.length - 1) {
    throw new ConfigError(`--fallback 需要 <provider>:<model>（收到 "${text}"）。`);
  }
  const target: ModelTarget = {
    provider: text.slice(0, at).trim(),
    model: text.slice(at + 1).trim(),
  };
  assertModelTarget(target, providers, "--fallback");
  return target;
}

/**
 * 把会话共享 cfg 切到目标 provider+model（#59）。
 *
 * 重新赋 provider/协议/key/baseUrl/model、输出预算、温度与窗口事实；
 * 不复制来源模型的 maxTokens / 窗口 / baseUrl / key / 协议，也不写 settings。
 * modelTier 保留当前展示档位，但 fallback 身份优先于档位路由。
 */
export function applyModelTarget(cfg: Config, target: ModelTarget): void {
  const p = cfg.providers.find((x) => x.name === target.provider);
  if (!p) throw new ConfigError(`备用目标 provider "${target.provider}" 不存在。`);
  if (!isImplemented(p.type)) {
    throw new ConfigError(`备用目标 provider "${target.provider}" 的 ${p.type} 协议未接入。`);
  }
  const g = cfg.globalDefaults;
  cfg.providerName = p.name;
  cfg.providerType = p.type;
  cfg.apiKey = p.apiKey;
  cfg.baseUrl = p.baseUrl;
  cfg.model = target.model;
  cfg.maxTokens = p.maxTokens ?? g.maxTokens;
  cfg.temperature = p.temperature ?? g.temperature;
  cfg.contextWindow = p.contextWindow ?? g.contextWindow;
  cfg.configuredContextWindow = cfg.contextWindow;
  cfg.contextWindowSource = windowSourceFor(cfg, p.contextWindow);
  cfg.configuredContextWindowExplicit = cfg.contextWindowSource === "config";
}

export interface Config {
  project?: import("../project.ts").Project;
  /** 当前选中的 provider（已解析为具体值）。 */
  providerName: string;
  providerType: ProviderType;
  apiKey: string;
  baseUrl: string;
  /** 当前档位。 */
  modelTier: ModelTier;
  /** 由档位解析出的实际模型 ID。 */
  model: string;
  /** 全部 provider，供 /provider 展示与切换。 */
  providers: ProviderConfig[];
  /**
   * 档位路由表：tier → {provider, model}。
   * 与 provider 内的 models 正交 —— 档位可以指向任意 provider 的任意模型。
   */
  routes: Record<ModelTier, RouteConfig>;
  /**
   * 本进程里用户明确指定的供应商（/provider 或 CLI --provider）。
   * 有值时，档位变化只改档位和该供应商在新档位下的模型，不按 model_routes 换供应商。
   * 不写回 settings；进程结束即失效。未指定时为 null/undefined，路由表照常决定供应商。
   */
  manualProvider?: string | null;
  /** 分类器自己用的模型与 provider（固定外部指定，避免循环依赖）。 */
  classifierModel: string;
  classifierProvider: string;
  /** 本次启动是否使用了旧版扁平配置。 */
  legacyFormat: boolean;
  /**
   * max_tokens 配置体检结果（issue #21 A）。加载时逐 provider 判定：
   * 输出预算 ≥ 上下文窗口 / 超过已声明的单次输出上限。空数组 = 无告警。
   * 只告警不改配置；启动时写入 boot 日志（交互与 -p 都不打印）。
   */
  maxTokensWarnings: string[];

  maxTokens: number;
  temperature: number;
  contextWindow: number;
  /** settings/provider/globalDefaults 当时的原始窗口值（不被探测结果覆盖，B2 用）。 */
  configuredContextWindow?: number;
  /**
   * contextWindow 的来源（v0.4.1 A2）：
   *  - config = settings 值；models_api/overflow_error = 自动探测；known = 兜底表；
   *    default = 无任何依据的 200,000 兜底（不是事实）。
   *  只用于 /context 展示与排障，不参与序列化。
   */
  contextWindowSource?: "config" | "models_api" | "overflow_error" | "known" | "default";
  /** configuredContextWindow 是否为用户显式配置（false = 模板/内置兜底，来源应记为 default）。 */
  configuredContextWindowExplicit?: boolean;
  /** settings 顶层是否显式写了 context_window（决定回落到全局默认时算 config 还是 default）。 */
  globalWindowExplicit?: boolean;
  /** 顶层全局默认。provider 未覆盖某项时用它，切换 provider 时据此回滚。 */
  globalDefaults: { maxTokens: number; temperature: number; contextWindow: number };
  compactThreshold: number;
  /**
   * issue #96：后台预压缩开关。true（缺省）= 接近阈值时后台提前生成摘要，
   * 到阈值直接替换、不卡当前轮次；false = 行为与 v0.5.1 完全一致。
   * 缺省按开启处理（compactBackground !== false）。
   */
  compactBackground?: boolean;
  /**
   * issue #96：后台预压缩的触发比例（上下文使用率 0..1）。
   * 必须小于 compactThreshold —— 到阈值时直接用预备摘要，不再同步压缩。
   * 缺省 DEFAULT_COMPACT_PREPARE_RATIO。
   */
  compactPrepareRatio?: number;
  maxToolIterations: number;
  toolOutputLimit: number;
  /**
   * LLM 重试/超时策略。所有字段都有默认值；测试可直接注入缩小的超时。
   * 缺省时 llm.ts 回落到 DEFAULT_RETRY_CONFIG。
   */
  retry?: RetryConfig;
  theme: string;
  showReasoning: boolean;
  /**
   * 提示词缓存（issue #95）。默认 true；false 时不打断点，请求行为与今日相同。
   * 缺省按开启处理（`promptCache !== false`）。
   */
  promptCache?: boolean;
  /**
   * 工具调用详情显示。false（默认）= 交互模式下紧凑单行（. / .. / ... 动画，下一个调用覆盖）；
   * true = 旧版 header + 缩进结果块。
   */
  toolcallInfoDetails: boolean;
  /**
   * 启动 banner 是否展开 endpoint / provider / tools·MCP（E2）。
   * 缺省 false：卡片只留标题、model〔tier〕· cwd、短提示。诊断走 /status。
   */
  bannerVerbose?: boolean;
  /** 粘贴增强配置（PRD docs/paste-enhancement-prd[done].md §5.7）。 */
  paste: PasteConfig;
  /** 跨会话消息配置（docs/cross-session-messaging-prd[done].md v1.2 §4.6 / §4.10）。 */
  mailbox: MailboxConfig;
  /** 入站策略；"auto" = 按接收方权限档自动判定。 */
  crossSessionInbound: InboundPolicy | "auto";
  /** 透传给服务端的思考开关；不设则不下发该字段，由服务端自行决定。 */
  thinking?: { type: "enabled" | "disabled" };
  /**
   * 工具并行策略（issue #11）。默认 "readonly"。
   *  - "off"：请求体 parallel_tool_calls=false，本地一律串行；
   *  - "readonly"：请求体 parallel_tool_calls=true，本地只把**连续的可并行只读工具**
   *    并行执行，写工具/有副作用的工具仍是串行屏障。
   * 不要把它做成「全并行」：写工具之间、写与其前后依赖必须保持顺序。
   */
  parallelToolCalls: ParallelToolCallsMode;
  cwd: string;
  settingsPath: string | null;
  /**
   * 全局技能库路径。默认 ~/.neo/skills。
   * 独立字段而非在 skills.ts 里硬编码 homedir()：测试必须能注入沙箱路径，
   * 否则会读写用户真实的技能库。
   */
  skillsStore: string;
  /** 额外技能目录（v0.4.1 B3）：按顺序只读扫描，用于外部技能包/团队共享目录。 */
  skillsExtraPaths?: string[];
  /**
   * 插件安装根目录（issue #38）。默认 ~/.neo/plugins；可注入以便测试不写用户真实目录。
   * 从 settings.json 的 `plugins_store` 读取。
   */
  pluginsStore?: string;
  /**
   * 用户级自定义子代理库路径（issue #36）。默认 ~/.neo/agents。
   * 必须可注入：测试不得扫描用户真实的 ~/.neo/agents/。
   */
  agentsStore?: string;
  /**
   * 记忆系统配置。PRD docs/memory-prd.md §6.3 + §A 配套。
   * 实现层用 `cfg.memory.userLevelDir ?? homedir()/.neo/memorys`（§7.3）：
   * 测试场景下 cfg.memory 总有值；真启动路径下 loadConfig 必填默认。
   */
  memory: MemoryConfig;
  /** 跨平台 shell 覆盖（v0.4.0 平台适配层；不填=自动探测）。 */
  shell?: ShellConfig;
  /**
   * MCP 外部工具服务器（issue #2）。settings.json 顶层 `mcpServers` 段，
   * 形状对齐 Claude Desktop / Cursor 的约定。缺省 = 不接任何外部工具。
   */
  mcpServers?: McpServerConfig[];
  /**
   * MCP 工具按需发现（issue #68）。settings.json 顶层 `mcp` 段。
   *
   * 只延迟 **MCP** 工具的 inputSchema；第一方工具始终全量装入。
   * 缺省 = `{ toolSearch: "auto", toolSearchThreshold: 10 }`（见 DEFAULT_MCP_CONFIG）。
   */
  mcp?: McpConfig;
  /**
   * 生命周期 hooks（issue #3）。settings.json 顶层 `hooks` 段。
   *
   * 定位：用户自配的生命周期脚本，**不是权限系统**。它只能阻断或放行到既有
   * 审批流程，不能把调用升级为免审批，也不能绕过 plan 拒绝。
   * 会话启动时加载一次 —— 改配置需重启（与 mcpServers 同口径）。
   */
  hooks: HooksConfig;
  /**
   * 自定义状态区（issue #57）。settings.json 顶层 `statusLine` 段。
   * null / 缺省 = 未配置，只显示内置状态行。解析见 src/tui/statusLine.ts。
   */
  statusLine?: StatusLineConfig | null;
  /** statusLine 配置告警（启动时写入 boot 日志，不打印）。 */
  statusLineWarnings?: string[];
  /** 环境探测/注入配置（v0.4.0；不填=默认开启、TTL 12h、注入+写 wiki 页）。 */
  env?: EnvConfig;
  /** 系统提示词三档选择（issue #20）。settings.json 顶层 `system_prompt` 段；缺省按 DEFAULT_SELECTION_CONFIG。 */
  systemPrompt: PromptSelectionConfig;
  /** 仓库地图（issue #15）：符号级地图注入系统提示词；`repo_map` 段可关/调预算。 */
  repoMap: RepoMapConfig;
  /** 语言服务器（issue #23）：编辑后诊断 + 只读符号导航；未配置 = 零开销。 */
  lsp: LspConfig;
  /** lsp 配置告警（启动时写入 boot 日志，不打印）。 */
  lspWarnings: string[];
  /**
   * 输出风格（issue #73）。展示和配置用 PascalCase 专名；Default 表示不加 style 段。
   * `/output-style` 只改本会话，不写回配置文件。
   */
  outputStyle: string;
  /** 未知 outputStyle 的告警；启动时写入 boot 日志。空数组 = 无告警。 */
  outputStyleWarnings: string[];
  /** #59 有序模型备用链；缺省空数组 = 禁用。与 model_routes.*.fallback_allowed 无关。 */
  modelFallback: ModelTarget[];
  /** issue #97：语音输入配置（默认关闭）。解析见 voice/config.ts，不在本模块导出面。 */
  voice?: VoiceConfig;
  /** voice 段配置告警；启动时写入 boot 日志。空数组 = 无告警。 */
  voiceWarnings?: string[];
  /**
   * 实验性开关（issue #71）。settings.json 顶层 `experimental` 段。
   *
   * `code_mode` / `agent_teams` / `workflows`。**光有这个布尔不够** ——
   * 开启判定还要看 `settingsPath` 是否就是 `~/.neo/settings.json`
   * （见各 flag）：工作区 / 启动目录 / 包内 settings.json 写 true 都不能开。
   */
  experimental?: ExperimentalConfig;
  /** issue #162：顾问默认（settings 顶层 advisor）。运行时可被 /advisor 与 --advisor 覆盖。 */
  advisor?: AdvisorConfig;
  /** advisor 段解析告警；启动时写入 boot 日志。空数组 = 无告警。 */
  advisorWarnings?: string[];
  /**
   * #70：本次进程是否处于 `--safe-mode` / `NEO_SAFE_MODE`。
   * 只是运行时标记，不从 settings.json 读取，也不写回。
   */
  safeMode?: boolean;
  /**
   * #63：本会话额外工作根（realpath，按加入顺序）。只是运行时状态：来自 `--add-dir` /
   * `/add-dir` / 会话元数据，不从 settings.json 读取，也不写回。整表替换、不原地改，
   * 子代理派出时的浅拷贝因此天然是快照。
   */
  additionalDirs?: string[];
  /**
   * #85：隔离子代理专用的运行时字段 —— 技能等「按项目根发现」的目录仍按父会话主根解析
   * （沿用父会话已加载的集合，不按 worktree 根再发现）。缺省 = 用 cwd。不从 settings 读。
   */
  discoveryCwd?: string;
}


/** settings.json 顶层 `statusLine` 段（issue #57）。业务解析在 tui/statusLine.ts。 */
export interface StatusLineConfig {
  command: string;
  padding: number;
  /** 秒；null = 只在事件时跑，不设定时器。 */
  refreshInterval: number | null;
  /** 秒。默认 2，上限 10。 */
  timeout: number;
}

/** settings.json 顶层 `experimental` 段（issue #71）。 */
export interface ExperimentalConfig {
  /** Code Mode（`run_js`）。默认关闭。 */
  codeMode?: boolean;
  /** Agent Teams（issue #92）：主会话拉起队友实例。默认关闭。 */
  agentTeams?: boolean;
  /** 动态工作流（issue #129）：`run_workflow`。默认关闭。 */
  workflows?: boolean;
}

/** settings.json 顶层 advisor 段（issue #162）。 */
export interface AdvisorConfig {
  enabled?: boolean;
  /** 档位绑定；与显式 provider/model 互斥时显式优先。 */
  tier?: ModelTier;
  provider?: string;
  model?: string;
  /** 单次咨询超时（毫秒）；缺省 120_000。 */
  timeoutMs?: number;
}

/**
 * 记忆系统配置（v0.2 记忆激活；规格 docs/001-memory-system-design[done].md §7.9）。
 *
 * v0.1.12 清理：随 deprecated 实现删除了一批从未被消费的字段
 * （cwdRelativeMode / worktreeIsolation / maxProfileChars / profileTokensLimit /
 * ingest / autoWriteIndex / noProfileInOneShot / platform / piiFilter / ingestJournal）。
 * 旧 settings.json 里的这些键会被静默忽略，不报错。
 */
export interface MemoryConfig {
  /** 总开关；false 时记忆读写全部 no-op。 */
  enabled: boolean;
  /**
   * 旧用户级目录（~/.neo/memorys）。只服务于 `/memory migrate` 与旧 profile.md 兼容读取；
   * v0.1.11 起记忆不再写这里。NEO_MEMORY_DIR 可覆盖。
   */
  userLevelDir: string;
  /** 用户级 wiki 根目录（NEO_USER_WIKI_DIR 可覆盖）。 */
  userWikiDir: string;
  /** 运行 journal 目录（NEO_MEMORY_JOURNAL_DIR 可覆盖）。 */
  journalDir: string;
  /** 每轮开始前的自动召回（R1）。 */
  autoRecall: {
    enabled: boolean;
    maxTokens: number;
    projectPages: number;
    userPages: number;
  };
  /** 轮末自动捕获（T1/T2）。 */
  autoCapture: {
    enabled: boolean;
    mode: "off" | "boundary" | "every_turn";
    modelTier: string;
    maxOpsPerTurn: number;
    maxPagesPerSession: number;
    minConfidence: number;
    minInferredConfidence: number;
    journalRetentionDays: number;
    flushTimeoutMs: number;
  };
  /** 静默模式：不打印「记忆 +N」提示。 */
  quiet: boolean;
  /**
   * 交互会话轮末按需后台 wiki 维护（issue #53，settings `memory.auto_maintain`，默认 true）。
   * false = 完全关闭自动增量编译与自动体检收口（手动 /ingest 不受影响）。
   */
  autoMaintain: boolean;
  /**
   * 运行时会话的记忆作用域（不落配置文件）。
   * -p 单次模式由组合根置为 "project"：只读写项目级记忆，
   * 避免服务器脚本场景混入操作员个人记忆。
   */
  scopeMode?: "both" | "project";
}

export type Raw = Record<string, unknown>;

/**
 * 一个 MCP stdio server 的配置（issue #2）。
 *
 * 形状对齐 Claude Desktop / Cursor 的 `mcpServers` 写法，用户不必为 neo 另学一套：
 *   "mcpServers": {
 *     "fs": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] }
 *   }
 * 对象形态（键即 server 名）与数组形态（每项带 name）都接受，见 parseMcpServers。
 */
export interface McpServerBase {
  /** server 名。工具名会拼成 `mcp__<name>__<tool>`，因此只允许 [A-Za-z0-9_-]。 */
  name: string;
  /** false = 跳过连接（保留配置但不启动）。 */
  enabled: boolean;
  /**
   * 该 server 的**全部**工具常驻上下文（issue #68）：即使启用了 MCP 延迟加载，
   * 它们的完整 schema 也始终在请求里。缺省 false。
   *
   * 粒度是 server 级，不做按工具名单 —— 一个 server 的工具通常同源同用途，
   * 按工具挑只会让配置更难解释。
   */
  alwaysLoad?: boolean;
}

/** 本地进程传输（issue #2）。 */
export interface McpStdioServerConfig extends McpServerBase {
  transport: "stdio";
  /** 可执行文件（npx / bunx / node / 绝对路径）。 */
  command: string;
  args: string[];
  /** 追加到子进程环境变量（在 process.env 之上覆盖）。 */
  env: Record<string, string>;
  /** 子进程工作目录；缺省 = neo 的 cwd。 */
  cwd?: string;
}

/**
 * 远程 HTTP 传输（issue #29，streamable HTTP）。
 *
 * 形状对齐主流 CLI：`{ "type": "http", "url": "https://…", "headers": { "Authorization": "Bearer …" } }`。
 * 首期只做静态 `headers`，不做 OAuth 浏览器登录（见 docs/mcp-http-prd.md 非目标）。
 */
export interface McpHttpServerConfig extends McpServerBase {
  transport: "http";
  /** 完整端点 URL（streamable HTTP 入口）。 */
  url: string;
  /** 额外请求头（鉴权等）。 */
  headers: Record<string, string>;
}

/**
 * 旧式 SSE 传输（issue #44，来源 #29 非目标）。
 *
 * `url` 是 **GET 长连接**地址；POST 目标由服务端首事件 `event: endpoint` 给出。
 * 与 `McpHttpServerConfig` 字段相同，但协议形态完全不同（见 `src/mcp/sseRpc.ts` 文件头）。
 */
export interface McpSseServerConfig extends McpServerBase {
  transport: "sse";
  url: string;
  headers: Record<string, string>;
}

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig | McpSseServerConfig;

/**
 * MCP 工具按需发现配置（issue #68）。settings.json 顶层 `mcp` 段。
 *
 * - `tool_search`：`"auto"`（默认，按条数阈值判定）/ `true`（强制启用）/ `false`（关闭，全量装入）。
 * - `tool_search_threshold`：`auto` 下的阈值 —— 可延迟 MCP 工具数 ≥ 它才启用延迟加载。
 *
 * 刻意**不**读 `ENABLE_TOOL_SEARCH` 环境变量，也不按上下文窗口百分比判定：
 * 条数可测、可讲，窗口百分比随模型与估算漂移，验收讲不清。
 */
interface McpConfig {
  toolSearch: "auto" | boolean;
  toolSearchThreshold: number;
}

/** `mcp` 段缺省值：auto + 阈值 10。 */
export const DEFAULT_MCP_CONFIG: McpConfig = { toolSearch: "auto", toolSearchThreshold: 10 };

/**
 * 解析 settings.mcp（issue #68）。
 *
 * 放在 types.ts 而不是 config.ts：本函数只依赖 McpConfig 与默认值，
 * 与 loadConfig 无关；留在 config.ts 会把那个文件顶过 1000 行工作上限。
 * 运行时不从 config.ts 重新导出它 —— config.ts 的运行时导出表是拆分前的快照。
 *
 * 非法值一律告警并回退默认（延迟加载是优化项，配置写错不能拖垮启动）：
 *  - `tool_search` 只接受 "auto" / true / false；
 *  - `tool_search_threshold` 必须是 ≥ 1 的整数（0 或负数会让「总是延迟」变成隐式默认，
 *    想强制启用请写 `tool_search: true`）。
 */
export function resolveMcpConfig(raw: unknown): { config: McpConfig; warnings: string[] } {
  const out: McpConfig = { ...DEFAULT_MCP_CONFIG };
  const warnings: string[] = [];
  if (raw === undefined || raw === null) return { config: out, warnings };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    warnings.push("mcp 必须是对象，已忽略该段（tool_search 回退 auto / 阈值 10）。");
    return { config: out, warnings };
  }
  const r = raw as Record<string, unknown>;
  const mode = r["tool_search"];
  if (mode === "auto" || typeof mode === "boolean") {
    out.toolSearch = mode;
  } else if (mode !== undefined) {
    warnings.push(
      `mcp.tool_search=${JSON.stringify(mode)} 不是 auto / true / false，已回退 auto。`,
    );
  }
  const threshold = r["tool_search_threshold"];
  if (typeof threshold === "number" && Number.isFinite(threshold) && threshold >= 1) {
    out.toolSearchThreshold = Math.floor(threshold);
  } else if (threshold !== undefined) {
    warnings.push(
      `mcp.tool_search_threshold=${JSON.stringify(threshold)} 不是 ≥1 的整数，已回退 ${DEFAULT_MCP_CONFIG.toolSearchThreshold}。`,
    );
  }
  return { config: out, warnings };
}

/**
 * 语言服务器配置（issue #23）。
 *
 * 设计：**不捆绑语言服务器**，只按配置启动用户本机已安装的命令（如
 * `typescript-language-server --stdio`）。没配 servers = 零开销（不 spawn、不扫盘）。
 */
export interface LspServerConfig {
  name: string;
  command: string;
  args: string[];
  /** 归这个 server 处理的后缀（含点，小写）。 */
  extensions: string[];
}

export interface LspConfig {
  enabled: boolean;
  servers: LspServerConfig[];
  /** 等编辑后诊断的超时（毫秒，默认 1500）。 */
  diagnosticsTimeoutMs: number;
}

export const DEFAULT_LSP: LspConfig = { enabled: false, servers: [], diagnosticsTimeoutMs: 1_500 };

/** 常见 server 的扩展名推断（用户没写 extensions 时兜底）。 */
function inferLspExtensions(name: string, command: string): string[] {
  const id = `${name} ${command}`.toLowerCase();
  if (id.includes("typescript") || id.includes("ts-ls") || id.includes("vtsls")) {
    return [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
  }
  if (id.includes("pyright") || id.includes("pylsp") || id.includes("python")) return [".py"];
  if (id.includes("gopls") || id.includes("go-")) return [".go"];
  if (id.includes("rust-analyzer") || id.includes("rust")) return [".rs"];
  return [];
}

/**
 * 解析 settings 顶层 `lsp`：
 *   "lsp": { "enabled": true, "servers": [ { "command": "typescript-language-server", "args": ["--stdio"] } ],
 *            "diagnostics_timeout_ms": 1500 }
 * 非法条目只跳过并给 warning（不让整个 CLI 起不来）。
 */
export function resolveLspConfig(raw: unknown): { config: LspConfig; warnings: string[] } {
  const warnings: string[] = [];
  if (raw === undefined) return { config: { ...DEFAULT_LSP, servers: [] }, warnings };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { config: { ...DEFAULT_LSP, servers: [] }, warnings: ["lsp 段必须是对象，已忽略。"] };
  }
  const r = raw as Raw;
  const enabled = typeof r["enabled"] === "boolean" ? r["enabled"] : DEFAULT_LSP.enabled;
  const timeoutRaw = numOrNull(r["diagnostics_timeout_ms"]);
  const diagnosticsTimeoutMs =
    timeoutRaw !== null && timeoutRaw >= 200 ? Math.min(10_000, Math.floor(timeoutRaw)) : DEFAULT_LSP.diagnosticsTimeoutMs;
  const servers: LspServerConfig[] = [];
  const list = r["servers"];
  if (Array.isArray(list)) {
    for (const [i, item] of list.entries()) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) {
        warnings.push(`lsp.servers[${i}] 不是对象，已跳过。`);
        continue;
      }
      const s = item as Raw;
      const command = str(s["command"], "").trim();
      const name = str(s["name"], command.split(/[\\/]/).pop() ?? `lsp-${i}`).trim() || `lsp-${i}`;
      if (command === "") {
        warnings.push(`lsp.servers[${i}]（${name}）缺少 command，已跳过。`);
        continue;
      }
      const argsRaw = s["args"];
      const args = Array.isArray(argsRaw) ? argsRaw.map((a) => String(a)) : [];
      const extRaw = s["extensions"];
      const extensions = Array.isArray(extRaw)
        ? extRaw.map((x) => String(x).trim().toLowerCase()).filter((x) => x.startsWith("."))
        : inferLspExtensions(name, command);
      if (extensions.length === 0) {
        warnings.push(`lsp.servers[${i}]（${name}）没有可用的 extensions（推断不出语言），已跳过。`);
        continue;
      }
      servers.push({ name, command, args, extensions });
    }
  } else if (list !== undefined) {
    warnings.push("lsp.servers 必须是数组，已忽略。");
  }
  return { config: { enabled, servers, diagnosticsTimeoutMs }, warnings };
}

/**
 * 仓库地图配置（issue #15）。settings.json 顶层 `repo_map` 段。
 *
 * 定位：给系统提示词注入一份**受预算限制的符号地图**（文件 → 主要导出/定义），
 * 让模型在大仓里先看见结构再 grep。默认开启、预算保守（800 tokens 估算）。
 */
export interface RepoMapConfig {
  enabled: boolean;
  /** 地图预算（按 4 字符 ≈ 1 token 估算成字符上限）。 */
  budgetTokens: number;
  /** 一次扫描最多读多少个源文件（防超大仓把启动拖慢）。 */
  maxFiles: number;
}

export const DEFAULT_REPO_MAP: RepoMapConfig = {
  enabled: false,
  budgetTokens: 800,
  maxFiles: 1_200,
};

/** 解析 `repo_map` 段：非法值回落默认；显式 enabled:false 才关闭。 */
export function resolveRepoMapConfig(raw: unknown): RepoMapConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ...DEFAULT_REPO_MAP };
  const r = raw as Raw;
  const enabled = typeof r["enabled"] === "boolean" ? r["enabled"] : DEFAULT_REPO_MAP.enabled;
  const budget = numOrNull(r["budget_tokens"]);
  const maxFiles = numOrNull(r["max_files"]);
  return {
    enabled,
    budgetTokens: budget !== null && budget >= 100 ? Math.min(8_000, Math.floor(budget)) : DEFAULT_REPO_MAP.budgetTokens,
    maxFiles: maxFiles !== null && maxFiles >= 10 ? Math.min(20_000, Math.floor(maxFiles)) : DEFAULT_REPO_MAP.maxFiles,
  };
}

/**
 * 粘贴增强配置（PRD docs/paste-enhancement-prd[done].md §5.7）。
 * settings.json 的 paste.* 段；整块缺省 = 功能开启（不做总开关，chip 语义上线后关闭会造成认知分裂）。
 */
export interface PasteConfig {
  /** 行数阈值。M1 结构性不生效（readline 行缓冲装不下 \n，含换行必折叠），为 M2+ 预留。 */
  foldLines: number;
  /** 单行字符数阈值：≥ 此值折叠为 chip。 */
  foldChars: number;
  /** 图片大小上限（字节），超限拒绝（PRD C6）。默认 8MB。 */
  imageMaxBytes: number;
}
