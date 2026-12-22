# neo

Matrix 风格的终端编程助手。用 Bun 写的 CLI harness，对接 OpenAI 兼容与 Anthropic Messages 两种协议的 LLM 网关。

```
  ﾐﾋﾉﾘﾔｶﾍ  Ｎ Ｅ Ｏ    wake up, neo... the matrix has you.
```

## 快速开始

```bash
cd neo
bun run src/index.ts                     # 交互模式：候选路径都没有 settings.json 时会引导配置并写入 ~/.neo/settings.json
cp settings.example.json settings.json   # 或自行撰写配置后再启动
bun run src/index.ts doctor              # 配置体检（只读报告，不进入 TUI、不发模型请求；别名 /doctor、/checkup）
bun run src/index.ts -p "用 glob 找出所有 .ts 文件"   # 单次模式
bun run src/index.ts -p "修到测试全绿" --drive "bun test" --max 5 --max-minutes 30 -y  # 无人值守长跑
```

### `-p` / 位置参数与管道 stdin（issue #161）

非交互 `-p` 与位置参数提示词在 stdin **不是 TTY** 时会读到 EOF，把内容作为附加上下文拼进提示词：

```text
<提示词>

<stdin>
<管道内容>
</stdin>
```

- 不想读管道：重定向 `</dev/null`（或确保 stdin 是 TTY）。
- `-p -`：stdin 整体当作提示词原样发送（不做斜杠拦截、不做 `@` 展开）；空 stdin 退出码 2。
- 上限 10 MiB；超限或含 NUL 退出码 2，不发请求。
- 位置参数分支（`neo <提示词>` 非 TTY）同样读管道并入提示词（不想读用 `</dev/null>`）。
- 开始读之前 stderr 会提示「正在读取 stdin…」；第三方 Node 宿主若把 stdin 留成不关闭的管道，会等到 EOF。


`-p --drive` 是无人值守长跑（issue #51）：每轮结束跑检查命令，`exit 0` = **已验证**；
未达成自动再发同一提示，直到达成 / 轮次到 `--max` / 墙钟到 `--max-minutes`。
可选 `--judge "<标准>"` 让模型判断完成条件（来源标注为**模型判断**，绝不冒充已验证）。
必须显式 `-y`（无人值守没有人类点确认，缺了直接用法错误 exit 2）。
退出码优先级为 `abort = 130 > hadError = 1 > drive`：`done + verified → 0`、`done + model → 3`，`exhausted` / `idle-stop` / `timeout` → `1`，SIGINT `130`，用法错误 `2`。结束时 stderr 打一行
`[drive] status=done source=verified rounds=2 elapsed=184s`，摘要格式不变。详见 `docs/oneshot-drive-prd[done].md`。

## GitHub Actions 集成（issue #72）

在 issue / PR 评论里 `@neo + 指令` 即可让 neo 在 Actions runner 里读上下文、改代码、开 PR 或评审。
本仓库自带 composite Action（`action.yml`）与三个 workflow 模板（`templates/github/`）。
安装：把模板复制进目标仓库 `.github/workflows/`，或跑 `bun run scripts/github-install.ts <目标仓库>`；
再在仓库 Secrets 配 `NEO_API_KEY` / `NEO_BASE_URL` / `NEO_MODEL`（可选 `NEO_GITHUB_TOKEN` 等）。
Action 用 secrets 在 CI 运行时生成临时 `settings.json`（写在 action 目录、0600、不在 workspace；
neo 子进程的 cwd 是中性空目录、env 剥离密钥），避免 neo 因缺配置 exit 2，且密钥不出现在仓库文件、
子进程 cwd 或 env 里。agent 若刻意用绝对路径仍可能读到它——本方案不是把密钥变成绝对不可读，详见 PRD §3.1。
触发需带边界的 `@neo`、仅 created/opened、actor 限 OWNER/MEMBER/COLLABORATOR，模板只 checkout base 分支
防 pwn-request。详见 `docs/github-action-prd.md`。

## 平台支持

| 平台 | shell | 状态 |
| --- | --- | --- |
| macOS | `$SHELL`（默认 zsh） | ✅ 实测（tsc / 2110 测试（另 3 skip） / PTY 32/32） |
| Ubuntu / Debian | `$SHELL`（默认 bash） | ✅ 实测（sp7, Ubuntu 24.04.4 LTS） |
| 其它 POSIX（dash/ksh/fish） | 自动探测 | ✅ 解析器支持；fish 不吃登录 PATH preamble |
| Windows 11 | `pwsh` → `powershell` → `cmd` | 🟡 **实验性，未实机验证**（见 PD-1） |

> **v0.5.10 发布验证（macOS arm64）**：类型检查通过，单测 3,592 项通过、0 失败，PTY 55 项通过、0 失败，`bash scripts/verify.sh` **ALL GREEN**。

> **v0.5.8 发布验证（Linux）**：`bun x tsc --noEmit` exit 0；3526 pass / 3 skip / 0 fail（200 文件）；PTY 54/0；`bash scripts/verify.sh` **ALL GREEN**。**v0.5.9（macOS 验证）**：`tsc` exit 0；TUI/主题/卫生 25 文件 374/0；核心 TUI PTY 12/0（含 `S52`）；全量 macOS 单测 3557 pass / 14 fail（14 条为 macOS 既有非 TUI 基线项）。表内 macOS 历史数字保留为历史记录。

Windows 启动用 `neo.cmd`（需要 Bun 在 PATH）；Linux/macOS 用 `neo.sh` 或 `bun run src/index.ts`。

### v0.4.1 实战可靠性

- 轮次诊断日志 `~/.neo/logs/turns/`；空响应/失败不再静默 `ok`，resume 会告警。
- 上下文窗口自动探测（`/models` + 溢出学习，落 `~/.neo/env/`），`/context` 看来源/用量；超限自动压缩重试一次。
- `ask_user`：模型可在关键分叉/破坏性操作前向用户提问（单选/多选/自由输入，Esc 取消；仅交互 TUI）。
- `web_search`（Bing RSS，无需 key）、`shell.cwd`、超长输出落盘 `~/.neo/tmp/`、`/export [id]`。
- `remember` 同步回执；技能支持 `skills_extra_paths` / `NEO_SKILLS_PATHS`。
- **v0.4.2**：tier 视觉语义（深思亮红 / 平衡绿 / 快速亮蓝 / 默认冰绿），状态条、spinner `⚡`、工具行、回答 `●` 随档位着色；分类切档在首次 LLM 请求前即时提示；`/tier deep|balanced|fast` 支持简写（内部仍规范名）。
- **v0.4.77**：写入 wiki 时校验正文里的 `[[链接]]` 目标 —— 本层没有会提示「缺失」，只在用户级/项目级另一层有会提示「在哪一层」（不阻断写入）。
- **v0.4.78**：托管 worktree 的路径比对统一走 canonical 口径 —— 仓库路径含软链时（macOS 的 `/var`、`/tmp`）清单不再恒空。
- **v0.4.79**：`max_tokens` 安全防护 —— 启动时体检并告警不合理配置；网关回**不透明 400** 时自动降级到安全值重发一次（只降不升、每次请求一次、不改你的配置）。
- **v0.4.81**：把剩余 11 条增强 + 2 处修复一次交付（open issue 清零）：`!` 输入态 shell 模式与 ask 模式死锁修复、`/loop` 定时/自节奏循环、`/` 渐进式命令菜单、MCP 远程 HTTP、后台子代理（`task background` + `/tasks`）、后台长驻 shell（`shell background`/`shell_output`/`/ps`，前台超时转后台）、仓库地图、按轮次回滚 `/rewind`、目标驱动续跑 `/drive`（只认可验证信号）、LSP 编辑后诊断与只读导航、路径作用域规则、`max_tokens` 边界发现。详见 `docs/release-notes/v0.4.81.md`。
- **v0.4.82**：issue #35 第 0/1 批 —— `/rewind` 只列用户轮次、`/compact` 后轮次下标平移、`-p` 非交互路径回收全部临时资源、`-p` 下斜杠命令明确提示；LSP 扩展（workspaceSymbol / callHierarchy / completion）、MCP 旧式 SSE 传输、后台子代理任务落盘。详见 `docs/release-notes/v0.4.82.md`。
- **v0.4.83**：issue #35 第 2 批 —— `/compact --from <轮次>` 定点压缩、Esc Esc 交互式 rewind 菜单、子代理对话落盘与 `/tasks chat` 续聊、仓库地图按 import 引用图排序（纯文本，不引 tree-sitter）。详见 `docs/release-notes/v0.4.83.md`。shell 探测顺序：`settings.shell.path` → `NEO_SHELL` → `$SHELL` → 平台默认 → `which` → `/bin/sh`；
- **v0.4.84**：目标驱动补齐两端 —— `/drive --judge "<标准>"` 模型判断完成条件（检查命令仍是硬条件，来源分「已验证/模型判断」标注）；`neo -p … --drive "检查命令" [--judge] [--max N] [--max-minutes M] -y` 无人值守长跑（退出码 0/1/130/2，stderr 摘要，`max_tool_iterations`×轮次×墙钟三层上限）。详见 `docs/release-notes/v0.4.84.md`。启动横幅后会显示实际使用的 shell。环境探测（`/env`）不需要模型，纯脚本采集，约 10ms。
- **v0.4.87**：拆分 7 个超过 1000 行的源文件（CLI 入口、命令分发、配置、Agent 循环、TUI 输入、工具注册、LLM），经 barrel / 再导出保持原 import 路径；新增源文件行数守卫（工作上限 1000 行）。无行为变化。详见 `docs/release-notes/v0.4.87.md`。
- **v0.4.88**：清理 v0.4.87 拆分残留（未用 import / 解构 / 死局部、挤行、错位 JSDoc），`src/config.ts` 公共 API 收回到拆分前；新增源码卫生守卫（config 导出清单、挤行、`tsc --noUnusedLocals` 在 src 下零告警）。无行为变化。详见 `docs/release-notes/v0.4.88.md`。
- **v0.4.89**：处理 v0.4.88 列出的后续项 —— 会话袋信箱状态改为实时值、输入历史 1000 条上限、修复粘贴图片 chip 编号为 `NaN` 的拆分回归；`ReplState` 改回显式类型，合并 6 组重复小工具函数，`tsconfig` 打开 `noUnusedLocals`。详见 `docs/release-notes/v0.4.89.md`。
- **v0.4.90**：完成 v0.4.89 遗留的 `loopSupport.ts` 整文件缩进统一，一并收齐 `composerInput.ts`、`sendTurn.ts`、`repl.drain` 与 `inputLayer.ts` 同类缩进；归位 `writeTurnLog` 注释、压缩多余空行。仅格式与注释调整，无行为变更，测试基线不变。详见 `docs/release-notes/v0.4.90.md`。
- **v0.4.91**：ACP 服务端落地 —— `neo acp` 作为 ACP v1 服务端供 Zed / JetBrains 拉起（工具事件、写文件 diff、编辑器权限 RPC、`session/cancel`），后续补斜杠命令广告、`session/set_mode`（映射 `ask` / `auto-edit` / `auto-all` / `plan`）、`session/load`、`usage_update`，并修掉取消后迟到批准仍写盘的竞态；取消/断连后后台 shell 按进程组回收、MCP 握手中断连回收，`SIGINT` / `SIGHUP` / `SIGTERM` 先 dispose 再退出；空闲时不再周期性唤醒 composer tick，`getStatus` 的 branch / ctxUsage 各自 500ms 节流；输入框补 `Ctrl+R` 历史反向检索与 `Ctrl+S` 草稿暂存，并按 Claude Code 对齐日常编辑能力（kill ring / 撤销 / 词级编辑 / 模式变色 / `Shift+Tab` 循环档位 / 排队收回，**不做 Vim**）；记忆侧新增轮末按需后台 wiki 自动增量维护（无活零模型调用，`memory.auto_maintain` 默认开）。详见 `docs/release-notes/v0.4.91.md`。
- **v0.4.92**：hooks 扩到主会话生命周期 —— 交互 / `-p` / ACP 主会话新增 `SessionStart`（仅 new / resume / clear）、`UserPromptSubmit`（每条真实输入一次，exit 2 在写历史与首个模型请求前阻断）、`Stop`（仅正常终止，exit 0 JSON `{"decision":"block","reason":"非空原因"}` 才请求一次续跑，共享原预算与额度）、`PreCompact`（手动/自动压缩前，exit 2 保留原历史与快照）；子代理与 wiki worker 不触发，未配置时行为不变。同时把生命周期 exit 0 的**语义载荷**（完整原始 stdout，1 MiB 原始字节上限）与给人看的**诊断尾部**（800 字符）分成两条通道，字段级上限 32000 字符、Stop reason 2000 字符，超载显式诊断而非降格为纯文本。详见 `docs/release-notes/v0.4.92.md`。
- **v0.4.93**：MCP 工具按需发现 —— 默认 `mcp.tool_search=auto`，可延迟 MCP 数达到阈值（默认 10）才启用，`true`/`false` 可强制；只延迟 MCP，第一方与 `tool_search` 始终全量。内置 `tool_search`（query + 可选 limit，默认 5、上限 10）按名字/描述大小写不敏感匹配，空查询/无命中返回空结果且不乱装；也可直接点名已注册未装入的 `mcp__*`（走现有审批并加入本会话已加载集合）。已加载集合只在会话内存，仅成功压缩 / `/clear` / 会话结束时丢弃，PreCompact 阻断不清；自动/近窗压缩成功后同一轮发给模型的 tools 会重算。同时把 legacy 上下文窗口算法委托给已 pin 的 `@neo/core-compat` 归档（#81 / K01），不改 ACP 协议。详见 `docs/release-notes/v0.4.93.md`。
- **v0.4.94**：交互 slash `/cd` 切换会话工作目录（#69）——只做交互命令、不是模型工具；不 `process.chdir()`，就地改会话 `cfg.cwd`。无参打印当前根，`/cd -` 回上一根；必做改挂失败整单回滚（含磁盘 `meta.cwd`），LSP 重启失败只警告，P2 在返回前 await 并把警告交给用户。会话文件仍在全局 `~/.neo/sessions/`，不搬家、不改 id。详见 `docs/release-notes/v0.4.94.md`。
- **v0.4.95**：实验性 Code Mode（`run_js`，#71）——默认关闭，仅交互 TUI 暴露；`NEO_EXPERIMENTAL_CODE_MODE=1` 开启，`=0` 一律获胜。P2 将 PromptManager 缺省改为 fail-closed，规划态 `/tools` 按暴露条件过滤，`confirm`/`approve` 响应 AbortSignal。同时纳入 #81 K45b：把纯叶适配委托给已 pin 的 `@neo/core-compat` 扩展归档（Agent 循环与带状态运行时仍留在 legacy 侧）。详见 `docs/release-notes/v0.4.95.md`。
- **v0.4.96**：`-p --json-schema` 结构化输出（#77）——仅 `-p` 增加该旗标，在 harness 层把进程级最终答案校验为符合给定 JSON Schema 的 JSON 值；不合规最多回喂 2 次（共 3 次尝试）。`json` 按需增加 `structured_output`，不删现有 `answer`；带旗标的 `text` 只把 stdout 收成那份校验通过的紧凑单行 JSON 值；`stream-json` 只在最终 `result` 携带该字段。不宣称与 Claude Code 或 Codex 兼容。详见 `docs/release-notes/v0.4.96.md`。
- **v0.4.97**：交互启动 Banner 改为圆角框线卡片（#83）——首行 `neo` + 版本，展示 provider（含 tier）、model、endpoint host、cwd 与工具摘要；一行提示原文为 `/help 查看命令 · ? 快捷键 · Shift+Tab 切换模式`。外宽 `min(终端列数, 80)`，`< 40` 列退化为无框纯文本；40 列下超长字段按内宽截断，右边框对齐。圆角框线只是视觉灵感，不宣称与 Claude Code 兼容。`-p` 与 `neo acp` 仍不打印 Banner。详见 `docs/release-notes/v0.4.97.md`。
- **v0.4.98**：会话默认名改为顺序编号 Neo#N（#82）——默认名单调递增、关闭后不复用；去掉角色池与 Mr.Anderson 渐变，标题改为静态 `Agent: <name>`。优先级：`--name` > `--resume`/`--continue` 旧名 > 默认 Neo#N；resume 保留历史名（含 Matrix 角色名）；碰撞后缀只留给显式 `--name`（及既有 `/rename`）。P2：计数器预留失败可见报错并 exit 2，不再发未预留的号；活持有者（含暂停）不会被偷锁；默认名撞名会重新分配另一个 Neo#N，不会静默变成 Neo#N-2。详见 `docs/release-notes/v0.4.98.md`。
- **v0.4.99**：自 v0.4.98 起合入、当时尚未发版、已随 v0.4.99 发布的 15 单。子代理 dispatch 校验排除表（#84）；交互 transcript 视图 Ctrl+O（#90）；初次使用引导配置 default provider（#88）；SubagentStart/Stop 生命周期 hook（#86）；`--safe-mode` 干净启动（#70）；`/doctor` 配置体检（#91）；按需加载嵌套 AGENTS.md / CLAUDE.md（#54）；`/output-style`（#73）；自定义命名子代理（#36）；MCP 资源与提示词（#67）；事件驱动监视（#87）；会话 fork（#65）；把排队消息在工具切点注入当前轮（#66）；`--add-dir`（#63）；会话 worktree（#85，含 detectRepo 相对路径修复，影响 #9 从子目录 `--worktree`：以前算错，现在按仓根算对）。详见 `docs/release-notes/v0.4.99.md`。
- **v0.4.100**：可脚本化自定义状态栏（#57）——`settings.statusLine` 跑一条 shell 命令，把会话 JSON 从 stdin 喂给它，输出画在输入框与内置状态行之间；不替换内置行，`--safe-mode` / `-p` / 非 TTY / ACP 不跑。并修复启动时 `default_provider` 的 endpoint 与陈旧 `model_routes` 里另一家模型名交叉绑定，启动屏和运行时请求不再混拼。详见 `docs/release-notes/v0.4.100.md`。
- **v0.4.101**：清理 README 过期的「尚未发版」状态段（#102）；ACP `dispose()` 回收 #87 monitor 进程组并临时隐藏 `monitor`（#100）；ACP 会话装配对齐 CLI：项目指令文件、嵌套注入、有序 `model_fallback` 与上下文/输出溢出写回（#101）。详见 `docs/release-notes/v0.4.101.md`。
- **v0.5.0**：优化。清理死代码与重复实现：去重 `userSettingsPath` / `packageRoot`，删除未使用的 `src/agent/index.ts` 与 `insideCwd` 等死导出，本地 `tryRealpath` 改用已有 `realish`，监视入队改用 `MONITOR_QUEUE_ORIGIN`，并补对撞文件头注释。无行为变更。详见 `docs/release-notes/v0.5.0.md`。
- **v0.5.1**：选档 `fits=false` 时把工具可见集接到真正发出的系统提示词和工具 schema（#104）。只发送预算内的优先级前缀，技能索引 / 记忆库索引 / 目录树成组裁，四个最小闭环工具始终保留；收窄后落入预算则不再按收窄前的开销报警。详见 `docs/release-notes/v0.5.1.md`。
- **v0.5.2**：自 v0.5.1 起已合入、当时尚未发版的功能。整文件覆盖前拒绝静默覆盖用户中途改动（#94）；Anthropic 提示词缓存断点与命中率（#95）；插件包 `/plugin`（#38）；MCP 技能 `server:skill`（#106）；后台预压缩（#96）；会话通道 `/channel`（#109，issue 仍开）；持久化本地定时任务 `/automation`（#103）；GitHub Actions 评论 `@neo`（#72）；Agent Teams `/team`（#92，issue 仍开）；工作区图片与 PDF 入模型（#98）；交互 Debug `/debug`（#99）；语音输入 `/voice`（#97，issue 仍开）；编辑器 AI 注释 `--watch-files` / `/watch`（#58）。详见 `docs/release-notes/v0.5.2.md`。
- **v0.5.3**：自 v0.5.2 起已合入、当时尚未发版的功能。实验性动态工作流 `run_workflow` 与 `/workflows`（#129，issue 仍开）：默认关，须 `experimental.workflows` 或 `NEO_EXPERIMENTAL_WORKFLOWS`；在飞上限 5，审批与主会话共用一条队列，保存到 `~/.neo/workflows/`。可暂停和继续（#133，issue 仍开）：暂停不再派新的子代理，在飞的跑完，排队留下；页脚 `p` 只在这一下真能暂停或继续时出现。详见 `docs/release-notes/v0.5.3.md`。
- **v0.5.4**：自 v0.5.3 起已合入、当时尚未发版的协议层。与 TUI 同源的工作流快照（#134，issue 仍开）：快照来自 `WorkflowRuntime.list()`，不扫 `~/.neo`；`workflow.snapshot` / `pause` / `resume` / `stop` / `save` 与 TUI 同语义；开关关掉时只允许 stop。实现不写 settings，也没有打开开关的协议字段。不含 neo-core-serve 与 app GUI。详见 `docs/release-notes/v0.5.4.md`。
- **v0.5.5**：发布 v0.5.4 以来已合入的 TUI、状态与记忆召回修复。Anthropic 协议下自动召回以「【记忆召回·结束】」收束，避免把用户指令拼进截断片段（#149）；项目记忆只读 `.neo/wiki`。另含此前已在主干、尚未发版的 TUI 与状态修复。详见 `docs/release-notes/v0.5.5.md`。
- **v0.5.6**：TUI 优雅化 E0–E5（#150 / #151）。工具结果实时落为 scrollback 卡片：只读成功一行，写/执行短卡片，并行按实例分开；每个回合恰好 1 行空行；启动 banner 默认瘦身，`banner_verbose` 展开；成功色与正文不再跟品牌色绑在一起；推理头收成 ✦，代码围栏流式与事后统一并加最低语法色。详见 `docs/release-notes/v0.5.6.md`。
- **v0.5.7**：发布 v0.5.6 以来已合入的供应商切档、记忆去重、`/clear` 会话复位与残留写锁自愈。手动指定供应商后 `/tier` 与自动分类只改档位与该供应商模型（#154，对应 #153）；去重不计为已写入（#158，对应 #155）；`/clear` 回到普通会话并清派生态、保留 usage（#159，对应 #156）；`withLock` 默认 120s 自愈残留写锁（#160，对应 #157）。详见 `docs/release-notes/v0.5.7.md`。
- **v0.5.8**：发布 v0.5.7 以来已合入的 `/advisor` 顾问与启动配置告警改写入 boot 日志。开启 `/advisor` 后，主模型可调用零参数 `advisor` 工具，把对话交给独立顾问模型，建议作为 tool result 留在主会话；默认顾问档为 `deep_reasoning`（PR #163，对应 #162）。启动时不阻断会话的配置告警写入按天 boot 日志，不再打到终端（#152）。详见 `docs/release-notes/v0.5.8.md`。
- **v0.5.9**：现代 TUI 视觉与主题改版 + 非 TTY 管道 stdin（#161）。默认配色切换为 **暖炭陶墨（carbon）**，新增 `/theme` 支持 **暖炭陶墨 / 曜石微光 / 日光纸白** 三套 24 位真彩色主题即时切换并持久化；顶部 Banner 改为大写 `NEO v<版本>` 且与输入框、审批/菜单/回滚/帮助浮层 100% 同宽严格对齐；底部状态栏改为左右双区并自动探测显示当前打开项目版本号（`package.json` / `Cargo.toml` / `pyproject.toml`）；工具行启用语义前缀与 `⎿` 折线，`deep_reasoning` 解耦为鸢尾紫；`.neo/wiki/` 纳入 `.gitignore`。详见 `docs/release-notes/v0.5.9.md`。
- **v0.5.10**：交互式 `/model` 会在每个模型名后显示探测动画，随后显示延迟（如 `[128ms]`）或 `[Off-line]`。可随时选择或按 Esc 退出。详见 [发布说明](docs/release-notes/v0.5.10.md)。
- **v0.5.11**：默认用 `smart` 在本地选择模型档位，`/auto hybrid` 开启按需模型复核，`/why` 查看判定依据和耗时。详见 [发布说明](docs/release-notes/v0.5.11.md)。
- **v0.5.12**：交互界面里 shell 不再单独占一行显示退出码。退出码为 0 时行末仍是 ✓；退出码非 0 但调用本身完成时，行末改为 x。同一轮连续两次及以上工具调用，执行中收在固定高度的滚动区，结束后只留一行「已执行 N 次工具调用」，避免把用户输入顶出屏幕。只完成一次调用时，仍保留原来的工具行。详见 [发布说明](docs/release-notes/v0.5.12.md)。
- **v0.5.13**：neo 发起的删除默认改为移入所在机器的垃圾桶（无系统垃圾桶时落到该机器 `~/temp/neo-trash/` 并记录原路径），`write_file` / `edit_file` 与覆盖已有目标的 `cp` 在改写前先留底，移动或留底失败就停且不回退直接删除；`ssh` 远端删除同样把守卫落到远端机器。只有用户明文点名清理 `~/temp` 里的具体文件时才允许真正删除。详见 [发布说明](docs/release-notes/v0.5.13.md)。

