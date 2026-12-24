/**
 * input/commands.ts — 斜杠命令声明表（v0.2.4 C2，`/` 补全的唯一数据源）。
 *
 * 与 `src/cli/commands.ts` 的注册名是「表 + 实现」关系：
 * 两侧任何一边新增/删除而另一边没跟，`tests/commands.test.ts` 的漂移守卫会立刻红。
 * 新增命令的顺序：先在这里登记（名称 + 一句说明），再去 `cli/commands.ts` 加 case。
 */

export interface CommandEntry {
  name: string;
  description: string;
}

/** 顶层斜杠命令（不含 /memory 这类子命令）。别名也登记，方便补全时被发现。 */
export const COMMANDS: CommandEntry[] = [
  { name: "help", description: "帮助；别名 ?" },
  { name: "?", description: "别名：/help" },
  { name: "clear", description: "清空上下文；别名 new" },
  { name: "new", description: "别名：/clear" },
  { name: "compact", description: "压缩上下文：/compact · /compact --from <轮次|last> 只压该轮往后" },
  { name: "cost", description: "token 与 provider 统计" },
  { name: "context", description: "上下文窗口/用量/最近压缩" },
  { name: "status", description: "会话诊断：provider / model / endpoint / cwd / tools·MCP" },
  { name: "export", description: "导出会话 Markdown（/export <session-id>）" },
  { name: "provider", description: "切换 provider" },
  { name: "tier", description: "切换模型档位" },
  { name: "output-style", description: "切换输出风格（只改本会话；Default 不加 style 段）" },
  { name: "theme", description: "切换 TUI 配色主题（暖炭陶墨 carbon / 曜石微光 obsidian / 日光纸白 daylight）" },
  { name: "fast", description: "快捷：/tier fast" },
  { name: "balanced", description: "快捷：/tier balanced" },
  { name: "deep", description: "快捷：/tier deep_reasoning" },
  { name: "deep_reasoning", description: "快捷：/tier deep_reasoning" },
  { name: "default", description: "快捷：/tier default" },
  { name: "auto", description: "切换分类器（off/rule/llm）" },
  { name: "why", description: "上次分类判定与理由" },
  { name: "model", description: "查看 / 切换模型" },
  { name: "tools", description: "工具列表" },
  { name: "mcp", description: "MCP 外部工具 server 状态（连接/工具数/错误）" },
  { name: "hooks", description: "生命周期 hooks 列表（Pre/PostToolUse、TurnEnd）与配置告警" },
  { name: "doctor", description: "配置体检：汇总 settings / MCP / hooks / 技能 / 规则问题（别名 checkup；默认不改文件）" },
  { name: "checkup", description: "别名：/doctor" },
  { name: "env", description: "环境快照（/env refresh 重采并写 wiki 页）" },
  { name: "peers", description: "跨会话状态" },
  { name: "team", description: "Agent Teams：/team [队伍id] 成员与共享任务，/team send <队友> <正文> 直发，/team log <队友> 查看 transcript（实验开关）" },
  { name: "inbox", description: "查看/放行 held 消息" },
  { name: "channel", description: "会话通道：/channel · pair telegram · start|stop telegram · allow|deny telegram <id> · relay on|off" },
  { name: "rename", description: "设置本会话名字" },
  { name: "goal", description: "设置/查看目标锚（防跑偏）" },
  { name: "loop", description: "定时/自节奏循环提示（/loop 2m <提示> · self · stop）" },
  { name: "automation", description: "持久化本地定时任务：/automation add --every 2h|cron -- <提示> · pause/resume/rm · runs · daemon" },
  { name: "tasks", description: "后台子代理任务列表 / 取消（/tasks cancel [id]）" },
  { name: "workflows", description: "动态工作流：列表 · pause [id] · resume [id] · stop [id] · save <id> <name>（实验开关，默认关）" },
  { name: "ps", description: "后台长驻 shell：列表 / 停止（/ps kill [id|all]）" },
  { name: "monitor", description: "事件驱动监视：/monitor [--for <时长>] <命令> · 列表 · stop <id|all>" },
  { name: "watch", description: "编辑器 AI 注释触发：/watch [start|stop|status]（AI! 改码 · AI? 提问）" },
  { name: "todos", description: "查看本会话结构化待办" },
  { name: "plugin", description: "插件包管理：install/list/info/enable/disable/update/remove（打包技能/hooks/MCP，从 git 安装分发）" },
  { name: "skills", description: "技能列表与详情" },
  { name: "agents", description: "自定义命名子代理列表与详情（markdown 定义，不是技能）" },
  { name: "wiki-lint", description: "wiki 体检" },
  { name: "ingest", description: "编译 raw → wiki" },
  { name: "mode", description: "权限模式（plan = 只读闸门，禁止一切写操作）" },
  { name: "plan", description: "交互规划工作流：先澄清确认方案再改码（不是 /mode plan）" },
  { name: "debug", description: "Debug 模式：多个根因假设 → 可逆埋点 → 复现取证 → 定点修 → 清理埋点（/debug [目标] · reproduce · clean · done · cancel）" },
  { name: "review", description: "对照 git 改动做只读审查（/review [基线]；默认审未提交改动，不改文件）" },
  { name: "worktree", description: "托管 worktree：create|enter <name> 进入（对话保留）· exit 退回 · list 列出 · remove <name> [--force] 清理" },
  { name: "init", description: "生成 AGENTS.md" },
  { name: "cd", description: "切换本会话工作目录（保留对话）：/cd <目录> · /cd - 回上一根 · /cd 看当前" },
  { name: "add-dir", description: "本会话额外工作根：/add-dir <路径…> 加入 · --remove <路径…> 去掉 · 无参列出（/cd 换主根会清空）" },
  { name: "memory", description: "记忆子命令族" },
  { name: "remember", description: "显式记忆" },
  { name: "history", description: "历史统计" },
  { name: "save", description: "导出会话" },
  { name: "fork", description: "拷贝对话并切进新会话" },
  { name: "resume", description: "恢复会话；无参打开可搜索选择器" },
  { name: "last", description: "回看最近 n 次工具调用" },
  { name: "undo", description: "撤销最近 n 次 write/edit" },
  { name: "rewind", description: "按轮次回滚：/rewind 列表 · <n|last> [code|conversation|both]" },
  { name: "btw", description: "旁支提问：基于当前上下文回答，不入历史、不调工具（/btw <问题>）" },
  { name: "advisor", description: "顾问：关键节点只读审阅（/advisor on|off|档位|provider/model|status）" },
  { name: "drive", description: "目标驱动自动续跑：/drive [检查命令] [--judge \"<标准>\"] -- <提示> · stop" },
  { name: "voice", description: "语音听写（仅交互 TTY）：/voice on|off|start|stop|cancel|status；无参=开始/结束切换" },
  { name: "checkpoints", description: "列出写文件检查点" },
  { name: "sessions", description: "历史会话列表；可加关键词按内容筛选" },
  { name: "exit", description: "退出；别名 quit" },
  { name: "quit", description: "别名：/exit" },
];

/**
 * 从一行文本里解析出**行首的已知斜杠命令名**（issue #41）。
 *
 * `"/drive bun test"` → `"drive"`；不是行首、或不是已登记命令 → `null`。
 * 一次性模式（`-p` / 非交互）用它明确提示「斜杠命令不可用」，而不是把整串当 prompt
 * 静默发给模型 —— 与 `docs/goal-drive-prd[done].md` 的口径对齐。
 */
export function knownSlashCommand(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("/")) return null;
  const name = trimmed.slice(1).split(/\s+/, 1)[0] ?? "";
  return COMMANDS.some((c) => c.name === name) ? name : null;
}
