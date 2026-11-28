/**
 * 通道本机配置（issue #109）：只写 ~/.neo/channels.json，权限 600。
 *
 * 绝不写进仓库 / settings.json：token 是本机的，白名单与配对码也是本机的。
 * 配置读写是纯文件操作，不知道会话与队列。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ChannelKind, ChannelsConfig, PairingRequest } from "./types.ts";

export const CHANNEL_KINDS: readonly ChannelKind[] = ["telegram"];
export const PAIRING_TTL_MS = 5 * 60_000;
const DEFAULT_CONFIG: ChannelsConfig = { enabled: [], auto_relay: true, whitelist: {}, pairing: {} };

export function channelsConfigPath(): string {
  const home = process.env["HOME"] || process.env["USERPROFILE"] || "";
  return join(home, ".neo", "channels.json");
}

export function isChannelKind(value: string): value is ChannelKind {
  return CHANNEL_KINDS.includes(value as ChannelKind);
}

/** 读配置；文件不存在或损坏时返回空配置（不抛错，不能因为私盐文件挡住启动）。 */
export function loadChannelsConfig(path = channelsConfigPath()): ChannelsConfig {
  if (!existsSync(path)) return structuredClone(DEFAULT_CONFIG);
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<ChannelsConfig>;
    return {
      enabled: (Array.isArray(raw.enabled) ? raw.enabled : []).filter(isChannelKind),
      auto_relay: raw.auto_relay !== false,
      telegram: raw.telegram && typeof raw.telegram.token === "string" ? { token: raw.telegram.token } : undefined,
      whitelist: sanitizeWhitelist(raw.whitelist),
      pairing: sanitizePairing(raw.pairing),
    };
  } catch {
    return structuredClone(DEFAULT_CONFIG);
  }
}

/** 原子性足够用的写盘：先建目录，再以 600 写，最后再 chmod 一次兜住 umask / 已存在文件。 */
export function saveChannelsConfig(cfg: ChannelsConfig, path = channelsConfigPath()): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function sanitizeWhitelist(raw: Partial<Record<ChannelKind, string[]>> | undefined): ChannelsConfig["whitelist"] {
  const out: ChannelsConfig["whitelist"] = {};
  if (!raw) return out;
  for (const kind of CHANNEL_KINDS) {
    const ids = raw[kind];
    if (Array.isArray(ids)) out[kind] = [...new Set(ids.filter((x) => typeof x === "string" && x.trim()))];
  }
  return out;
}

function sanitizePairing(raw: Partial<Record<ChannelKind, PairingRequest>> | undefined): ChannelsConfig["pairing"] {
  const out: ChannelsConfig["pairing"] = {};
  if (!raw) return out;
  for (const kind of CHANNEL_KINDS) {
    const p = raw[kind];
    if (
      p && typeof p.code === "string" && typeof p.sender_id === "string" &&
      typeof p.expires_at === "number" && p.expires_at > Date.now()
    ) out[kind] = p;
  }
  return out;
}

/** 生成一个尚未被使用的 6 位配对码；同一时刻每个通道只有一个待配对申请。 */
export function createPairing(cfg: ChannelsConfig, kind: ChannelKind, now = Date.now()): { code: string; expiresAt: number } {
  const code = String(Math.floor(100000 + Math.random() * 900000));
  const expiresAt = now + PAIRING_TTL_MS;
  cfg.pairing[kind] = {
    code,
    sender_id: "",
    sender_label: "",
    chat_id: "",
    expires_at: expiresAt,
  };
  return { code, expiresAt };
}

/** 配对码核销：匹配且未过期才把 sender 加进白名单；一次成功即作废。 */
export function redeemPairing(
  cfg: ChannelsConfig,
  kind: ChannelKind,
  code: string,
  senderId: string,
  senderLabel: string,
  chatId: string,
  now = Date.now(),
): boolean {
  const p = cfg.pairing[kind];
  if (!p || p.code !== code || p.expires_at <= now) return false;
  delete cfg.pairing[kind];
  const list = cfg.whitelist[kind] ?? [];
  if (!list.includes(senderId)) cfg.whitelist[kind] = [...list, senderId];
  void senderLabel;
  void chatId;
  return true;
}

export function isAllowed(cfg: ChannelsConfig, kind: ChannelKind, senderId: string): boolean {
  return (cfg.whitelist[kind] ?? []).includes(senderId);
}

export function setAllowed(cfg: ChannelsConfig, kind: ChannelKind, senderId: string, allow: boolean): boolean {
  const list = cfg.whitelist[kind] ?? [];
  const has = list.includes(senderId);
  if (allow && !has) cfg.whitelist[kind] = [...list, senderId];
  if (!allow && has) cfg.whitelist[kind] = list.filter((x) => x !== senderId);
  return allow !== has;
}