## 配置

`settings.json`（已在 `.gitignore` 中，不会误提交）：

```json
{
  "default_provider": "ipsa",
  "default_model_tier": "default",

  "classifier_provider": "ipsa",
  "classifier_model_name": "glm-5.3-flash",

  "providers": [
    {
      "provider_name": "ipsa",
      "api_type": "openai",
      "base_url": "https://ipsapro.isoftstone.com/thor/v1",
      "api_key": "sk-…",

      "default_model_name": "glm-5.3-flash",
      "deep_reasoning_model_name": "glm-5.3-flash",
      "balanced_model_name": "glm-5.3-flash",
      "fast_model_name": "glm-5.3-flash",

      "max_tokens": 16384,
      "temperature": 0.6,
      "context_window": 200000
    }
  ],

  "model_routes": {
    "default":        { "provider": "ipsa",    "model": "glm-5.3-flash" },
    "balanced":       { "provider": "ipsa",    "model": "glm-5.3-flash" },
    "fast":           { "provider": "ipsa",    "model": "l-deepseek-v4-flash" },
    "deep_reasoning": { "provider": "minimax", "model": "MiniMax-M3",
                        "fallback_allowed": true }
  },

  "compact_threshold": 0.75,
  "theme": "matrix",
  "show_reasoning": true
}
```

### 顶层字段

| 字段 | 说明 |
| --- | --- |
| `default_provider` | 启动用哪个 provider |
| `default_model_tier` | 启动用哪个档位 |
| `classifier_provider` | 分类器固定用哪个 provider |
| `classifier_model_name` | 分类器固定用哪个模型 |
| `model_routes` | 档位 → `{provider, model}` 绑定，见下 |
| `compact_threshold` | 上下文使用率超过该比例触发自动压缩 |
| `max_tool_iterations` | 单轮内最多工具调用轮数 |
| `tool_output_limit` | 单个工具结果的最大字符数 |
| `show_reasoning` | 是否显示模型思维链 |
| `toolcall_info_details` | 工具调用详情：`false`（默认）紧凑单行 + 动画；`true` 旧版 header + 缩进结果块（非 TTY 环境始终显示详情） |
| `theme` | 配色主题 |
| `shell` | 跨平台 shell 覆盖（`path` / `login` / `args`），见下 |
| `env` | 环境探测与注入（`enabled` / `probe_ttl_hours` / `prompt` / `wiki_page`），见下 |
| `mcpServers` | 外部 MCP server（stdio），工具动态注册为 `mcp__<server>__<tool>`，见下 |
| `hooks` | 生命周期 hooks（工具、会话、用户提交、停止与压缩事件），见下 |
| `statusLine` | 交互 TUI 自定义状态区（一条 shell 命令，见下） |

### statusLine —— 自定义状态区（issue #57）

配置写在获胜的那一份 `settings.json` 顶层 `statusLine`；第一份存在的文件全赢，不合并多层。
改配置要新开会话（neo 不做 settings 热重载；官方是存盘即重载，改 command 立刻跑且跳过防抖）。

布局：自定义行在输入框与内置状态行之间，不替换内置行。官方同样不替换 footer badges；
官方配置自定义后会藏 `? for shortcuts` 等 hint；neo 无这些 footer hint，也不藏内置行。

未配置或 `command` 为空则只有内置行，画面与现在完全一样。`--safe-mode`、`-p`、非 TTY、ACP 也不跑命令。
`--safe-mode` 会显式跳过 `statusLine`（帮助列举里写了 status line）。

失败 / 超时 / 非 0 / 空输出：只让自定义区空白，内置行不变，不往对话打错误、不弹横幅。

不按帧跑；事件防抖 300ms；会话开始第一次立刻跑；可选 `refreshInterval`（最小 1 秒）；
默认超时 2 秒、上限 10 秒（neo 自定；官方 schema 没有 timeout 字段）。
刷新集比官方多：`/cd`、`/add-dir`、`/worktree` 及对应工具、`/model`、`/clear`、额外根变化。

多行最多 5 行（丢底部）；`padding` 上限 8；stdout 硬上限 8KiB。均为 neo 自定。
ANSI / OSC 8 可输出，但不承诺可点击。

JSON 只含 neo 能诚实给出的官方字段名。`context_window.used_percentage` / `remaining_percentage`
用 `estimateTokens(messages, 当前工具规格) / contextWindow`，与内置行同一口径，不是官方
「最近一次 API 响应、只计 input/cache、不含 output」。`workspace.project_dir` 是经过
`-C` / `--worktree` 解析后、第一次进对话的主根，不要按进程启动目录对账。`version` 是 neo 版本。
没有费用、`rate_limits`、`prompt_cache`，也不输出 `transcript_path`。

不提供 /statusline 命令，只支持手写 settings。
这不是沙箱，也没有工作区信任对话框。用户自己 settings 里的命令按用户权限跑，口径与 hooks 相同。

例：

```json
{
  "statusLine": {
    "type": "command",
    "command": "~/.neo/statusline.sh",
    "padding": 0,
    "refreshInterval": 5,
    "timeout": 2
  }
}
```

### hooks —— 生命周期脚本（issue #3 / #56 / #64 / #86）

**先说定位：hooks 不是权限系统。** 它不定义 allow/deny 规则、不做命令策略表、不提供沙箱。
它只是「在几个固定时机，跑你自己写的脚本」。权限判定（`ask` / `auto-edit` / `auto-all` / `plan`）
完全不变：hook **只能阻断**（或放行到既有审批流程），**永远不能把调用升级为免审批**，
也不能绕过 plan 拒绝。

配置写在 `settings.json` **顶层**的 `hooks` 段（与 `mcpServers` 同级）：

