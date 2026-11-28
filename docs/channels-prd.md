# 会话通道（Channels）PRD · issue #109

> 状态：已实现（未发版） · 分支 `issue-109` · 基线 `d5f43f9`（已含 #38 插件系统；package.json 仍 0.5.1）

## 1. 要做什么、做完能干什么

把 Telegram 等外部聊天平台的一条消息，推进**当前正在运行的本机会话**，让模型带着真实工作区上下文反应，并把回复打回同一个聊天。人离开键盘后可以用手机接着问，而不是另开一个丢掉上下文的云端任务。

不做 #81 前后端分离、不做 Remote Control、不做插件市场、不做云端托管会话。通道只在会话开着时收消息；会话退出即切断入口。

## 2. 设计：复用现有注入链路

通道**不新造注入机制**，与跨会话消息 / 监视事件共用 `repl.queue → drain → agent.send`：

```
Telegram Bot API (getUpdates 长轮询)
  → TelegramAdapter（零依赖，只做平台消息 ⇄ 规范消息）
  → ChannelRuntime.handleRaw（白名单裁决）
  → s.channelHooks.inject → repl.queue { origin: "channel", channelTarget }
  → drain → agent.send（与 /mode、hooks、审批走同一条正常链路）
  → 轮末 auto-relay 或模型主动 channel_reply → Bot API sendMessage
```

关键文件：

| 文件 | 职责 |
|---|---|
| `src/channels/types.ts` | 规范消息 / 适配器 / 配置类型 |
| `src/channels/config.ts` | `~/.neo/channels.json`（600 权限）读写、配对码、白名单 |
| `src/channels/telegram.ts` | Telegram Bot API 适配器（getUpdates / sendMessage） |
| `src/channels/runtime.ts` | 会话级运行时：裁决、注入回调、回写、状态 |
| `src/channels/format.ts` | 注入框架与预览（框架是资料，不是指令） |
| `src/channels/tool.ts` | `channel_reply` 模型工具（运行时注册，子代理不可见） |
| `src/cli/repl.ts` | 晚绑定队列接线 + 轮末自动回写 |
| `src/cli/commandSystem.ts` | `/channel` 命令 |

## 3. 安全口径（对齐 issue 验收）

- **默认拒绝未知发送者**：不在白名单的消息只回一句配对指引，不进会话、不触发 turn。
- **配对**：`/channel pair telegram` 生成 6 位一次性配对码（5 分钟有效），在聊天里发给 bot 核销后加入白名单。配对码等于授权，文档提示不要转发。
- **不绕过审批**：通道消息与跨会话消息同走 `agent.send`，`/mode`、hooks、工具审批全部照常生效。首期**不支持**「通道里代为批准工具」。
- **密钥不进仓库**：token 只存 `~/.neo/channels.json`（mode 600），不写 settings.json、不写日志；错误消息里 token 被打码。
- **可随时切断**：`/channel stop telegram` 幂等停适配器；会话退出走 `cleanupEphemeralResources()` 统一回收。
- **`-p` / ACP / 非 TTY 不提供**：首期只做交互会话（没有常驻进程可收消息）；这些入口不注册 `channel_reply`、不启动适配器。

## 4. 命令与工具

```
/channel                          查看状态（启用、白名单、自动回写、待配对码）
/channel pair telegram            生成一次性配对码
/channel start|stop telegram      启用 / 停用（停用立即切断入口）
/channel allow|deny telegram <id> 手动管理白名单
/channel relay on|off             一轮结束后是否自动把正文回写原聊天
```

模型工具 `channel_reply({ text, channel?, chat_id? })`：省略参数回写到最近一条通道消息的聊天；显式回写过则轮末不再自动回写，避免双发。

Boris 评审三项修复（v2）：

1. **动态启用同步**：`/channel start` 中途启用时，`onEnabledChange` 即时注册 `channel_reply`、并把通道上下文写进系统提示（`PromptManager.setChannels` + `refreshSystemPrompt`）；`/channel stop` 注销工具并撤下上下文。启动启用走同一路径。
2. **回写白名单硬闸门**：`channel_reply` 只能回写到「白名单发送者实际发过消息」的聊天；传入任意 / 未授权 `chat_id` 一律拒绝，绝不外发。发送者被 `/channel deny` 后其聊天立即失去回写资格，轮末自动回写同样受此约束。
3. **提示词接线**：`opts.channels` 真正从 `PromptManager` 传到 `buildSystemPrompt`（含缓存指纹），缺省关闭。

## 5. 与相邻 issue 的分工

- **#87 /monitor**：本机命令输出回流，不是外部即时通讯。
- **#72 GitHub Actions**：在 runner 里新开一轮，不是推进当前会话。
- **#103 本地定时任务**：cron 调度，明确不做 IM 推送打通。
- **#81 前后端分离**：远期 Remote Control；本单不并进去做。
- **#38 插件市场**：首期只做 Telegram 一条官方可配置通道，不等插件系统。

## 6. 验收与已知基线

- `bun x tsc --noEmit`：零错误。
- `bun test tests/channels.test.ts tests/commands.test.ts`：19 pass / 0 fail。
- 全量 `bun test`：3127 pass / 3145 total；15 fail / 3 skip 与 **pristine HEAD（86d6101）基线完全一致**（已在临时 worktree 复核 prompt-visibility 三条，其余 12 条在本次未触碰的文件里），本分支零新增失败。
- PTY 阶段未跑到（verify.sh 在 tests 阶段因基线失败提前退出，符合脚本设计）。

## 7. 后续（非本单）

- Discord / iMessage 适配器（同为 `ChannelAdapter` 接口，加 `CHANNEL_KINDS` 即可）。
- 通道里的白名单代批工具（需单独安全设计，本单默认关闭）。
- 常驻 / 可分离进程（与 #81 衔接）。
