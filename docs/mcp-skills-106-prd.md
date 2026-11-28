# PRD：MCP 技能（Skills over MCP）— issue #106

## 背景

MCP 扩展 [SEP-2640](https://modelcontextprotocol.io/seps/2640-skills-extension)（`io.modelcontextprotocol/skills`）允许服务器在工具之外发布 Agent Skills（`SKILL.md` 目录 + 附属文件）。neo 已消费 tools / resources / prompts，但没有消费这一层：服务器下发的 playbook 在 neo 里看不见、调不到。

## 目标

1. 连接声明该扩展的 server 后，`/` 菜单出现 `<server>:<skill>`；本地技能仍用原名。
2. 选中/输入该命令后按需加载 `SKILL.md` 正文（经 `resources/read`），作为下一轮用户消息交给模型；附属文件只列 URI，按需用 `@server:uri` 引用。
3. 未声明扩展的 server 行为完全不变；发现/读取失败只警告，不影响该 server 的工具。

## 设计

- **能力门控**：`serverCapFlags` 从 `capabilities.extensions["io.modelcontextprotocol/skills"]` 判定 `skills` 标志；只有声明后才发 `skills/list`。
- **发现**：`skills/list` 复用 `listAllPages` 分页；`normalizeSkills` 校验并去重（按 uri）；`skills/get` 可选刷新单条目。技能身份 = (server, uri)，名字取自 `frontmatter.name`（缺失时从 URI 末段兜底）。
- **菜单**：`mcpSkillMenuEntries` 生成 `<server>:<skill>` 条目，并入 `/` 选择菜单与 Tab 补全。
- **分发**：新增 `src/cli/mcpSkillCommand.ts`，交互走 `dispatchCommand` 入队、`-p` 走 `resolveMcpSkillLine`。优先级：内置 > 本地技能 > MCP prompt > MCP skill；同名遮蔽给出限定名提示。
- **正文**：`buildSkillSlashPrompt` 复用本地技能的相同口径（含 `$ARGUMENTS` 替换）；附 `skills/get` 刷新与 `resources/read` 正文读取，失败降级/警告。
- **安全**：不做本地落盘或软链、不执行 `allowed-tools`、不跨 server 读资源；`safeMode` 下不出现、不分发；同源同名不静默覆盖（限定名区分）。

## 非目标

- OAuth（#89）、MCP Tasks（#107）、Elicitation（#108）、浏览器自动化（#110）。
- `resources/directory/read`（SEP-2640 可选能力）、内容摘要校验与持久化审批。

## 验证

- 新测试 `tests/mcp-skills-106.test.ts`（16 项），假 server `tests/fixtures/mcp-skills-server.ts`（纯进程内、零网络）。
- `bun x tsc --noEmit` 零错误；`bun test tests/mcp-skills-106.test.ts` 16 pass。