```json
"hooks": {
  "enabled": true,
  "verbose": true,
  "PreToolUse":  [ { "command": "sh .neo/hooks/guard.sh",  "matcher": "shell", "timeout": 10 } ],
  "PostToolUse": [ { "command": "sh .neo/hooks/format.sh", "matcher": "/^(write_file|edit_file)$/",
                     "timeout": 30, "onFailure": "continue" } ],
  "TurnEnd":     [ { "command": "sh .neo/hooks/turn-end.sh", "timeout": 10, "onFailure": "continue" } ],
  "Notification":[ { "command": "sh .neo/hooks/notify.sh", "matcher": "permission_prompt", "timeout": 5 } ]
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `enabled` | 否 | 缺省 `false` —— 不配就是零开销，也不会有人被意外阻断 |
| `verbose` | 否 | 缺省 `true`：阻断/失败/超时都打到 UI；`false` 只保留阻断提示 |
| `PreToolUse` / `PostToolUse` / `TurnEnd` / `Notification` / `SessionStart` / `UserPromptSubmit` / `Stop` / `PreCompact` / `SubagentStart` / `SubagentStop` | — | 每个事件一个数组，按配置顺序执行 |
| `command` | 是 | shell 命令，经与 `shell` 工具同一套平台解析执行（`shell` 段配置同样生效） |
| `matcher` | 否 | 工具事件匹配工具名；`Notification` 匹配原因，`PreCompact` 匹配 `manual` / `auto`，`SubagentStart` / `SubagentStop` 只认 `agent_type`（本切为 `task`，不读 `agent_name`）。其余事件恒匹配 |
| `timeout` | 否 | 秒，缺省 30，上限 600（超上限截断并 warning） |
| `onFailure` | 否 | `continue`（缺省）/ `block`：PostToolUse / TurnEnd / UserPromptSubmit / PreCompact 的失败策略。SessionStart / Stop / SubagentStart / SubagentStop 失败仅诊断，Notification 恒不阻断 |

`matcher` 三种写法：精确名（`shell`、`write_file`）、末尾通配（`mcp__*`、`mcp__fs__*`）、
正则（`/^mcp__/`）。注意**不支持** `write_file|edit_file` 这种竖线写法 —— 那是正则语法的一部分，
要写就写成 `/^(write_file|edit_file)$/`。

**配置写错不会让 CLI 起不来**：单条写错（缺 `command`、`timeout` 非正数、`matcher` 正则非法、
事件名拼错）只丢弃该条并给一条可读 warning，其余照常加载。启动时打印告警，`/hooks` 可随时复查。

#### 事件与时机

| 事件 | 时机 | 能否阻断 |
| --- | --- | --- |
| `PreToolUse` | 工具执行前，**审批通过之后** | 能（退出码 2） |
| `PostToolUse` | 工具执行完成后（成功与失败都触发） | 不能撤销，只能把失败原因交给模型 |
| `TurnEnd` | 一轮 agent 回合结束（模型给出最终答复，含 `-p` 单次模式） | 能让该轮以出错结束 |
| `Notification` | ① 主代理**弹审批框之前**（`permission_prompt`）② 一轮结束（`turn_end`） | **不能**（恒不阻断） |

#### 会话与用户边界（#64）

交互、`-p`、ACP 主会话支持以下四事件；子代理与 wiki worker 不触发，未配置时行为不变。

| 事件 | 时机与输出 |
| --- | --- |
| `SessionStart` | `new` / `resume` / `clear` / `fork`（#65 扩展）；exit 0 上下文给主模型，失败诊断后继续 |
| `UserPromptSubmit` | 每条真实用户输入一次，先于历史写入与模型请求；exit 2 阻断，原因可见 |
| `Stop` | 模型正常结束而非工具迭代；仅 exit 0 JSON `{"decision":"block","reason":"非空原因"}` 请求一次续跑 |
| `PreCompact` | 手动/自动压缩之前；exit 2 保留原历史与快照，自动路径停止本轮且不重试 |

`SessionStart` / `UserPromptSubmit` / `PreCompact` 的 exit 0 stdout 可以是纯文本，或
`{"additionalContext":"附加指令"}`（只注入字段值，不重复注入 JSON 原串）。PreCompact 指令
**只给摘要器**，不落主历史。Stop 普通 stdout 不续跑；续跑共享原预算、取消信号与总迭代上限，
每条真实输入最多一次，drive/loop 内部轮不重置额度；abort/error 不续跑，最终收口不重复发
TurnEnd / Notification。ACP 诊断不写 stdout。

#### 子代理生命周期（#86）

`SubagentStart` / `SubagentStop` 跑在**父会话上下文**（`session_id` / `cwd` / `mode` / `turn` 用父代理，
载荷里的 `subagent` 为 `false`）。钩子打在 `runSubagent` 内部，因此覆盖 task 工具、后台 `/tasks`、
`/ingest` 以及同样走这条函数的 ACP 派出。wiki 维护 worker 虽然代码也走 `runSubagent`，但产品上
不算子代理，会显式关闭这两个 hook。

| 事件 | 时机与语义 |
| --- | --- |
| `SubagentStart` | 校验通过、真正派出之后。不可阻断，失败只诊断。本切不把 `additionalContext` 注入子代理。 |
| `SubagentStop` | 子代理结束时（`finally`，且只在已经打过 Start 时成对出现）。`reason` 为 `completed` / `error` / `cancelled`（`aborted` 一律 `cancelled`，即使同时有 `hadError`）。不复用 Stop 的一次续跑，也不做 prevent-stop；失败默认 continue。 |

`matcher` 只认 `agent_type`（本切唯一值 `task`），不读 `agent_name`。`agent_name` 在命名子代理（#36）上为该名字，通用 `task` 与不打 hook 的 wiki worker 仍为空字符串。`task_id`：前台为 `sg-N`（按父代理实例递增，只在真正打出 Start 时加一），
后台 `/tasks` 用已有的 `bg-N`。`description` 是任务 prompt，按 JS 字符串长度硬截断到 500 个字符。

`/tasks chat` 续跑（传入已有 `resume.messages`）不打第二次 Start，该次结束仍打 Stop——
**这次 Stop 可能没有成对的 Start**。`task_id` 用原任务的 `bg-N`，不会新生成 `sg-N`。
超时沿用默认 30 秒。

完整字段、失败策略、入口边界和验收见 [生命周期 hooks 规格](docs/lifecycle-hooks-prd[done].md)。
这是 neo 的事件子集，**不宣称完全兼容竞品**：不支持 fork / ENV_FILE，compact 不发 SessionStart。

**为什么 PreToolUse 在审批之后**：如果 hook 跑在审批之前，用户点「拒绝」时 hook 已经执行过
（副作用不可撤回），而且 hook 的「放行」会变成权限旁路。所以顺序被固化成
`审批 → PreToolUse → 执行`：被用户拒绝、被 plan 拒绝的调用**根本走不到 hook**。
hook 说放行，也只是「回到原本该有的审批流程」，不会让 `ask` 模式下的写操作免确认。

**为什么 Notification 在审批之前**：它存在的意义就是「我切到别的窗口了，回来看看」。
如果等审批通过之后才发，用户已经在点确认了，通知就没意义了。所以 `permission_prompt`
挂在 `ui.confirm` **之前**，与 PreToolUse 的顺序相反 —— 两者服务的目的不同，不要合并。

#### Notification（issue #56）—— 「在等你」与「跑完了」

`Notification` 是**面向人**的提醒信号，与 `TurnEnd`（面向模型/统计）并存且独立：两者都配时
同一时刻各跑各的。它**恒不阻断** —— 没有模型要喂回原因，退出码 2 与 `onFailure: "block"`
在这里都不生效，失败只进可读诊断。

| `reason` | 时机 | 额外字段 |
| --- | --- | --- |
| `permission_prompt` | 主代理即将弹出审批确认框（**审批之前**） | `tool_name`、`tool_input` |
| `turn_end` | 一轮结束（与 TurnEnd 同口径：只在主代理回合结束触发） | — |

`matcher` 在 Notification 上匹配的是 **`reason`** 而不是工具名（`/hooks` 里那一栏显示为
`reason=`）。缺省 = 全部原因。所以「只在跑完时提醒」写 `"matcher": "turn_end"`。

`tool_input` 是**审批框上那句人话描述**（如 `write_file — /path/x.ts`），不是原始参数 JSON：
通知文案要的是「在等你批什么」，原始 JSON 又长又可能带密钥。

neo **不做内置 OS 通知**（不弹桌面通知、不发终端 OSC）。要系统通知自己接：

```json
"Notification": [
  { "command": "osascript -e 'display notification \"neo 在等你确认\" with title \"neo\"'",
    "matcher": "permission_prompt", "timeout": 5 },
  { "command": "notify-send 'neo' '这一轮跑完了'", "matcher": "turn_end", "timeout": 5 }
]
```

#### 输入输出协议

hook 从 **stdin** 收一行 JSON，字段：

```json
{
  "event": "PreToolUse",
  "session_id": "20261107-151309-fwu920",
  "cwd": "/home/me/proj",
  "mode": "ask",
  "subagent": false,
  "turn": 3,
  "tool_name": "shell",
  "tool_input": { "command": "rm -rf build" }
}
```

- `PostToolUse` 额外带 `ok`（bool）、`result`（结果摘要，截断到 2000 字符）、`truncated`；
- `TurnEnd` 带 `turn_stats`：`finish_reason` / `tool_calls` / `iterations` / `aborted` /
  `had_error` / `error_message`；
- `Notification` 带 `reason`（`permission_prompt` / `turn_end`）；`permission_prompt` 时另有
  `tool_name` 与 `tool_input`（审批框上那句人话描述，不是原始参数 JSON）；
- `mode` 是当前生效权限模式（`ask` / `auto-edit` / `auto-all` / `plan`）；
- `subagent` 标明这次调用是否来自 `task` 子代理。

环境变量（可选，便于脚本直接取）：`NEO_HOOK_EVENT`、`NEO_HOOK_SESSION`、`NEO_HOOK_MODE`、
`NEO_HOOK_TOOL`（TurnEnd 无；Notification 仅在 `permission_prompt` 时有）、
`NEO_HOOK_REASON`（仅 Notification：触发原因）、`NEO_HOOK_SOURCE`（SessionStart）、
`NEO_HOOK_TRIGGER`（PreCompact）、`NEO_HOOK_AGENT_TYPE` / `NEO_HOOK_TASK_ID`
（SubagentStart / SubagentStop）。生命周期事件的 stdin 字段见上方规格。cwd 是 neo 的工作目录。

**旧工具/TurnEnd 事件退出码约定**（四个新事件的差异见上方规格）：

| 退出码 | 含义 |
| --- | --- |
| `0` | 放行 / 通过 |
| `2` | 阻断。原因取 stdout（纯文本，或 `{"reason":"..."}` / `{"message":"..."}` JSON），取不到则用 stderr |
| 其它非 0 | hook 自身出错（崩溃、脚本 bug、命令不存在），按 `onFailure` 处理 |

阻断原因会以 `已被 PreToolUse hook 阻断：<reason>` 的形式回给模型，模型能看到并改策略。

#### 失败处理：continue vs block

PostToolUse / TurnEnd 的 hook 失败（超时、崩溃、非 0 非 2）默认**不静默**：

- `onFailure: "continue"`（缺省）：给用户一条可读诊断（`PostToolUse hook（settings.hooks.PostToolUse[0]）失败：…`），
  工具结果原样保留，本轮不算出错；
- `onFailure: "block"`：**工具已经执行完、无法撤销**，所以「阻断」的定义是——
  - PostToolUse：把 `[hook PostToolUse failed: <原因>]` 追加到回给模型的工具结果末尾，
    并把该工具结果标记为出错，让模型看到并据此处理；
  - TurnEnd：把 `[hook TurnEnd failed: <原因>]` 并进本轮 `errorMessage` 并标记该轮出错，
    `-p` 模式因此以非 0 退出码结束（`1`）。

另外，退出码 `2` 在 PostToolUse / TurnEnd 上同样视为「明确要求阻断」，与 `onFailure` 无关。

**Notification 不适用上面两条**：它恒不阻断，退出码 `2` 与 `onFailure: "block"` 都不生效，
失败（非 0 / 超时 / 命令不存在）只给一条可读诊断（`Notification hook（settings.hooks.Notification[0]）失败：…`），
审批照常弹出、本轮不算出错。

#### 超时与失败隔离

每条 hook 独立起进程，超时用 `SIGKILL` 打**整个进程组**（`detached` 起的 shell 是组长），
`sleep 100 &` 这类子进程不会变成孤儿。超时、崩溃、命令不存在都转成可读诊断，
**不拖垮主循环、不挂死会话**。Ctrl+C 会连正在跑的 hook 一起杀掉。

#### plan / 只读语义

**plan 生效时（`/mode plan`、`--plan`、交互 `/plan` 规划态、`/review` 的临时只读），hook 一律不执行。**

理由：hook 是用户脚本，neo 无法保证它不写盘，而 plan 是对用户的只读承诺。
宁可少跑一次 hook，也不能让「只读审查」留下副作用。连带效果：

- plan 下被拒绝的工具调用不会触发 `PostToolUse`（它压根没执行）；
- `TurnEnd` 在 plan 下也不跑，因此也不会因为 hook 失败把一轮只读问答标成出错；
- `Notification` 同口径也不跑。plan 下工具被 `decidePermission` 直接拒绝、**根本不会弹审批框**，
  所以 `permission_prompt` 天然不触发；受影响的只有 `turn_end`，而 plan 通常是短会话。

#### 子代理语义

`task` 子代理的工具调用**同样触发** `PreToolUse` / `PostToolUse`（载荷里 `subagent: true`）——
子代理是「同一次用户请求里的工具执行」，绕过 hook 等于给 hook 留了一条结构性旁路
（危险命令派给子代理跑就躲过了拦截）。

`TurnEnd` **只在主代理回合结束触发**：子代理的回合不是用户眼里的回合，一次请求触发 N+1 次没有意义。
`Notification` 的 `turn_end` 同口径；`permission_prompt` 则照常（子代理也要审批）。

#### 生效时机

hooks 配置在**会话启动时加载一次**（与 `mcpServers` 同口径）。改了 `settings.json` 的 `hooks` 段
需要重启 neo 才生效。`/hooks` 列出当前已加载的条目与配置告警。

只认本地 `settings.json`：`settings.example.json` 里的示例 hook 不会在用户机器上被执行。

#### 示例一：拦截危险 shell 命令

`.neo/hooks/guard.sh`：

```sh
#!/bin/sh
# PreToolUse：从 stdin 读事件 JSON，命中危险模式就以退出码 2 阻断。
payload=$(cat)
cmd=$(printf '%s' "$payload" | sed -n 's/.*"command":"\([^"]*\)".*/\1/p')

case "$cmd" in
  *"rm -rf /"*|*"rm -rf ~"*|*"git push --force"*|*"git reset --hard"*)
    echo "危险命令被拦截：$cmd。请改用更保守的做法，或先向用户确认。" >&2
    exit 2
    ;;
esac
exit 0
```

```json
"hooks": {
  "enabled": true,
  "PreToolUse": [{ "command": "sh .neo/hooks/guard.sh", "matcher": "shell", "timeout": 10 }]
}
```

被拦时模型收到的工具结果是 `已被 PreToolUse hook 阻断：危险命令被拦截：rm -rf / …`，
它会换个做法继续，而不是卡住。

#### 示例二：编辑后自动 format

`.neo/hooks/format.sh`：

```sh
#!/bin/sh
# PostToolUse：工具写盘后跑格式化。只处理 .ts/.tsx，其它文件直接通过。
payload=$(cat)
path=$(printf '%s' "$payload" | sed -n 's/.*"path":"\([^"]*\)".*/\1/p')

case "$path" in
  *.ts|*.tsx) bunx prettier --write "$path" >/dev/null 2>&1 || exit 0 ;;
