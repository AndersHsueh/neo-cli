# GitHub Actions 集成 PRD（issue #72）

> 状态：待发布（实现完成，随 PR 合入后改 `[done]`）
> 目标：在 issue / PR 评论里 `@neo`，让 neo 在 Actions runner 里读上下文、改代码、开 PR、评审。

## 1. 背景与范围

neo 已有 `-p` 一次性模式、`--output-format stream-json`（#37）、`-y` 自动授权、`--drive`（#51），
但没有官方 Action / workflow 模板 —— 想在 CI 里用 neo 只能自己写 `git`/`gh` 胶水。
竞品（Claude Code Action、OpenCode GitHub）已把「评论触发 → 改码 → 开 PR」做成产品化闭环。

本 issue 交付 **Action 封装 + 仓库侧 workflow 模板 + 安装引导**，不碰 CLI 主会话协议、MCP 栈、
settings 搜索顺序，也不改 `~/.neo/settings.json`。

## 2. 交付物

| 文件 | 作用 |
|------|------|
| `action.yml` | composite action：装 bun → 生成 settings → 跑 neo → 输出 status / summary |
| `scripts/github-action.ts` | Action 执行入口：payload → 任务 → neo 进程 → `GITHUB_OUTPUT` |
| `src/github/parseEvent.ts` | webhook payload → 结构化上下文（纯函数） |
| `src/github/prompt.ts` | 上下文 + 模式 → `-p` 提示词（纯函数） |
| `src/github/settings.ts` | 用 secrets 生成最小 `settings.json`（纯函数 + 0600 落盘） |
| `src/github/result.ts` | 解析 stream-json JSONL 终态（纯函数） |
| `templates/github/*.yml` | 三种 workflow 模板：评论触发 / 正文触发 / dispatch·定时 |
| `tests/github-action.test.ts` | 纯函数单测 |

## 3. 关键设计决策

### 3.1 密钥不进工作区（Boris 复审 R1）
`bootstrap.ts:277-280` 规定：非 TTY 且找不到任何 `settings.json` → exit 2，即使 `NEO_API_KEY`
等环境变量齐全也不行（providers 数组只能来自文件）。所以必须写一份最小配置，但**绝不写进
`GITHUB_WORKSPACE`**——`-y` 下 neo 可能把读到的文件内容发进评论。

做法：
- settings.json 写到 `$RUNNER_TEMP/neo-github-action-config`（**workspace 之外**，0600），
  真实 key 写在这个文件里。
- spawn 时 `cwd=<配置目录>` + `-C <workspace>`：`loadConfig` 用 `process.cwd()` 找配置 →
  命中我们自己的文件（且作为第一候选，不会被 PR 里塞的同名 settings.json 覆盖），
  而 agent 的工作根仍是目标仓库。
- **从子进程 env 里删除 `NEO_API_KEY` / `NEO_BASE_URL`** —— 密钥不在 agent（及其 shell 子进程）
  可见的环境里，也不在 workspace 的仓库文件里。
- 诚实的边界：neo 的 `loadConfig` 按 `process.cwd()` 找 settings.json，没有 CLI 旗标可指定配置目录
  （config.ts 顶在 1000 行守卫，不能改），所以 spawn 的 cwd 必须就是该配置目录。agent 若刻意用
  绝对路径仍可能读到这个文件。本方案防的是「读仓库文件时顺手带出密钥」与「env / 相对路径泄露」，
  **不声称**密钥对 agent 绝对不可读。
- 为什么不用占位符：`classifier/llm.ts:71-73` 与 `config.ts:893/912/970` 直接读
  `providers[].apiKey`，占位符会被当成真 key 发给网关；而 config.ts 顶在 1000 行守卫上不能改。
  「真实 key + workspace 之外的文件 + env 剥离」既不碰核心，也满足密钥不进工作区。

### 3.2 触发判定（Boris 复审 R2 / R3）
- `issue_comment` / `pull_request_review_comment`：仅 `created`。
- `issues` / `pull_request`：仅 `opened`（**去掉 edited / synchronize**，否则正文一旦有 @neo，
  每次推送 / 编辑都会重跑）。
