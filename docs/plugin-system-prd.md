# 插件包与安装管理 PRD（issue #38）

> 状态：实现中
> 目标版本：未定（本分支 issue-38，单独开 PR）

## 1. 背景与目标

neo 已分别具备技能（#13）、hooks（#3）、MCP（#2/#29）、路径规则（#17），但它们是各自独立的配置点。要把「一套审查技能 + 对应 hooks + MCP 配置」分享给团队，只能手工拷文件、改多处配置，既没有可分发的扩展包形态，也没有安装/卸载/更新入口。

本 issue 要做的是**把已有能力串起来**：

- 定义一个插件包清单（manifest），一个包同时声明 skills / hooks / mcpServers 三类资产；
- 提供从 git 仓库一键安装、列出、启用/禁用、更新、卸载的管理入口；
- 复用现有加载器（`discoverSkills` / `parseHooksConfig` / `parseMcpServers`），不重写发现与解析逻辑。

## 2. 非目标（明确不做）

- **不改 MCP 协议能力**（#106/#107/#108/#89 归他人或仍在队列）。
- **不引入**自定义子代理（agents）分发：agents.ts 是核心文件，可能被其他 issue 改动；首期不碰。
- **不写 `~/.neo/settings.json`**：插件状态存独立文件，用户手工配置与插件配置互不污染。
- 不做插件市场索引 / 搜索 / 发布：只做「给一个 git 仓库地址就能装」。marketplace 是后续增量。
- 不做 hook 运行期热加载：与现有 hooks/MCP 一致，**重启 neo 生效**。
- 不做沙箱执行插件脚本：插件 code 与用户手工配置的 hook/MCP 享有同等信任级别，安装即信任其来源。

## 3. 清单格式

插件仓库根目录放 `neo-plugin.json`：

```json
{
  "name": "team-review",
  "version": "1.2.0",
  "description": "团队代码审查扩展包",
  "author": "team@example.com",
  "skills": ["skills"],
  "hooks": {
    "enabled": true,
    "PostToolUse": [
      { "command": "node ${PLUGIN_DIR}/scripts/format.js", "matcher": "edit_file" }
    ]
  },
  "mcpServers": {
    "internal": { "command": "node", "args": ["${PLUGIN_DIR}/mcp/server.js"] }
  }
}
```

字段约束：

| 字段 | 类型 | 要求 |
|---|---|---|
| `name` | string | 必填。`^[a-z0-9][a-z0-9-]*$`，同时作为安装目录名 |
| `version` | string | 必填，任意非空字符串（用于展示，不做语义化比较） |
| `description` / `author` | string | 可选，展示用 |
| `skills` | string[] | 可选。每项相对插件根的技能**父目录**（内含 `<name>/SKILL.md`），与 `skills_extra_paths` 语义一致；不许 `..` 越出插件根 |
| `hooks` | object | 可选。形状与 `settings.hooks` 完全相同，复用 `parseHooksConfig` |
| `mcpServers` | object\|array | 可选。形状与 `settings.mcpServers` 完全相同，复用 `parseMcpServers` |

`${PLUGIN_DIR}` 占位符：安装/加载时替换为插件实际安装目录的绝对路径。用于让 hook command 与 MCP stdio 的 `command`/`args`/`cwd` 指向包内脚本，而不依赖用户机器上的固定路径。对整段资产做递归字符串替换，所有字符串字段生效。

## 4. 存储与状态

```
~/.neo/plugins/
  installed.json        # { version: 1, plugins: { [name]: InstalledPlugin } }
  <name>/               # git clone 出来的仓库根，含 neo-plugin.json
```

`InstalledPlugin` = `{ name, source, version, enabled, installedAt, updatedAt?, dir }`。

- 路径可注入：Config 新增 `pluginsStore` 字段（默认 `~/.neo/plugins`），测试用沙箱路径，不写用户真实目录。
- `installed.json` 原子写（tmp + rename），与 `mailbox/state.ts` 同口径。
- 清单是**安装时快照之外的活文件**：每次 loadConfig 重新读取，用户可以 `git pull` 后重启拿到新资产；`version` 字段在 `update` 时刷新。

## 5. 生效路径

`loadConfig` 构造 cfg 时读取 `installed.json`，对 `enabled: true` 的插件：

- **skills**：把 `<pluginDir>/<skills[i]>` 追加进 `cfg.skillsExtraPaths` → `discoverSkills` 已支持只读扫描，零改动生效。
- **hooks**：对插件 hooks 片段调 `parseHooksConfig`，把每条 hook 追加进 `cfg.hooks.<event>`，`origin` 标注为 `plugin:<name>:...`；任一插件 `enabled:true` 或本地 hooks 启用即整体启用。
- **mcpServers**：对插件 mcpServers 片段调 `parseMcpServers`，合并进 `cfg.mcpServers`；**本地配置优先**，同名 server 由插件避让。

`safeMode` 下插件资产一律不生效（与 skills/agents 一致）。禁用/卸载后重启即失效。

## 6. 命令

| 命令 | 作用 |
|---|---|
| `/plugin` | 列出已安装插件（名称/版本/来源/状态） |
| `/plugin list` | 同上 |
| `/plugin install <git-url\|本地路径>` | clone 仓库、校验清单、登记安装 |
| `/plugin info <name>` | 查看某插件清单详情与资产计数 |
| `/plugin enable <name>` | 启用（重启生效） |
| `/plugin disable <name>` | 禁用（重启生效） |
| `/plugin update <name>` | `git pull --ff-only` 更新到远端最新 |
| `/plugin remove <name>` | 删除目录并移除登记（需明确名字，不支持 `all`） |

新增命令走既有三件套：`input/commands.ts` 声明表 + `cli/commands.ts` 的 `case "plugin"` + 漂移守卫；实现集中在 `cli/commandPlugin.ts`，不塞进已接近上限的现有命令组文件。

## 7. 安全与可靠性

- 插件名、skills 相对路径都做白名单/路径穿越校验（`resolve` 后必须在插件根内）。
- git 操作用 Bun.spawnSync 数组参数 + `--` 终止选项解析，不接受 shell 注入；源以 `-` 开头也不被当成 git 选项。
- 安装先 clone 到临时目录，校验清单通过后再原子 rename 到目标目录；中途失败清理临时目录，不留半装状态。
- 重复安装同名、清单缺失/非法、目标目录已存在：明确报错，不静默覆盖。
- 更新 `pull` 失败保留原安装不动。
- 每个 src 文件 ≤1000 行（仓库守卫）。

## 8. 测试与验收

- `tests/plugins.test.ts`：清单解析/校验、占位符展开、状态读写、skills 合并、hooks 合并（重名/来源标注）、mcp 合并（本地优先）、安装/更新/禁用/卸载（用本地 git 仓库夹具，不联网）。
- 命令三件套漂移守卫沿用 `tests/commands.test.ts`。
- 闸门：`bun x tsc --noEmit` + `bun test` + `bash scripts/verify.sh` 全绿。