esac
exit 0
```

```json
"hooks": {
  "enabled": true,
  "PostToolUse": [{
    "command": "sh .neo/hooks/format.sh",
    "matcher": "/^(write_file|edit_file)$/",
    "timeout": 60,
    "onFailure": "continue"
  }]
}
```

格式化失败（没装 prettier、语法错）只给一条诊断，不会让工具结果变成错误 ——
`onFailure: "continue"` 就是为这种「锦上添花」的 hook 准备的。

### lsp —— 代码智能（编辑后诊断 + 只读导航，issue #23）

按配置启动**你本机已安装**的语言服务器（neo 不捆绑、不做沙箱；没配就是零开销）：

```json
"lsp": {
  "enabled": true,
  "diagnostics_timeout_ms": 1500,
  "servers": [
    { "command": "typescript-language-server", "args": ["--stdio"],
      "extensions": [".ts", ".tsx", ".js", ".jsx"] }
  ]
}
```

未显式配置时 `lsp.enabled` 默认为 `false`；显式布尔值优先。要把 LSP 打开，需在配置里写 `"enabled": true`。

- 安装示例：`bun add -g typescript-language-server typescript`（或你惯用的包管理器）。
- **编辑后诊断**：`write_file` / `edit_file` 落在被 server 处理的后缀上时，把该文件的新诊断摘要
  （前 10 条，`文件:行:列 [severity] 消息`）附在工具结果里；无 server / 无诊断时结果不变。
- **只读工具 `lsp`**：`operation = definition | references | hover`，参数 `file`、`line`（1 起）、`character`（1 起）；
  未配置/未连接会返回可读错误。`extensions` 省略时按 server 名/命令推断（typescript / pyright / gopls / rust-analyzer）。
- 启动失败的 server 只记 error 状态不拖垮会话；会话退出会关掉子进程。

### repo_map —— 仓库地图（issue #15）

系统提示词会带一份**符号级仓库地图**：每个源码文件后跟其主要导出/定义（TS/JS/Python/Go/Rust），
让模型在大仓里先看见结构、少做几轮盲扫。未显式配置时 `repo_map.enabled` 默认为 `false`；显式布尔值优先。打开后预算保守：

```json
"repo_map": { "enabled": true, "budget_tokens": 800, "max_files": 1200 }
```

- 生成时机：每次渲染系统提示词时生成，结果**缓存 20 秒**；改文件后最迟一次渲染生效。
- 预算：`budget_tokens`（按 4 字符≈1 token 折算字符上限）到顶就截断并标注；单文件最多 10 个符号、>300KB 跳过。
- 扫描：最多 `max_files` 个源文件，跳过 `node_modules/.git/dist/build/venv/target/vendor/.cache/.neo` 等目录。
- 关闭：`"repo_map": { "enabled": false }`；`/context` 的 `repo map` 行能看到文件数/符号数/估算 tokens/是否截断。
- 与「工作目录结构（最多两层）」并存：树说有什么文件，地图说哪个文件定义了什么，不重复灌同一信息。

### mcpServers —— 接入外部 MCP 工具（issue #2）

neo 可以连接 [MCP](https://modelcontextprotocol.io) server，把它们的工具动态注册进工具清单。
配置写在 `settings.json` **顶层**，形状对齐 Claude Desktop / Cursor，不用另学一套：

```json
"mcpServers": {
  "fs": {
    "command": "npx",
    "args": ["-y", "@modelcontextprotocol/server-filesystem", "/home/me/notes"],
    "env": {},
    "cwd": null,
    "enabled": true
  }
}
```

最小示例（filesystem MCP，只放开一个目录）：

```json
{
  "mcpServers": {
    "fs": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] }
  }
}
```

字段：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `command` | 是 | 可执行文件（`npx` / `bunx` / `node` / 绝对路径） |
| `args` | 否 | 参数数组 |
| `env` | 否 | 追加/覆盖子进程环境变量（在 `process.env` 之上） |
| `cwd` | 否 | 子进程工作目录，缺省 = neo 的 cwd |
| `transport` / `type` | 否 | `stdio`（缺省）、`http`（issue #29 streamable HTTP）或 `sse`（issue #44 旧式事件流） |
| `enabled` | 否 | `false` = 保留配置但不启动（缺省 `true`） |

**远程 HTTP（issue #29）**：改用 `url` + 静态 `headers`，不写 `command`：

```json
{
  "mcpServers": {
    "github": {
      "type": "http",
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": { "Authorization": "Bearer ghp_xxx" }
    }
  }
}
```

- 传输实现是 **streamable HTTP**：POST 到 `url`，响应支持 `application/json` 与 `text/event-stream` 两种形态，
  并把响应头 `Mcp-Session-Id` 回带到后续请求；`Authorization` 等静态 header 原样透传。
- 工具命名、审批、plan 拒绝、`/mcp` 面板与 stdio **完全一致**（不新增旁路）；OAuth 浏览器登录分期，首期用静态 token。
- 连接失败/401 只让该 server 进 error（错误带 URL 与状态码），其余 server 照常连接。
- **旧式 SSE（issue #44）**：`"transport": "sse"` + `url`（GET 长连接地址）。服务端首事件
  `event: endpoint` 给出 POST 目标（相对路径按 GET URL 解析），之后消息 POST 到该目标收 202，
  结果从 GET 长连接流回来。断流即在途请求立即失败，**不重连**（与 http 同口径：看 `/mcp`、重启 neo）。

也接受数组形态（与 `providers` 风格一致）：`"mcpServers": [{ "name": "fs", "command": "npx", ... }]`。

行为约定：

- **启动时连接**：对每个已启用的 server 执行 `initialize` + `tools/list`，工具以
  `mcp__<server>__<tool>` 注册（如 `mcp__fs__read_file`），远端 `inputSchema` 原样透传给模型。
- **单个 server 失败不拖垮启动**：失败只记一条可读错误（含 server 名、命令与 stderr 尾巴），
  其余 server 照常连接，主循环不受影响。`/mcp` 可随时查看每个 server 的连接状态、工具数与错误。
- **审批与内置工具同一条路径**：MCP 工具一律视为非只读（`sensitive`），走 `approve` /
  `decidePermission`。具体口径：
  - `ask`：逐个确认；
  - `auto-edit`：**仍需确认**（与 `shell` 同口径）—— auto-edit 放行的只是「本仓库的写盘」，
    而 MCP 工具的副作用我们完全不知道（可能写盘、可能发网络请求、可能删远端资源）；
  - `auto-all`：放行，不弹确认；
  - `/mode plan`、`--plan`、`/review`：工具**可见但调用被拒绝**；
  - 交互式 `/plan` 规划态：工具**对模型不可见**（从工具清单里摘掉）。
  非交互环境（`-p`）同样需要 `-y`。
- **退出清理**：正常退出、Ctrl+C、崩溃路径都会收掉子进程，不留孤儿 `node`。
- 只认本地 `settings.json`：`settings.example.json` 里的示例 server 不会在用户机器上被启动。



```json
"shell": { "path": null, "login": true, "args": null },
"env":   { "enabled": true, "probe_ttl_hours": 12, "prompt": true, "wiki_page": true }
```

- `shell.path`：绝对路径覆盖（不填=自动探测）；`shell.login`：是否登录 shell（默认 true，
  登录模式会前置父进程 PATH，保证 neo 能用的命令在 shell 工具里也能用）；
  `shell.args`：整体覆盖参数前缀（逃生口）。
- `env`：环境探测。静态快照写 `~/.neo/env/<machineKey>.json`（TTL 默认 12h）；
  `prompt` 控制是否注入系统提示词；`wiki_page` 控制是否渲染 `~/.neo/wiki/wiki/环境.md`。
  `-p`/非交互模式**只注入不落盘**。环境变量：`NEO_SHELL`、`NEO_ENV_DISABLE=1`。
- 环境块示例（模型在每轮对话里能看到的真实平台信息）：

```
- 平台：Ubuntu 24.04.4 LTS · x64（linux 6.17.0-23-generic）
- shell：/bin/bash（bash，登录 shell；命令必须兼容 bash，不要使用其它 shell 专有语法）
- 资源：4 核 · 内存 3.4G
- 工具：bun 1.4.4 · node 26.9.0 · git 2.43.0 · python3 3.12.3（未列出的工具不要假设已安装）
- 约束：远程 SSH 会话 · 无 GUI（不要建议打开浏览器/编辑器） · 非 root（需要提权时先说明）
```

### model_routes —— 档位与 provider 是两个正交轴

provider 里的 `*_model_name` 表示「**这个 provider** 在各档位上用什么模型」。
`model_routes` 表示「**这个档位** 该打到哪里」。两者正交：档位可以指向任意 provider 的任意模型。

```json
"model_routes": {
  "fast":           { "provider": "ipsa", "model": "l-deepseek-v4-flash" },
  "deep_reasoning": { "provider": "minimax", "model": "MiniMax-M3", "fallback_allowed": true }
}
```

可写简写形式 `"fast": "ipsa"`，等价于 `{provider:"ipsa", model:null}`（model 取该 provider 的同名档位）。

`fallback_allowed: true`（默认）表示目标不可用时自动降级到 `default` 档并告知。这与下面的有序备用链 `model_fallback` **不同义**，两处说明互不替代。

### model_fallback —— 有序模型备用链（issue #59）

顶层配置 `model_fallback: [{ "provider": "...", "model": "..." }]`，数组顺序即优先级、最多 8 项，缺省或 `[]` 禁用。CLI `--fallback <provider>:<model>` 可重复（任一项出现即整体替换配置链），`--no-fallback` 本次禁用，二者互斥。只有主 Agent 请求走备用链：同模型重试耗尽后有界切换、任何流式增量已发出后禁止切换、只有完整成功才提交目标、会话内保持且不自动回切、不写回 settings；用量按实际 provider/model 分桶。工具、检查、中断、上下文与普通参数错误不触发切换。

### 关于 classifier_provider

只有 `hybrid` 和 `llm` 调用分类模型。它们固定使用 `classifier_provider` 和 `classifier_model_name`，缺省为默认供应商及其 fast 模型。可用 `NEO_CLASSIFIER_PROVIDER` 和 `NEO_CLASSIFIER_MODEL` 覆盖。启用前请确认允许将请求片段发给该供应商。

### provider 字段

| 字段 | 说明 |
| --- | --- |
| `provider_name` | provider 标识，`default_provider` 引用它 |
| `api_type` | 协议：`"openai"`、`"anthropic"`，或两者的数组（见下）。旧字段 `provider_type` 仍识别 |
| `base_url` | 端点。openai 形如 `https://host/v1`；anthropic 写到 `https://host/anthropic` 即可（自动补 `/v1/messages`） |
| `anthropic_base_url` `openai_base_url` | 双协议时各自的端点，未写的回落到 `base_url` |
| `api_key` | 密钥 |
| `default_model_name` | 默认档位模型 |
| `deep_reasoning_model_name` | 深度推理档位 |
| `balanced_model_name` | 均衡档位 |
| `fast_model_name` | 低延迟档位 |
| `max_tokens` `temperature` `context_window` | 该 provider 的运行时参数，可覆盖顶层同名项 |

四个模型档位只需填 `default_model_name`，其余三档会回落到它的值。

### 关于 `api_type`

两种协议都已接入：`openai`（`/chat/completions`，Bearer 鉴权）与 `anthropic`（`/v1/messages`，`x-api-key` + `anthropic-version`；同时带 Bearer 以兼容只认它的网关）。内部消息模型仍是 OpenAI 形态，Anthropic 只在请求边界转换（`src/anthropicWire.ts`），所以会话历史、压缩、子代理在两种协议间通用。

同一网关两种协议都能用时，两个都填：

```json
{ "provider_name": "minimax", "api_type": ["anthropic", "openai"],
  "anthropic_base_url": "https://api.minimaxi.com/anthropic",
  "openai_base_url": "https://api.minimaxi.com/v1", "api_key": "…" }
```

- **优先 anthropic**，与数组里的书写顺序无关；
- 只有「anthropic 端点不存在（HTTP 404/405/501）」才回退 openai，回退不占重试预算，并记住结果（本进程内后续请求直接走可用的那个）；
- 鉴权失败（401/403）、参数错误（400）、限流、5xx **不回退** —— 换协议只会掩盖配置错误；
- 设了 `NEO_BASE_URL` 覆盖地址时，只按 `provider` 的首选协议走单一协议。

Anthropic 路径的差异处理：`system` 提到顶层字段，连续 `tool` 消息合并成同一条 user 的 `tool_result` 块，`parallel_tool_calls` 换成 `disable_parallel_tool_use`，`stop_reason` 映射回 `finish_reason`，`usage` 的输入 token 含缓存读写。多轮工具对话里的 `thinking` 块（含签名）会原样保存并回带，OpenAI 请求体里则剥掉该字段；会话落盘/恢复保留它。

**`max_tokens` 与模型上限。** Anthropic 协议里 `max_tokens` 必填，且服务端不会静默夹紧。上限因模型而异（MiniMax 实测：M3 / M3.1-Flash 为 524,288，M2.7 系为 196,608），而 provider 级的 `max_tokens` 四个档位共用。neo 会在收到「超过该模型上限」的 400 后解析出上限，夹紧并同轮重发一次（按 `provider|base_url|model` 记在进程内，不改写你的配置，并给出提示）。

**学到的上限会入账（issue #8）。** 上面那次「解析出上限」不再只活在内存里：若该 provider 的 `max_output_tokens` 是空的，neo 会把这个精确上限写进 `settings.json`（只填空字段，手写值优先，`max_tokens` 永不被改），并把证据记进 env 事实（`~/.neo/env/<machineKey>.json`）。零额外请求，属于「本来就要撞的墙，顺手把结论记下来」。

**查看模型是否能响应。** 每次打开交互式 `/model` 菜单，Neo 会向当前 provider 的每个不同模型发送固定的 `Hi`，最多生成 1 token，不带会话、文件或工具，可能产生少量费用。最多同时探测 4 个模型，每项限时 10 秒。延迟从发请求算到收到并解析回复，不含排队时间。`[Off-line]` 表示本次请求失败，也可能是限流或冷启动超时，仍允许选择。关闭菜单会停止探测。`/model <id>` 和非交互列表不发探测请求。

**网关什么都不说时，可以显式让它去试边界（默认关）。** 瘦网关的 `/models` 常常只回 `id/object/created/owned_by`，这时可以给 provider 加：

```json
"probe_max_output_tokens": { "enabled": true, "max_attempts": 3, "start": 8192, "cap": 131072 }
```

也接受布尔简写 `"probe_max_output_tokens": true`（其余取默认值）。开启后，**只在**「交互启动 + `max_output_tokens` 仍为空 + `/models` 没给 + 7 天内没探过」时才会真的发请求：从 `start` 起翻倍发最多 `max_attempts` 个极小请求（正文只有 `ok`），**只有服务端明确给出精确上限**才写回；不透明 400 / 上下文超长 / 鉴权失败 / 5xx 一律**不归因、不写配置**（单次观察不是事实）；阶梯顶全部成功也只记「已验证 ≥ X」，不改配置。`-p` 模式不探测，成本可控（默认最多 3 个请求）。

**但有些网关不告诉你上限**，只回一句不透明的 400（如 `request was rejected by an internal MaaS component`）。这种情况解析不出数字，neo 会在**本次请求内**把 `max_tokens` 夹到 8192 重发一次（只降不升、每请求一次、不写进记忆、不改你的配置），并给出提示；降级后仍失败则透传原始报错。所以「配大了 → 会话整个发不出请求」这个坑现在有兜底了。但兜底不是许可：**`max_tokens` 是输出预算，请按需要写（如 `32768`），不要写成接近 `context_window`** —— agent 的预压缩条件是「估算 + `max_tokens` > 窗口 × 0.98」，写得太大会让每一轮都先压缩一次。启动时 neo 也会体检：`max_tokens ≥ context_window` 或超过已声明的 `max_output_tokens` 时直接告警（只告警，不替你改配置）。

### 覆盖优先级

环境变量优先级高于配置文件：

`NEO_PROVIDER` / `NEO_TIER` / `NEO_MODEL` / `NEO_BASE_URL` / `NEO_API_KEY`

`NEO_SAFE_MODE=1`（也接受 `true` / `yes`，大小写不敏感）等效于 `--safe-mode`。

配置文件搜索顺序：当前目录 `settings.json` → 项目根 `settings.json` → `~/.neo/settings.json`。

**初次使用。** 候选路径都没有 `settings.json` 时，在终端交互运行 `neo`（不要加 `-p`）会进入向导：输入 `base_url` 与 `api_key`（输入只回显 `*`）、选择 OpenAI 或 Anthropic 协议、从网关 `/models` 列表里为 default / balance / fast / deep 各选一个模型、确认 `max_output_tokens`（模型能力上限，不是请求预算 `max_tokens`），并对 default 模型做一次连通测试。成功后写入 `~/.neo/settings.json`（权限 `0600`，不覆盖已有文件），然后正常启动。`-p`、非 TTY 和 `neo acp` 不会进入向导，会提示先跑一次交互 `neo` 完成初次配置并以 exit 2 退出，不发模型请求。环境变量（如 `NEO_API_KEY`）不会跳过本向导，也不会被偷偷写进文件。也可以仍用手写 `settings.json` 或复制 `settings.example.json`。