- 触发词必须**带边界**：`user@neo.com`、`@neon` 不算；行首、中文紧邻算。
- `workflow_dispatch`：必须有 `prompt` 输入。
- 不满足条件 → `ran=false`、exit 0（不是错误，避免无关评论让 CI 飘红）。

### 3.3 模式
`auto` 时：PR 上的评论默认 `review`，其余默认 `implement`；评论里写 `@neo /review ...` /
`/implement` / `/comment` 可显式覆盖；workflow 的 `mode` 输入优先级低于评论内显式指令。

### 3.4 提示词自包含
runner 上没有历史会话与个人记忆，提示词里写全：仓库、默认分支、issue/PR 标题正文、
用户指令、行级 diff、任务步骤、硬约束（不 force push、不推默认 branch、不泄露密钥），
并要求结束时单独输出 `NEO_DONE:` 摘要行供 Action 收集。

### 3.5 认证与 pwn-request 防护（Boris 复审 R4）
- **actor 白名单（主门禁）**：仅 `author_association ∈ {OWNER, MEMBER, COLLABORATOR}` 放行，
  `NONE` / `CONTRIBUTOR` / bot 一律拒绝；可用 `allowed-actors` 输入追加可信机器人。
  workflow 的 job `if` 里再做一次 association 预筛，双层防御。
- **不 checkout 不可信 PR head**：所有模板只 checkout 默认分支（base），
  且 `persist-credentials: false`，token 不落进 `.git/config`。
- **token 最小权限**：评论事件默认拿到的 `github.token` 在 fork PR 上是只读的；
  需要推分支 / 开 PR 时显式传 PAT（`secrets.NEO_GITHUB_TOKEN`），不是无脑给写权限。
- `gh` 走 `GH_TOKEN`（`github-token` 输入）。

## 4. 安装引导

把 `templates/github/` 下对应模板复制到目标仓库 `.github/workflows/`，并在仓库 Secrets 里配：

- `NEO_API_KEY`（必填）— OpenAI 兼容网关 key
- `NEO_BASE_URL`（必填）— 网关 URL
- `NEO_MODEL`（必填）— 模型 id
- `NEO_PROVIDER` / `NEO_TIER` / `NEO_CLASSIFIER_MODEL`（可选）
- `NEO_GITHUB_TOKEN`（可选，跨 fork / 写权限不足时）

除手工复制外，也提供独立安装脚本（不依赖 neo 主程序、不改 bootstrap.ts）：

```bash
bun run scripts/github-install.ts [目标仓库目录] [--force]
```

它把 `templates/github/` 下的模板复制进目标仓库 `.github/workflows/`（已存在默认跳过），
并打印需要配置的 secrets 清单。不联网、不写 `~/.neo/settings.json`、不改目标仓库源码。

> 注：交互式 `neo github install` 顶层命令是 issue 里的「可选项」，因涉及改
> `src/cli/bootstrap.ts` 顶层分派 —— #92 / #97 / #109 已在改该文件，为避免对打，
> 本 PR **不加**该分支。等这几单合入后再单独补，或在后续 PR 追加。
> 独立脚本 + 模板 + 本节手工步骤已覆盖完整安装路径。

## 5. 非目标

- 不引入 pty、不改 CLI 主会话协议 / MCP 栈。
- 不做 GitHub App 安装（OAuth 流程）；用 PAT / GITHUB_TOKEN 足够。
- 不改 `~/.neo/settings.json`，不改设置搜索顺序。
- 不做 #110 浏览器自动化、不重开 #55。

## 6. 验证

- `bun x tsc --noEmit` 零错误。
- `bun test tests/github-action.test.ts` 覆盖解析 / 模式 / 提示词 / settings / 结果解析。
- 全量 `bun test` 不回归。
- workflow 模板的 YAML 语法可用 `python3 -c 'import yaml'` 校验（若环境有 PyYAML）。