旧版扁平格式（顶层 `api-key` / `OpenAI` / `model_name`）仍能读取，会自动折算成一个名为 `legacy` 的 provider 并给出提示。

## 命令行

| 选项 | 说明 |
| --- | --- |
| `-p, --print <text>` | 单次执行一轮后退出 |
| `-m, --model <id>` | 直接指定模型 ID，绕过档位 |
| `-P, --provider <name>` | 切换 provider |
| `-t, --tier <name>` | 模型档位：`fast` / `balanced` / `default` / `deep_reasoning` |
| `--auto <name>` | 分类器：`smart`（默认）/ `hybrid` / `rule` / `llm` / `off` |
| `-C, --cwd <dir>` | 切换工作目录 |
| `-w, --worktree <name>` | 在托管 worktree 里开会话：`<仓库>/.neo/worktrees/<name>`，分支 `neo/<name>`（已存在则复用） |
| `-y, --yes` | 自动批准全部操作 |
| `--edit` | 自动批准写文件，执行命令仍需批准 |
| `--plan` | 只读，禁止一切写操作 |
| `-c, --continue` | 继续上一次会话 |
| `--resume [id]` | 恢复指定会话，默认最近一次 |
| `--fork` | 搭配 `--resume` 或 `--continue`，先分叉再运行（支持 `-p`）；单独使用报错 |
| `--sessions` | 列出历史会话 |
| `--no-reasoning` | 不显示思维链 |
| `--name <n>` | 设置本会话名字（跨会话寻址用） |
| `--output-format <fmt>` | 仅 `-p`：`text`（默认）/ `json`（结束时单行）/ `stream-json`（stdout JSONL） |
| `--fallback <provider>:<model>` | 有序模型备用链，可重复；任一项出现即整体替换 `settings.model_fallback`，最多 8 项 |
| `--no-fallback` | 本次禁用备用链，与 `--fallback` 互斥 |
| `--safe-mode` | 以干净配置启动，用于排查自定义项故障：不加载 `AGENTS.md` / 路径规则 / 技能 / 自定义子代理 / hooks / MCP / LSP / 仓库地图 / 记忆 wiki。登录、provider、模型、内置工具与 `/mode` 仍可用。启动时打印「当前为干净配置，自定义项未加载」。只影响本次进程，不改 `settings.json`。这不是沙箱。等效环境变量 `NEO_SAFE_MODE` |

### `-p --output-format stream-json`（issue #37）

只能与 `-p/--print` 同用；交互模式、`neo <prompt>` 非 `-p` 形式或缺 `-p` 都是用法错误 `2`（此时 stdout 仍输出 `error` + 一个 `result` 两行 JSONL，`session_id` 为 `null`）。stdout 是纯 JSONL，每行恰好一个信封：

```json
{"schema_version":"1.0","type":"init","session_id":"<会话 ID>","seq":1,"timestamp":"2026-11-14T09:01:23.827Z","data":{"provider":"example","model":"your-model-id","model_tier":"default","output_format":"stream-json","drive":false}}
```

信封固定六字段：`schema_version`（字符串 `"1.0"`）、`type`、`session_id`、`seq`（单 writer 从 1 严格递增）、`timestamp`（UTC ISO 8601）、`data`（恒为 JSON object）。事件共 9 类：`init`、`turn_started`、`assistant_message`、`tool_started`、`tool_finished`、`model_fallback`、`drive_finished`、`error`、`result`。

- 正常或已捕获失败**恰好一个 `result`**；`result.data` 为 `{ status, exit_code, provider, model, usage: { prompt, completion, reasoning, by_model }, drive, error }`。其中 `usage.reasoning` 是合法用量字段，不是思考链泄漏。
- 结构化模式（`json` 或 `stream-json`）下 Console、诊断、fallback 人类提示、drive `[drive]` 摘要与警告一律写 **stderr**；stdout 只归 JSONL writer。既有 `text` 与结束时单行 `json` 的 stdout 形状不变。
- `assistant_message` 不含 `reasoning` / `thinking_blocks` / 原始响应或签名思考块；工具参数与输出按 4000 Unicode code point 截断，敏感键（`api_key` / `authorization` / `token` / `secret` / `password` / `cookie` / `credential` 等）递归替换为 `"[REDACTED]"`。
- **EPIPE / stdout 写失败是「恰好一个 result」的唯一物理例外**：writer 立即关闭并触发 `agent.cancel()`，不再写任何 stdout（含 result），stderr 只发一条 `[stream-json] stdout closed; aborting`，退出 `1`。
- v1 schema 不承诺 Claude / Codex 兼容，不承诺 token 级文本流；破坏性变更会提升 `schema_version`。

### `neo doctor` —— 配置体检

`neo doctor`（交互会话里是 `/doctor`，别名 `/checkup`）对已有配置做一次只读体检：实际载入的 `settings.json` 是否可解析、provider / `api_key` 是否缺失、MCP 配置或（在已启动会话里）连接失败原因、hooks 配置告警、技能与规则是否损坏或重名，以及是否找到 `AGENTS.md` / 项目规则。报告按「问题 / 位置 / 建议」列出，默认不改任何文件；密钥只显示已配置或缺失（掩码为 `***`），不会写出明文。

这与 `--safe-mode`（#70，以干净配置启动排障）和初次使用向导（#88）分工不同：doctor 检查已有配置，不替代干净启动，也不会从本命令启动向导。若还没有 `settings.json`，它会提示先交互运行一次 `neo` 或参考 `settings.example.json`。CLI 为避免挂起不会实时连接 MCP；交互 `/doctor` 使用当前进程已加载的 MCP 状态。成功打印报告时退出码为 0（即便有发现）；用法错误为 2。

### `neo acp` —— 编辑器里的 ACP 服务端

`neo acp` 在 stdio 上跑一个 ACP v1 服务端，供 Zed / JetBrains 等支持 ACP 的编辑器作为外部 Agent 拉起。它与 TUI、`-p` 互斥：stdin/stdout 整条让给 ACP 协议（stdout 只有协议 NDJSON，诊断走 stderr），`-p` / `--output-format` / `--resume` 等会话参数一律不接受 —— 会话由编辑器在 `session/new` 里给出 cwd。MCP 服务沿用 `settings.json` 的 `mcpServers`（编辑器传入的 `mcpServers` 首期不接入）。鉴权沿用 `settings.json`，不需要额外登录。

Zed 的 External Agent（Custom Agent）配置，写进 Zed 的 `settings.json`：

```json
{
  "agent_servers": {
    "neo": { "type": "custom", "command": "neo", "args": ["acp"] }
  }
}
```

`command` 需要是 PATH 上的 `neo`；用源码运行时改成 `bun`，`args` 写成 `["run", "<仓库路径>/src/index.ts", "acp"]`。

## 交互命令

```
/help      帮助            /clear     清空上下文
/compact   压缩上下文      /cost      token 与 provider 统计
/auto      切换分类器      /why       上次分类判定与理由
/provider  切换 provider   /tier      切换档位（显示生效路由）
/model     查看/切模型     /tools     工具列表
/env [refresh] 环境快照（平台/shell/资源/工具链）；refresh 重采并写 wiki 页
/mcp       MCP server 状态（连接/工具数/错误）
/hooks     生命周期 hooks 列表与配置告警（不是权限系统）
/doctor    配置体检（别名 /checkup）：汇总 settings / MCP / hooks / 技能 / 规则问题，默认不改文件
/checkup   别名：/doctor
/mode      权限模式        /init      生成 AGENTS.md
/peers [name]  跨会话状态：列出存活会话 / 查单个
/worktree list          列出 neo 托管的 worktree（名/路径/分支/脏/当前）
/worktree remove <name> 清理托管 worktree（脏则拒绝；--force 需再确认一次）
/cd [路径]              本会话切换工作目录（对话保留；/cd 打印当前；/cd - 回上一根；支持路径补全）
/inbox     查看 held 消息；/inbox release <id> 放行一条
/rename <name> 设置本会话名字（跨会话寻址；撞名自动加后缀）
/history   历史统计        /save      导出会话
/sessions  历史会话        /resume    恢复会话（无参进入选择）
/fork      拷贝对话并立刻切进新会话（不接受参数）
/skills    技能列表与详情  /agents    自定义命名子代理列表与详情
/ingest    编译 raw → wiki（首次全量；之后交互会话轮末自动增量）
/wiki-lint wiki 体检        /memory    记忆子命令族
/remember  显式记忆         /exit      退出
/last [n]  回看最近 n 次工具调用（默认 1；紧凑模式的信息找回入口）
/fast /balanced /deep /deep_reasoning /default   档位快捷方式（等价 /tier）
!<cmd>     直接执行 shell（受权限模式约束，plan 模式下拒绝）
/loop      定时 / 自节奏循环提示：/loop 2m <提示> · /loop self <提示> · /loop（状态）· /loop stop
```

**`/loop` 是什么**（issue #25）：在同一个交互会话里按**时钟**（`/loop 2m 看下 CI`）或**上一轮结束后**
（`/loop self 看下日志`）自动再注入同一条提示，适合盯日志/等 CI。启动即跑第一拍；忙碌或队列非空时
该拍**丢弃**（不排队、不叠加），计入「跳过」次数；`/loop` 无参见模式/已跑/跳过/下次唤醒/提示摘要；
`/loop stop` 停止。默认关闭，`-p` 单次模式不可用。与 `/goal`（条件驱动的目标锚）分工：一个看时钟，一个看条件。

输入框还有一个 **`!` shell 模式**（issue #30）：在空输入框里单独键入 `!`，前缀变成 `! `、正文换色、占位改为
「shell 命令」，回车即执行（命令原文交给 shell，不需要再写 `!`），执行完自动回到普通输入态。空回车不执行；
Backspace 删空或 Esc 退出；旧的一行式 `!<cmd>` 语法保留不变。

### TUI：底部常驻状态条 + 输入框（v0.3.0）

```
────────────────────────────── Agent: Trinity ──
❯ 你的消息…（多行 / 补全 / 中文 / 光标可编辑）
────────────────────────────────────────────
deepseek-flash · balanced · ask · ⎇ main · ctx ▓▓░░░ 42% · 0:42 · 12.3k tok
```

- 状态条每 250ms 刷新：model / tier / 权限模式 / git 分支 / ctx 百分比 + 进度条 /
  本轮已跑时长 / 累计 tok；忙碌时顶线标题带「运行中」，排队有提示。宽度不足按优先级降级，不折行。
- 输入框：上下横线、无左右边框；`Enter` 提交，`Ctrl+J` / `Shift+Enter` / `Alt+Enter` /
  `Ctrl+Enter` 换行；超过 8 行滚动窗口；退格按码点（中文一次一个字）。
- 历史 ↑↓（前缀搜索；`Ctrl+P` / `Ctrl+N` 同 ↑↓）、`Ctrl+R` 反向检索历史、`Ctrl+S` 暂存/恢复草稿（含光标、粘贴 chip、`!` shell 模式）、`Ctrl+X Ctrl+S` 立即发送排队、↑ 从输入框首行收回已排队内容、`Tab` 补全、`Ctrl+V` 贴图、`Ctrl+G` 外部编辑器撰写提示词、大段粘贴折叠 chip；
- 编辑：`Ctrl+Y` 粘回刚删的文本、`Alt+Y` 循环删除历史、`Ctrl+_` 撤销；`Alt+B` / `Alt+F` / `Alt+D` 按词移动/向后删，`Ctrl+Backspace` 向前按词删（与 `Ctrl+W` 删到上一空白区分）；空输入框按 `?` 开关快捷键帮助；
- 输入框上下横线随权限模式变色；`Shift+Tab` / `Alt+M` 循环 `/mode` 档位（ask → auto-edit → auto-all → plan）。**不做 Vim 模式**。
- `/btw <问题>` 旁支提问：基于当前上下文回答，**不入历史、不调工具、不打断主轮次**；
  审批问题显示在框上方、输入框不卸载；选择菜单在 live 帧内渲染。
- **不换渲染模型**：不 alt-screen，历史留在 scrollback；非 TTY（`-p` / 管道 / CI）走原 readline 路径。
- **会话代号（v0.3.1 起，issue #82 改默认名）**：默认名是单调递增的 `Neo#1`、`Neo#2`…，
  **关闭后不回收编号**（关掉 `Neo#1` 再开新的得到 `Neo#3`）；计数器在信箱根目录的
  `default-name-seq.json`，丢失或损坏时按已知会话里最大的 `Neo#N` + 1 恢复，不报错。
  优先级：`--name` 显式指定 > `--resume` / `--continue` 沿用旧名 > 默认 `Neo#N`；
  显式名与 resume 都不消耗默认编号，resume 的旧名（含历史 Matrix 角色名）原样保留。
  顶线恒为静态 `Agent: <代号>`（名字为 `neo` 时也是 `Agent: neo`，无动画），`/rename` 即时同步；
  撞名后缀（`-2`、`-3`）只用于 `--name` 与 `/rename`。
- `--resume`（v0.3.1 起）真续接同一 session-id/文件/信箱身份；运行中的会话不列出、不允许恢复。

### 运行中转向（#66）

模型还在跑时直接打字回车：这一行先入队，按现有 `❯` 上屏，状态条 `⇥ N 排队` 计数；**不打断**正在执行的工具。
等本批工具结果全部回填、自动压缩处理完、下一次模型请求之前（与跨会话消息同一个安全切点），排队的转向自动写进**当前这一轮**，模型下一次请求就能看见并改路，无需再确认。计数下降即表示「已被本轮吃掉」；已注入的不能再用 `↑` 收回，`↑` 只收回尚未注入的条目。已上屏的行不改样式、不回放 transcript。

- 一个切点取走当时全部可注入条目，按原序各追加一条用户消息，只多发一次后续请求；`@` 引用、粘贴 chip、图片按普通提交同规则展开（hook 看到的就是展开后的文本，与轮末发送时一致）。「已引用 / 已发送图片」提示、展开报错与触达路径记账只在该条确定写入本轮时出现一次；被阻断或被 `↑` 收回的不提示、不记账。
- 每条注入各跑一次 `UserPromptSubmit`，按原序处理、**碰到第一条阻断即止**：阻断之前已放行的照常注入；被阻断的那条不写入本轮历史、原因可见，它和其后条目都留在队列，本轮其余切点不再注入。被阻断的那条在本轮结束后作为新一轮（届时再跑一次 hook），其后条目仍按原序可注入到那一轮。转向不新开 Stop 额度、不重新分类或召回记忆，也不另记一条 `/rewind` 轮次。
- **仍等轮末**（由队列 drain 作为下一轮）：斜杠命令、`!` / shell 模式、`/loop` 拍、跨会话信箱与通知、#87 监视事件，以及 `/技能名`、MCP prompt 排进队列的合成消息（各自作为新一轮）；没有工具调用的终答轮没有切点，不打断流式回答，计数保持到轮末再作为下一轮。`/fork` 仍在提交时直接拒绝。
- 取消：转向注入**前**按 Esc / 忙碌时 Ctrl+C，沿用原语义（真人输入的轮次整轮回滚，提示「已请求取消本轮」）；注入**后**两者都只停不删，保住已做的工具结果和已写入的转向，提示「已中断（不回滚，转向已写入本轮）」。未注入的排队条目都留在队列，不丢。Esc 不会停掉后台子代理。
- 忙碌时空 Enter 不取消、不强制注入；`Ctrl+X Ctrl+S` 忙碌时仍是空操作（空闲时立即发送排队不变）。没有 `/steer` / `--steer`。
- 分工：`/btw` 是旁支问答（不入历史、不调工具、不打断主轮）；运行中转向是给主轮纠偏；子代理循环不接收主会话转向，主会话照旧在切点看到后台子代理结果。只有队列 drain 发起的真人轮次接受转向：斜杠命令直接发起的轮次（带参数的 `/plan`、`/review`、`/tier` 后跟的文字）不注入，转向留到轮末。以 stdin 是否为 TTY 为准：stdin 非 TTY / 管道输入不做运行中注入，每行各自作为一轮；stdin 是 TTY 时生效，包括 stdout 非 TTY 而走 readline 的情况（如 `neo | tee log`、`neo > out.txt`），入队、切点注入与取消文案同一套。`-p` 与 ACP 不做运行中转向。

### 会话分叉 `/fork`（#65）

`/fork` 拷贝分叉点之前的非 system 对话，生成新 id，**在当前终端立即切进新会话**，不另开进程、不回放历史。
成功一行：`已分叉 → <newId>（源自 <oldId>）`。这是官方 **`/branch` 的交互**，不是官方现在那种“拷到后台、人留原会话”的 `/fork`（那是 #55，不在本单）。无可选名字或自动开跑 prompt，多余参数报用法错误；本轮没有 `/branch` 别名。

```bash
neo --resume <oldId> --fork -p "沿另一条思路继续实现"
neo --continue --fork
```

`--fork` 只能搭配 `--resume` / `--continue`，`-p` 下也是先分叉再执行本次提示。父会话即使在另一终端运行也可分叉：只锁新 id，不接管父锁/邮箱。
同进程则释放父 `.alive`，给新 id 独立抢锁；父代号、邮箱目录留原处，子会话用新的默认名。`/sessions` 与 `--sessions` 以 `forkedFrom` 标注 `分叉自 <oldId>`，状态栏不另加字段。

- 原会话以当时快照留在磁盘；旧 id `--resume` 只接回原会话，新 id 只接回 fork；之后两边历史互不串话。`/clear` 只清当前这条，不撤输出风格、不改父文件。
- 拷贝 todos、rewind 对话轮次表与会话输出风格（`SessionMeta.outputStyle`，不写 settings）；图片按新 id 重新落盘。后台任务只拷冻结历史，`running` 收成 `interrupted`，不重启任务。
- 不拷贝邮箱、代码备份目录；fork 的 `/rewind` 代码回滚只覆盖分叉后的改码。新会话仍可调工具改码；两条会话默认共用工作目录，代码隔离可显式复用 `--worktree`，不自动创建或强绑 worktree。
- 当前轮次、`/ps` 后台 shell、`/tasks` 子代理、wiki worker、仍在调度的 `/loop` / `/drive` 都会拒绝分叉，需先结束或查看；不会排队等结束后自动分叉，也不会把旧后台输出接到新会话。
- 同进程保留 `/mode` 与已批准项；新进程只使用启动 settings / CLI 权限，不继承上一进程的当场批准。两种入口均打 `SessionStart(source: "fork")`，历史不触发 `UserPromptSubmit`，不向父会话发 Stop，切换后刷新系统提示词。
- `/btw` 是临时旁问；`/rewind` 回滚当前会话的对话/代码；`--resume` 续接同一会话；`/fork` 保留原快照并切进新历史。本轮不做后台 fork、ACP 分叉或 Codex 侧边标签页。

- v0.3.2/0.3.3 hotfix：并发 `--resume` 抢锁失败不再覆盖存活会话 profile（`.alive/owner.json` + 先抢锁后写 profile）；resume 身份失败直接 exit 2；owner 新鲜保护启动窗口。
- `Ctrl+O` 打开/关闭本会话 transcript 视图（只读浏览；视图内 `/` 或 Ctrl+F 搜索；Esc 关闭）。轮次 diff 与 `[` 回灌到输入框尚未提供，不替代 `/rewind`、`/export`、`/last`、Ctrl+R。

> M0 探针（raw mode / 按键 / live 帧 / 交错 / 终端恢复）见
> `scripts/tui-probe.ts` 与 `docs/v0.3.0-tui-prd[done].md` §2；PTY 场景 S11~S19 覆盖状态条、
> 输入框、多行、审批、resize、选择菜单、双 Ctrl+C、resume 真续接、代号/标题。

### 输入补全与引用（v0.2.4）

| 能力 | 用法 |
|---|---|
| 文件补全 | `@` + 路径前缀 + `Tab`：模糊匹配当前工作目录（走 `git ls-files`，尊重 `.gitignore`），多个候选连按 `Tab` 在同一批候选里循环，并打印候选提示行 |
| `/cd` 目录补全 | `/cd ` 后 `Tab`：补当前层子目录（不递归、不列文件；跳过 `node_modules` / `.git`） |
| 命令菜单 | 行首或空白后的 `/` **自动**打开纵向菜单（左命令名 / 右短说明，最多 8 行并提示剩余）：继续打字实时过滤，无匹配有明确空态；路径如 `/tmp/notes.md` 不会误开菜单；`↑↓`（`PageUp/PageDown` 一次 5 项）移动高亮；**`Tab` 接受高亮项写入输入框（不执行）**，**`Enter` 接受并立即执行**，`Esc` 关闭菜单并保留已输入文本。旧的「N 个命令候选…（继续按 Tab 循环）」单行 hint 在 TUI 里已移除（只保留给没有输入框的 readline 降级模式） |
| 文件引用 | `@src/ui/console.ts`：提交时把文件内容附在消息末尾（≤5 个文件、单文件 ≤400 行、总 ≤60KB），失败只警告不阻断 |
| 多行输入 | v0.3.0 起由输入框原生多行承载：`Ctrl+J` / `Shift+Enter` / `Alt+Enter` 换行，`Enter` 提交为一条含换行的消息；行尾 `\` 等价 |
| 工具回看 | `/last [n]`：回看最近 n 次工具调用的完整输出 |
| 目标驱动续跑 | `/drive <检查命令> -- <提示>`：每轮结束跑检查命令（exit 0 = 达成），未通过自动再排一轮（默认最多 5 轮，`--max N` 可调）；`/drive` 看状态、`/drive stop` 停。**与 `/goal`（目标锚）是两件事**：`/drive` 只认可验证信号，模型自述「做完了」不算；连续 2 轮无工具调用会暂停防空转。检查命令是用户显式配置的，**不经审批、按配置自动跑**（与 hooks 同口径） |
| 按轮次回滚 | `/rewind` 列出本次会话的用户轮次；`/rewind <n\|last> [code\|conversation\|both]` 回到该轮之前（默认 both = 代码+对话）。只覆盖 `write_file`/`edit_file` 写过的文件（shell 改的不跟踪），轮次表随会话保存，`--resume` 后仍可回滚；单文件 `/undo` 仍在 |

> 为什么 Tab 由自己接管：bun 1.3.13 的原生 `completer` **可用**（M0 探针 P1/P3 实证），
> 但它只拿到整行、不给光标位置，候选排序与样式也不可控；而 `@` 需要「光标前 token 精确替换」。
> 所以注册一个返回空候选的 no-op completer（否则裸 Tab 会被当字面量 `\t` 插进缓冲），
> Tab 的语义统一交给 `HotkeyRouter`。探针与原始证据见 `docs/v0.2.4-m0-probes[done].md`。

`!cmd` 与模型工具调用走**同一套权限判定**：`--plan` 下两者都会被拒绝，
`auto-all` 下两者都直接放行，`ask` / `auto-edit` 下都要审批。

## 会话中切换工作目录（issue #69 `/cd`）

交互会话里可以用 `/cd ../other-project` 把**主工作目录**搬走，对话历史保留。相对路径相对当前会话 cwd（不是进程 `process.cwd()`），支持 `~`，只存 realpath 后的规范绝对路径。`/cd` 无参打印当前根，`/cd -` 回到上一根。

这和启动时的 `-C` / `--cwd`（会话开始时定根）、`shell` 工具的 `cwd` 参数（只影响那一条命令，不搬会话、不换项目指令）、`#63 --add-dir` / `/add-dir`（主根不变，只加额外范围；`/cd` 成功换主根会清空本会话额外根，`/cd -` 不恢复，见下节）、`#9 --worktree`（开**新**会话）、`#54` 嵌套 `AGENTS.md` / `CLAUDE.md`（`/cd` 会刷新新根及其 git 祖先的永久段；子目录仍按需加载，不在换根时预载）都不是一回事。产品不做沙箱，也不对目录做信任询问；写文件和 shell 仍走既有审批。

会话文件仍在全局 `~/.neo/sessions/`，只更新记录里的 `cwd`，不搬家、不改 session id。之后在新目录可以用同一 id `--resume` 找到这条会话。启动目录与记录目录不一致时只提示，不会偷偷切回去。这和 Claude Code「按项目目录搬家 transcript、`-c` 看当前目录最近一条」不是同一套存储模型，不要按「旧目录的 `-c` 不再命中」来理解。

换根会重建系统提示里的项目记忆 / 目录树 / 仓库地图 / 路径规则，并改挂 `@` 补全、检查点、项目 wiki、信箱 profile；**settings.json、模型、hooks 定义、已连接的 MCP 进程、`process.cwd()`、用户级 wiki 不跟换**。要使用新项目的本地 settings 或 MCP，须在该目录重新启动 neo（有意收窄）。stream-json 事件里的相对路径本版本也不随 `/cd` 改写。`/mode plan` 与 `/plan` 规划态都允许 `/cd`。详见 `docs/cd-workdir-prd.md`。

## 本会话额外工作根（issue #63 `--add-dir` / `/add-dir`）

主根（`-C` / `/cd`）之外，可以给本会话加额外工作根，常见于 monorepo 里的兄弟包或旁边的仓库。这是**视野**，不是沙箱：额外根进入 `@` 补全、默认 `glob` / `grep`（不给 `path` 时搜全部工作根）、系统提示里的目录树与仓库地图（预算在所有根之间共享，条目标注所属根），以及 #54 指令文件；不改权限模式，也不做信任询问。

- 启动：`neo --add-dir ../apps --add-dir ../lib`（也可写 `--add-dir=<路径>`）。每个 `--add-dir` 只跟一个路径、可重复；相对路径按**进程启动目录**解析（不随 `-C`），`~` 展开；必须已存在且是目录，拒绝文件系统根（允许 `$HOME`）。任一路径不合格：用法错误、退出码 2、不启会话；stream-json 下按 #37 输出 `usage_error`。与 `-p` 同用有效；`neo acp` 带 `--add-dir` 报冲突。
- 交互 TTY 下写成 `neo --add-dir ../a ../b` 会报用法错误，提示「每个目录各写一次 --add-dir」；非 TTY 时位置参数仍当一次性提示词。
- 会话中：`/add-dir <路径…>` 加入（相对当前会话主根）；`/add-dir` 不带参数列出主根与额外根；`/add-dir --remove <路径…>` 去掉（先按 realpath，目录已删时按记录的绝对路径）。失败的路径各报一行、不回滚已通过的，最后一行汇总。已在某个根之内的路径不重复添加。除 `--remove` 外的 `--` 选项一律报未知选项。
- `/cd` 成功换主根会清空本会话额外根（同根、失败、忙碌被拒都不清空）；`--resume` / `-c` 主根相同则恢复额外根（缺失的跳过并提示），主根不同则不恢复；`/fork` 与 `--resume --fork` 主根不变时拷贝额外根。子代理派出时拍快照。
- `--safe-mode` 下额外根仍在视野里，但不加载其上的指令文件。`settings.json` / hooks / MCP / LSP / `.neo/rules` / 项目 wiki、技能、自定义命令、命名子代理都不从额外根加载（与 safe-mode 无关）。

与 Claude Code 的差异（按官方习惯用时注意）：

- 每个 `--add-dir` 只跟一个路径；官方一个 flag 可以跟多个路径（官方 2.1.326 还修过吞掉提示词的问题，这正是 neo 这样定的理由）。交互 TTY 下 `neo --add-dir ../a ../b` 报用法错误；非 TTY 时位置参数仍当一次性提示词。
- 与 Claude Code 不同：Claude Code 的 /cd 保留额外目录；neo 的 `/cd` 成功换主根会清空本会话额外根，`/cd -` 不恢复额外根。
- 忙碌时 `/add-dir` 排队到轮末才生效；官方会在本轮确认后马上生效。
- 没有信任询问，没有 DirectoryAdded hook，没有 `--remember` 持久化（额外根只活在本会话）。
- 不从额外根加载技能、命令、子代理，要用请走 `skills_extra_paths`。
- 额外根的指令文件默认加载（根上的文件加上它自己 git 范围内的祖先）。官方默认不加载额外目录里的 CLAUDE.md，要设环境变量 `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1` 才加载；neo 这是有意不同。
- `/add-dir --remove` 和不带参数时列出所有根，是 neo 自己加的。

## 嵌套 AGENTS.md / CLAUDE.md（issue #54）

会话启动（以及 `/cd` 换根）时，neo 会加载**当前工作目录**上的一个指令文件，文件名优先级为：

`AGENTS.md` → `NEO.md` → `.neo.md` → `CLAUDE.md`

同一目录只取第一个存在的普通文件，不把多个名字拼在一起。若当前目录在 git 工作树内，还会向上加载直到工作树根的祖先目录里的同名指令，写入永久项目记忆段。不在 git 仓里时**不会**一路走到 `/` 或 `$HOME`。

子目录里的 `AGENTS.md` / `CLAUDE.md` **不会在启动时全部塞进上下文**。当本轮触达该子目录下的路径时（`read_file` / `write_file` / `edit_file` / `list_dir` / `glob` / `grep` 的参数，以及用户 `@` 引用；不猜 `shell` 命令文本），才按需注入为临时 system 消息，轮末从历史摘除。`--safe-mode` 下根文件、祖先和嵌套指令都不加载。`/context` 会列出本轮加载过的嵌套指令路径（不打印正文）。

这与 issue #17 的 `.neo/rules`（带 `paths:` glob 的路径作用域规则）不是同一件事：#17 按 glob 匹配规则文件，#54 跟仓库里已经按目录放好的 `AGENTS.md` / `CLAUDE.md` 布局互操作。也与 issue #63 `--add-dir` / `/add-dir`（给会话加额外工作根）不同；额外根走同一套按需加载 helper：每个额外根的根文件及其自身 git 工作树内的祖先进入永久段，额外根里的子目录按需加载，归属取最具体（路径最长）的根。

## 路径作用域项目规则（issue #17）

`AGENTS.md` 是「总是-on」的项目指令。monorepo / 前后端同仓时，目录专属约定（比如「改 `src/api/**` 才需要的接口约定」）
不必再塞进 AGENTS.md 每轮付 token：放进规则目录，只在**本轮触达匹配文件**时加载。

```
<project>/.neo/rules/api.md        # 主流位置（递归收集 *.md）
<project>/.claude/rules/*.md       # 兼容 Claude Code 的规则目录
```

```md
---
paths:
  - "src/api/**"
  - "src/server/**"
---
改接口时必须同步更新 openapi.yaml；不要直接改生成的 client。
```

- **有 `paths`**：只在「本轮已触达匹配路径」时以临时 system 消息注入，轮末从历史摘除、不落盘；
  触达来源是 `read_file` / `write_file` / `edit_file` / `list_dir` / `glob` / `grep` 的参数路径，以及用户 `@` 引用
  （**不猜** `shell` 命令文本里的路径——猜错会把规则误加载）。
- **无 `paths`**：按每会话加载，等价于追加进项目记忆段（独立小节，便于区分）。
- glob 支持 `**`（跨层）、`*`、`?`、`{a,b}`、尾部 `/`；不含 `/` 的模式按 basename 匹配任意层级。
- 预算：单条正文最多 4000 字符，每会话合计 16000、单轮 scoped 合计 12000，超出截断并标注。
- `/context` 里看得到「每会话几条 / 本轮命中几条 / 因何命中」；没有规则目录时行为与以前完全一致（零额外上下文）。

## 开发

维护者入口：[docs/maintenance.md](docs/maintenance.md)（改代码前先读）。

```bash
bun run check   # tsc --noEmit，strict + noUncheckedIndexedAccess（含 scripts/）
bun test        # 单元测试（数字以 bun test 输出为准）
bun run e2e     # 真 PTY 端到端（渲染类改动必跑；不需要真实网络/LLM）
bun run verify  # 全量闸门：tsc → test → pty，证据落 docs/evidence/（已 gitignore）
```

> 终端渲染类改动（动画行、宽度、覆盖语义）**只有真 PTY 能验证**。
> 可复用脚本见 `scripts/`：`fake-llm.ts`（无状态假 SSE）、`pty-e2e.ts`（屏幕断言）、
> `verify.sh`（闸门）。约定见 `tests/README.md` §1。
>
> **闸门对 skip 是敏感的**：`bun test` 有 skip 时退出码仍是 0，光看退出码会误判成「全绿」。`verify.sh` 因此会解析 skip 数并告警（列出跳过的文件）；要强制零跳过，用 `NEO_STRICT_SKIPS=1` 让它直接失败。**静默跳过会随版本悄悄累积**，所以豁免要么是显式 `skipIf`（报告里看得见），要么在注释里写清为什么跳过、什么条件下恢复。

## 分类器

默认使用 `smart`。在交互会话中输入 `/auto` 查看策略，`/why` 查看上次判断的来源、理由、耗时和当前模型。切换策略仅影响本次会话。也可在启动时使用 `neo --auto hybrid`。

| 模式 | 行为 | 额外分类请求 |
|---|---|---|
| `smart` | 在本地根据动作、约束、相似任务与追问选择档位 | 无 |
| `hybrid` | 本地把握不足且有多个候选档位时，请分类模型复核 | 按需，等待上限 1.2 秒 |
| `rule` | 保留原来的关键字策略，便于对照 | 无 |
| `llm` | 交给配置的分类模型判断，失败时维持当前档 | 每次分类，等待上限 8 秒 |
| `off` | 保留手动选择 | 无 |

`smart` 和 `hybrid` 会区分“打印并发日志”和“排查并发写入丢数据”。本地计算中英文 TF-IDF 近邻分数，结合动作和约束判断。分差衡量候选的相对强弱，不是概率。拿不准时保留当前档。简单追问参考当前进程内最近的真人纯文本，最多 240 个码点。连续工具失败或上下文压力会设置升档下限，档位越高并不保证模型窗口越大。

只在用户输入通过 UserPromptSubmit 后、首个模型请求前判定。同一输入的自动续跑沿用原档位。手动 `/provider` 仍限定供应商，`/deep 列出文件` 等指令保护当轮选择。`/model <id>` 或菜单选中会关闭自动分类，`/auto smart` 可恢复。启动参数 `-m`、`--tier` 或环境变量 `NEO_MODEL` 在未显式指定 `--auto` 时也默认关闭分类。

**数据范围。** 远程分类仅使用当前输入的首尾，最多 600 个 Unicode 码点。不会附带前文、工具、图片、展开的 @文件内容或附加 stdin。使用 `-p -` 时 stdin 本身是用户请求。模型只允许返回单个候选档位名。hybrid 连续失败两次后暂停复核 30 秒，期间继续本地判断。仅作用于 CLI 主 Agent，ACP 与子代理保持原策略。

运行 `bun run scripts/classifier-eval.ts --final` 比较本地策略和旧规则。加 `--errors` 查看错例，换用 `--stress` 查看压力样例，`--unseen` 查看第四批样例。评测数据和限制见 [设计说明](docs/smart-classifier-prd[done].md)。

## 工具

| 工具 | 敏感 | 说明 |
| --- | --- | --- |
| `read_file` | 否 | 读文件，带行号，支持 `offset`/`limit` 分页 |
| `write_file` | 是 | 写文件（覆盖），自动建父目录 |
| `edit_file` | 是 | 精确字符串替换，`old_string` 须唯一 |
| `list_dir` | 否 | 列目录，含大小与修改时间 |
| `glob` | 否 | glob 找文件 |
| `grep` | 否 | 正则搜内容，`path` 可传目录或单文件 |
| `shell` | 是 | 执行命令，带超时与退出码；shell 按平台自动选择（macOS/Linux/Windows）。`background: true` = 后台跑（dev server/watch/长测试），立刻返回 `sh-N`，不阻塞会话；**前台超时也会转后台而不是被杀** |
| `shell_output` | 否 | 按 id（`sh-N`）读后台命令的状态/退出码/输出尾部；用户用 `/ps` 列表、`/ps kill` 停止 |
| `web_fetch` | 否 | 抓网页转纯文本 |
| `use_skill` | 否 | 按需加载技能正文（三层渐进披露） |
| `task` | 否 | 派生子代理跑隔离子任务（深度结构性 ≤1）；`background: true` = 后台跑，立刻返回任务 id，完成后结果自动注入本会话（并发上限 3，`/tasks` 查看 / `/tasks cancel` 取消） |
| `wiki_search` | 否 | 检索记忆 wiki；`scope=auto` 先项目级、后用户级 |
| `wiki_write` | 否 | 回填记忆 wiki 的唯一合法路径（强制摘要/日期戳/INDEX/log） |
| `remember` | 否 | 显式写入长期记忆（异步提炼落页，子代理不可见） |
| `compact_ctx` | 否 | 模型主动请求压缩上下文（工具批次结束后执行） |
| `send_message` | 否 | 给另一个存活会话投递纯文本消息（可选 `reply_to`=任务号）；子代理不可见 |
| `list_peers` | 否 | 列出存活会话的状态机摘要；带 `target` 查单个；子代理不可见 |
| `mcp__<server>__<tool>` | 是 | 外部 MCP server 提供的工具（动态注册，`inputSchema` 透传）；未配置 `mcpServers` 时不存在 |
| `run_js` | 是（与 `shell` 同桶） | 实验性 Code Mode：执行一段 JavaScript，在一次调用里完成多次工具调用。默认关闭，见下方专节 |

### 自定义命名子代理（issue #36）

用单个 markdown 文件定义可复用的子代理角色（专属提示、工具白名单与模型/档位），执行仍走现有 `task` / `runSubagent`，不另建运行时。不传 `agent` 时，`task` 仍是今天的通用子代理。

这与技能（`use_skill` / `/skills`，按需加载说明书）、#17 的 `.neo/rules`（路径作用域规则）以及项目指令 `AGENTS.md` 不是同一件事。不要把工具白名单理解成沙箱：它只是职责收窄，权限仍由 `/mode` 与审批闸门负责。`--safe-mode` / `NEO_SAFE_MODE` 下不加载这些定义，通用 `task` 仍可用。

发现顺序（同名先到者胜）：

1. `<cwd>/.neo/agents/*.md`
2. `<cwd>/.claude/agents/*.md`（互操作）
3. `~/.neo/agents/*.md`（可用 settings 的 `agents_store` 覆盖）
4. `~/.claude/agents/*.md`（互操作）

frontmatter 支持 `name`（或合法文件名）、`description`（进入索引所必需）、`tools`（neo 工具名，或一小部分 Claude 别名：Read / Write / Edit / Bash / Grep / Glob / Agent）、`model` 或 `tier`。正文是角色提示，会接在既有子代理安全/身份核心之后，不能剥掉该核心。未写 `tools` 则用默认子代理工具集；`task` 等排除表始终生效，不能递归派生。

调用：`task` 的可选 `agent` 参数；系统提示里有短索引。`/agents` 列表，`/agents <名>` 看路径/工具/模型与短摘录。v1 没有交互式管理器、没有创建向导，也没有 `@agentname`（会和 `@` 文件补全冲突）。后台任务与 `/tasks` 会带上子代理名。`SubagentStart` / `SubagentStop` 的 `agent_name` 填该名字（通用 task 仍为 `""`）；matcher 只认 `agent_type`。

MCP 工具与内置工具走**同一条**审批路径。两种「plan」要分开看：

- **交互式 `/plan` 规划态**：MCP 工具**从工具清单里摘掉**，模型看不见，也就不会去调。
- **`/mode plan`、`--plan`、`/review`**：工具**仍在清单里可见**，但调用一律被拒绝
  （`/review` 是临时借用只读闸门，结束后恢复原模式）。

`auto-edit` 下 MCP 工具**仍需确认**（与 `shell` 同口径）；`auto-all` 放行。
`/mcp` 查看已接入的 server、连接状态、工具数与失败原因。


## 实验性 Code Mode（`run_js`，issue #71）

给模型一种可选的工具编排方式：写一段 JavaScript，在一次模型往返里用 `await tools.read_file({ path })` 这类调用完成多次工具调用（循环、条件、把上一步结果喂给下一步）。与逐个 tool call 并存，不替换现有工具表。只接受 JavaScript，不翻译 TypeScript，也不模仿 Claude Code 的 `$` / `edit()` API。**与 Claude Code 不兼容。**

**默认关闭。** 开启方式：

- 环境变量 `NEO_EXPERIMENTAL_CODE_MODE=1` 打开；`=0` 在任何情况下都赢（包括覆盖用户 settings 里的 true）。
- 或者仅当实际载入的 settings 路径是 `~/.neo/settings.json`，且其中 `experimental.code_mode` 为 `true`。工作区 `./settings.json`、启动目录、以及包装根/包内 `settings.json` 写了这个键也不能打开。不要指望改分层合并来绕过这条。

只在**交互 TUI** 暴露（`/tools` 与提示词「可用工具」行会列出 `run_js`）。`-p`（即使带 `-y`）、ACP、规划态、子代理、wiki worker 都不暴露。权限上 `run_js` 与 `shell` 同桶：`ask` / `auto-edit` 要先审整段代码，`auto-all` 放行，`plan` 拒绝。脚本内的每次工具调用仍走既有审批、hooks，以及 `tool_start` / `tool_end`。

**残余风险（予以接受，产品不做沙箱）：** 脚本跑在本进程，可能读到 `process.env`（含密钥），并直接使用宿主 API 绕过工具闸门。开关默认关闭、项目 settings 开不了、整段代码按 shell 口径审批、墙钟 10 分钟与输出上限，是缓解而不是隔离。

## 权限模式

- `ask`（默认）：写文件、执行命令都要批准
- `auto-edit`：自动批准写文件，命令仍需批准
- `auto-all`：全部自动批准
- `plan`：只读，一切写操作被拒绝

非交互环境（管道、CI、`-p` 重定向）下无法征求批准，一律拒绝并提示改用 `-y`。

生命周期 hooks（`settings.json` 的 `hooks` 段）不改变上面任何一条：它只能**阻断**，
不能把调用升级为免审批，plan 下也一律不执行。详见 [hooks 章节](#hooks--生命周期脚本issue-3)。

## 跨会话消息

neo 支持多个**前台交互式**会话互相发纯文本消息，用于「一个会话编排、多个会话执行」的多终端协作。**没有固定 leader**：任何会话都能发任务、接任务、多跳协作；`leader` 只是人给终端起的名字。

- **启用**：交互式 `neo` 启动即启用（`-p` / 非交互不参与）。每个终端 `/rename <name>` 起名，或启动加 `--name <n>`；名字撞名自动加 `-2` 后缀。
- **工具**：模型可用 `send_message(target, body, reply_to?)` 与 `list_peers(target?)`；人可直接用 `/peers [name]`、`/inbox`、`/rename <name>`。
- **投递**：发送方写入 `~/.neo/mailbox/<session-id>/inbox/`；接收方在工具间隙（P1）或空闲 tick（P2）收到并自动开 turn。进程退出即不可达，v1 不排队、不离线补投。
- **状态机**：每个会话维护 `state.json`（idle/working/waiting_input/exiting + 心跳 + `outstanding` 委派 + 最近 in/outbound）。发起方每 120s 检查接活方，发现死亡 / 停滞 / 跑完不回信时注入 `<跨会话状态通知>`；B 在等 C 时不会被误报。
- **人工接管**：任意终端可随时 ESC 叫停、补话、继续；自动 turn 被 ESC 中止时不回滚历史，人类自己输入的 turn 保留回滚。
- **权限与信任**：消息永远不是用户的同意。默认信任档：`auto-all` 接收方默认 hold 来自非 auto-all 的消息；提示类接收方默认 accept。承接方建议用 `--edit`（自动批文件写、shell 仍审批），或显式在 settings 配 `cross_session_inbound: "accept"`。
- **配置**（settings.json 顶层，snake_case）：`cross_session_inbound` / `cross_session_auto_turn_limit` / `cross_session_heartbeat_ms` / `cross_session_dead_after_ms` / `cross_session_progress_timeout_ms` / `cross_session_watchdog_interval_s`。
- **边界**：不做 supervisor / 后台会话 / attach / agent view / 跨机（v0.3）；投递 at-most-once，进程崩溃可能丢一条消息（接受）；多跳环由每会话自动 turn 上限 20 + 限流 + 去重兜底。
- **规格**：`docs/cross-session-messaging-prd[done].md`。

## 托管 worktree：隔离检出（启动时或会话中进入）

`--worktree <name>` 把一个**完整会话**放进独立的 git 检出里跑，用于并行开发时互不踩工作区；会话跑到一半也可以 `/worktree create <name>` 进去，对话保留。

```bash
neo --worktree feat-a        # 在 .neo/worktrees/feat-a 里开会话（分支 neo/feat-a）
neo -w fix-9 -p "跑一下测试"  # 与 -p / --resume / -C 等入口兼容
```

- **默认路径**：`<仓库根>/.neo/worktrees/<name>`；**分支**：`neo/<name>`。同名已存在则**复用**（不重建、不覆盖已有改动）；分支已存在但没登记则挂上去，不丢提交。
- **建议加 `.gitignore`**：`.neo/worktrees/` 每个都是独立检出，绝不能进版本控制。本仓库已在 `.gitignore` 里加了这一条，你自己的项目也应加上 `.neo/`。
- **失败即退出**：非 git 目录、名字非法（只允许 `[A-Za-z0-9._-]`，不以 `.`/`-` 开头）、路径被非托管目录占用、`git worktree add` 失败 → 可读错误 + 非 0 退出，且**不留半成品目录/分支**（失败会回滚）。
- **清理**：`/worktree list` 列出 neo 托管的那几个（名/路径/分支/是否脏/是否当前）；`/worktree remove <name>` 删除并 `prune`。
  - **有未提交改动或未跟踪文件时拒绝删除**；确认要丢弃才加 `--force`，且仍会弹一次确认。
  - **不能删除当前会话所在的 worktree**（删掉自己脚下的目录，进程会立刻失去 cwd）；cwd 在该 worktree 的**任意深度子目录**里也算「当前」，`--force` 同样不放行。
  - 被 `.gitignore` 忽略的文件不计入「脏」，干净删除时它们会随目录一起消失 —— 与 `git worktree remove` 语义一致。
  - 只认 `.neo/worktrees/<name>` + 分支 `neo/<name>` 双条件 —— 你自己的其它 worktree 不列、不删。
- **与 `/peers` 的推荐用法**：worktree 管**文件隔离**，`/peers` 管**会话协作**，两者正交、正好互补。
  ```bash
  # 终端 1：编排者，留在主仓库
  neo --name lead
  # 终端 2、3：各占一份检出并行干活
  neo --name worker-a --worktree feat-a
  neo --name worker-b --worktree feat-b
  ```
  在 `lead` 里 `send_message("worker-a", "改一下 X")`，两个 worker 各在自己的 worktree 里改文件，不会互相覆盖；`/peers` 看谁在忙、谁卡住了。收工后回主仓库 `/worktree list` 看哪份还脏，提交完再 `remove`。
- **会话中进出（#85）**：
  - `/worktree create <name>`：创建或复用托管树，把本会话主根切过去；`/worktree enter <name>` 只进已有项；`/worktree exit` 退回 isolation origin（第一次进入前的主根；`--worktree` 启动的会话退回主检出），**永不删树**、不删分支，删树走 `/worktree remove`。无子命令或未知子命令会提示 `可用：list | create <name> | enter <name> | exit | remove <name> [--force]`。
  - 模型用 `enter_worktree`（必填 `name`）/ `exit_worktree`，与斜杠同语义；两者是同批屏障：同一批里排在前面的调用按旧根、后面的按新根。`enter_worktree` 实际新建时按写操作走 `/mode` 审批（plan 模式拒绝）；进入已有树、`exit_worktree` 与用户亲自打的斜杠不审批。`-p` 也注册这两个工具，ACP 不注册。
  - 进入 / 切换 / 退出都是换主根：按 `/cd` 口径刷新索引、记忆、规则、系统提示，并清空本会话额外根（`/cd -` 与 `/worktree exit` 都不恢复）。当前主根已在目标树内（含子目录）时算 unchanged，什么都不动。
  - **新的托管树一律从主检出当前 HEAD 分出**：在隔离态里再 create、派隔离子代理也一样，当前树的提交和未提交改动都不带过去。
  - `/cd` 到某棵托管树只是普通换根，不算进入；隔离态下 `/cd` 到树内保持绑定，到树外清除绑定（不自动跳回 origin）。
  - 续聊：`-c` / `--resume` 未再给 `--worktree` 时，若记录在托管树里、那棵树还在、启动目录属于同一个仓（主检出或它的任一托管树），自动回到那棵树并提示「已回到 worktree <name>（续聊恢复隔离）」；否则在启动目录继续并清除绑定。显式 `--worktree` 以本次为准。
  - `/fork` 不新建树；在托管树里 fork，新会话共用这棵树并带上隔离绑定 —— **两个会话会在同一棵树里写**。
- **子代理隔离**：`task` 参数 `isolation: "worktree"`，或命名子代理 frontmatter `isolation: worktree`。子代理在**新建**的托管树里跑（起点名 `sg-N` / `bg-N`；目录或分支任一已存在就加后缀，绝不复用上次留下的分支），额外根为空，指令、技能、命名子代理沿用父会话已加载的集合。正常结束且干净（被 gitignore 的文件不算脏）自动删树、保留分支；有改动则保留并在报告里写明名字与路径。未知 isolation 值或不在 git 仓里都拒绝派出，不降级；子代理在跑时不能 `/worktree remove` 它的树（`--force` 也不行）。
- **`.worktreeinclude`**：只读主仓根上的这个文件（与 Claude Code 同名）。新建托管树时（`--worktree`、会话中 create、子代理隔离）把「匹配且被 gitignore」的文件（如 `.env`、本地 settings）从主检出拷过去；已跟踪文件不拷，复用已有树不覆盖，某个文件拷贝失败只警告。匹配用 git 自己的忽略判定，不承诺与 Claude Code 2.1.239 的 `**/` 整目录细则完全一致。`--safe-mode` 下照常拷贝（只是拷文件，不算加载自定义项）。
- **与 Claude Code 的对照**（交互不冲突，但按官方习惯会踩空）：
  - 用户用 `/worktree create|enter|exit`，模型用 `enter_worktree` / `exit_worktree`；官方没有 `/worktree` 斜杠，只有模型工具 `EnterWorktree` / `ExitWorktree`，且可对 `.claude/worktrees/` 以外的路径进入（先问一声）。neo 只进自己的托管树，不问信任框。官方 `--worktree` 可以不写名字、自动起名；neo 的 flag 和工具都要求必填 name。
  - 官方 `ExitWorktree` 可以顺手删树（要询问，或传 `discard_changes`）；neo 的 exit 永不删树，删树走 `/worktree remove`。
  - 官方在 worktree 里只能切到已有的树；neo 在隔离态也能 create，origin 不变。
  - 新的托管树一律从主检出当前 HEAD 分出；官方默认从远端默认分支建树，另有 `baseRef`、lock、定期清扫。neo 不清扫；干净的子代理树删掉但保留分支，脏的留下并报告。
  - neo 不拦截对主检出的写入；官方在隔离态会挡对主检出的编辑、命令工作目录和部分 git / 命令形态检查。权限仍走 `/mode` 与审批。
  - 官方 `/cd` 保留额外目录；neo 换主根时清空，`/worktree exit` 和 `/cd -` 都不恢复。
  - 官方 fork 从启动目录开始；neo 的 fork 若在隔离态则共用同一棵树（两个会话会在同一棵树里写）。
  - 忙碌时斜杠入队到轮末；模型工具在本轮作为屏障生效。隔离子代理沿用父会话指令与技能，不从 worktree 根再发现配置。
  - 有意不搬：信任询问、对主检出的写拦截和命令形态检查、`baseRef`、从 PR 建树、WorktreeCreate/Remove hook、定期清扫、进入任意路径的 worktree。
  - `.worktreeinclude` 只读主仓根、只在新建时拷贝；匹配用 git 自己的忽略判定，不承诺与官方 `**/` 整目录忽略细则（2.1.239）完全一致。`--safe-mode` 下仍拷贝。
- **边界**：worktree 是**文件级隔离**，**不是**安全沙箱、不是权限边界 —— 权限仍由 `/mode` 与审批闸门负责。不做对主检出的写拦截、命令级 allow/deny 或写路径沙箱。

## 设计要点

**推理模型双流。** `glm-5.3-flash` 把思维链放在 `reasoning_content` 字段，与正文 `content` 分开流式下发。neo 两者分别渲染：思维链以暗绿 `┌ think` 框显示，正文以亮绿 `●` 开头。思维链不写入对话历史，避免污染后续轮次。

**provider 与档位是两个正交轴。** provider 的 `*_model_name` 是「这个 provider 在各档用什么模型」，`model_routes` 是「这个档位打到哪里」。所以切档位会连带换供应商，切 provider 会连带换模型。`switchTier`（只换 model 不换 base_url）按跨供应商调度必然失败 —— 这是早期版本的真实 bug。

**分类器做成接口而非 if/else。** `TierClassifier` 支持本地、混合、旧规则和模型分类，`off` 状态也实现接口（是个「维持当前档」的分类器），这样调用方不必为它写特例分支。加新实现在 `build()` 里加一个 `case` 即可。

**升档失败只能向上回落。** 目标档不可用时，`firstAvailableAtOrAbove` 从目标档往上找可用档，不往下。往下降会让高难度任务掉到更笨的模型上，比不升更糟 —— 这是实测发现的：`deep` 不可用时，「排查内存泄漏根因」曾被判成 `fast`。

**推理模型的小预算陷阱。** LLM 分类器一开始设 `maxTokens: 16`，结果 content 全空 —— 因为思维链本身就要几十 token，预算全被吃掉了。给到 512 才正常。**任何调用推理模型的地方都不能把 max_tokens 设太小。**

**参数校验要早于 `--help`/`--version`。** 否则 `--auto bogus --version` 会打印版本后返回 0，把拼写错误静默放过，下次真跑起来才报错。

**配置加载顺序有陷阱。** `providers` 是数组，不能像对象那样 `{...a, ...b}` 浅合并，必须逐级判定。关键一条：**本地 settings.json 的旧版字段优先于模板的 providers** —— 否则拿旧配置的用户会静默套用 `settings.example.json` 里的示例密钥和地址，不报错但请求全打到别人的网关上。

**模型切换要同步系统提示词。** 提示词里写死了启动时的模型名和「这是推理模型」的说明，中途换模型而不改提示词，模型会按旧认知行事。所以 provider/tier/model 三种切换都会调 `Agent.noteModelChange()` 重写那一行。

**行级流式渲染。** 跨 chunk 的 `**粗体**` 若逐片段着色会被截成乱码。`StreamFormatter` 按完整行着色，代码围栏检测也必须在行级做 —— 因为 ```` ``` ```` 和它的语言标注可能分处两个 chunk。

**工具调用默认只占一行。** 连续工具调用不再逐条打印 header + 结果块（7 次 `list_dir` 会冲散关键信息）。默认在 TTY 下用一行 `⚡ name args .` 原地更新，`.`/`..`/`...` 每 350ms 循环表示运行中；下一个工具调用覆盖同一行；完成后尾标变 `✓`/`✗`。原始结果仍完整交给模型，只是不占屏幕。想恢复旧版详情：settings.json 设 `"toolcall_info_details": true`。非 TTY（`-p` / 管道 / CI）保留逐行详情，避免动画控制符污染日志。

**上下文压缩。** 每轮前估算 token（ASCII 按 4 字符/token，CJK 按 1.5），超过 `compact_threshold` 自动把历史压成一条结构化摘要。`/compact` 可手动触发。

**审批走 readline。** 问句用 `rl.question()` 而非另开 raw-mode stdin 监听，否则两者同时消费输入会导致回显两遍。

**MCP 工具按前缀统一治理。** 外部工具名一律 `mcp__<server>__<tool>`，权限、展示、规划态过滤都按前缀识别，不必维护白名单。所有 MCP 工具都标 `sensitive` —— 远端做什么我们不知道，宁可多问一次；`auto-edit` 下与 `shell` 同口径仍需确认，`auto-all` 才放行。注册名由整批工具集合纯函数算出（`computeMcpNames`），与连接顺序无关：同一 (server, tool) 永远得到同一个名字，合法化有信息损失时（非 ASCII、`a.b` vs `a_b`、`__` 分界、超长截断）追加 `__<8 位哈希>` 保证不同原名不落成同名。单个 server 连接失败只记状态（`/mcp` 可查）不抛错：一个写错的配置不该让整个 CLI 起不来。

**记忆是双作用域 + 编译产物。** 项目级记忆跟仓库走（`.neo/wiki/`），用户级记忆跨项目共享（`~/.neo/wiki/`），两者同构复用 wiki 校验。一轮问答结束后由 fast 档提炼器归纳成「决策/踩坑/偏好」等页面；下一轮开始前**先查项目级、再查用户级**注入。原始对话只进 `~/.neo/memory/journal/`（运行日志），不进 wiki —— wiki 永远只是当前最优综述。推断出的用户画像必须带 `[推断]` 标记，召回时只作背景。

**`-p` 单次模式只用项目级记忆。** 该模式多用于服务器脚本，混入操作员个人记忆会造成混乱；因此系统提示、召回、工具三处同时降级为 project-only。

**记忆写入绝不阻塞主流程。** 先落 journal 再调 LLM 提炼；失败只降级、不抛错；会话退出前 flush 有超时，未完成的记录下次启动自动恢复。完整规格见 `docs/001-memory-system-design[done].md` §7。

**轮末按需后台 wiki 自动增量维护（issue #53）。** 交互会话一轮结束后，先做**代码侧 lint**（零模型成本），只有下面三类信号之一成立才在后台拉起一次 fast 档 worker，做完即退：

- 本阶段有显式 `remember`（`/remember` 同路径）：**remember 之后必做一次代码侧 lint**，但**只有本阶段落过的页上真检出可修问题**（`broken` / `nosummary` / `nostamp`）才起 worker；lint 干净就到此为止，零模型调用。
- `raw/` 相对上次 ingest 快照有增删：走**独立的有界增量判定** —— 有快照、快照未超 1 周、且新增 ≤ 10 份才自动增量编译。**已有 raw 增删不一定跑**：无快照（首次）、快照超 1 周、或新增超上限时**不派 worker**，每会话只提示一次用 `/ingest` 手动编译。
- 本阶段落页体检出上述三类问题（同上，lint 干净则不起 worker）。

**没有活就零模型调用** —— 不派子代理、不多一次模型调用、不阻塞你继续输入。worker 挂后台任务（`/tasks` 里显示为 `[wiki]`），不注入主会话、不占 3 个用户任务名额、不落 session meta；工具白名单只有 6 个（`wiki_search` / `wiki_write` / `read_file` / `list_dir` / `glob` / `grep`），审批恒拒，失败只降级（一行 dim 提示 + wiki `log.md` 记一条），不影响本轮回复、不改变 `-p` 退出码。`/ingest` 子代理失败时不再记成功（不写快照、不登 log）。

**只接交互会话，不接 `-p` / ACP。** 维护器只在 `args.print === null` 的交互会话里构造，触发点是 REPL 轮末；`-p` 与 `neo acp` 都不接线。

**开关：`memory.auto_maintain`，默认 `true`。** 写 `false` 即关闭（关闭后轮末直接返回，不 lint、不派 worker）：

```json
{
  "memory": {
    "auto_maintain": false
  }
}
```

## 项目结构

```
neo/
├── settings.json           # 本地配置（含密钥，已 gitignore）
├── settings.example.json   # 配置模板
└── src/
    ├── index.ts            # 组合根：参数、会话装配、REPL（不含命令实现）
    ├── agent.ts            # 兼容入口，再导出 agent/loop.ts
    ├── agent/              # 循环、权限策略、预算提示、压缩切点
    │   ├── loop.ts         # user → LLM → tool → 回填
    │   ├── policy.ts       # ask / auto-edit / auto-all / plan
    │   ├── steer.ts        # 工具预算与目标锚提示
    │   ├── compact.ts      # 安全切点与摘要替换
    │   └── types.ts        # AgentOptions / AgentIO（宿主能力走回调）
    ├── cli/                # 斜杠命令、帮助、shell 直通、会话落盘、版本
    │   ├── commands.ts     # 命令实现；名字自动登记到注册表
    │   ├── command-registry.ts
    │   ├── help.ts
    │   ├── shell.ts        # !cmd，与工具审批共用 policy.ts
    │   ├── sessions.ts
    │   └── version.ts      # 只读 package.json，不再手写第二份版本号
    ├── llm.ts              # 客户端：协议选择/回退、OpenAI SSE 流式、max_tokens 上限学习
    ├── anthropicWire.ts    # Anthropic Messages 转换层（消息/工具/SSE/usage/thinking 块）
    ├── config.ts           # provider 解析、档位路由、降级、旧格式迁移
    ├── system-prompt.ts    # 系统提示词与 /init 记忆文件
    ├── session.ts          # 会话持久化（~/.neo/sessions）
    ├── skills.ts           # 技能发现/索引/软链（三层渐进披露）
    ├── agents.ts           # 自定义命名子代理发现/索引（#36）
    ├── paste.ts            # 长文本粘贴折叠
    ├── attachments.ts      # 粘贴附件（文本/图片）chip 绑定与还原
    ├── clipboard.ts        # macOS 剪贴板图片读取（JXA）
    ├── hotkeys.ts          # 按键路由（ESC/Ctrl+C/粘贴边界）
    ├── memory/             # 记忆：双作用域布局/召回/提炼/合并/捕获/桥
    ├── mailbox/            # 跨会话消息：类型/状态机/身份/文件信箱/入站框架
    ├── mcp/                # MCP 客户端：JSON-RPC stdio / 连接管理 / 工具适配
    ├── wiki/               # wiki 知识库：回填校验/lint/检索/ingest
    ├── classifier/         # 档位分类器
    │   ├── types.ts        # TierClassifier 接口
    │   ├── smart.ts        # 本地判断（默认）和按需复核
    │   ├── intent.ts       # 动作、约束与分差
    │   ├── neighbors.ts    # 中英任务样例与稀疏索引
    │   ├── rules.ts        # 旧规则
    │   ├── llm.ts          # LLM 实现（可选）
    │   └── index.ts        # 注册表与选择
    ├── tools/
    │   ├── index.ts        # 工具实现与调度
    │   └── mailbox.ts      # 跨会话工具 send_message / list_peers
    └── ui/
        ├── theme.ts        # Matrix 调色板、数字雨、横幅
        ├── toolLine.ts     # 紧凑工具调用行格式化（单行 / 点号动画 / ✓✗）
        ├── console.ts      # 输出、spinner、审批、状态栏
        ├── stream.ts       # 流式 Markdown 渲染
        └── render.ts       # 块级 Markdown 渲染
```

## 开发

```bash
bun run check    # tsc --noEmit
```

## 环境

Bun >= 1.1（实测 1.3.13）。运行时零第三方依赖，`typescript` 与 `@types/bun` 仅用于类型检查。
