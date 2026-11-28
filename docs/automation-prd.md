# 持久化本地定时任务（issue #103）PRD

> 最后更新：2026-11-28
> 状态：已实现，待审

## 1. 要做什么 / 做完能干什么

用户在交互会话里用 `/automation` 创建一条**本机定时任务**：按固定间隔或 cron 表达式，到点在一个指定工作目录发起一轮 `neo -p <提示>`。**关掉创建它的会话后任务仍然有效**（机器开机、daemon 存活的前提下）；运行结果落盘，下次用 `/automation runs` 就能看到成功/失败与输出尾部。

产物是一套独立、可测、可合入的落地件，不并入 #81 的前后端分离，不重开 #55 的 attach 语义，不替代 `/loop` 与 `/monitor`。

## 2. 与现有能力的分工

| 能力 | 作用域 | 会话关闭后 |
|---|---|---|
| `/loop`（#25） | 当前会话内循环 | 消失 |
| `/monitor`（#87） | 当前会话内监视 | 消失 |
| `/automation`（本单） | 本机持久化日程 | **继续** |
| #72 GitHub 评论触发 | 远端事件 | 不适用 |
| #55 / #81 | 会话可分离 / 前后端分离 | 另一产品目标 |

## 3. 最小验收对照

1. **CRUD + 暂停/恢复/删除**：`/automation add|pause|resume|rm|list`。见 `tests/automation-103.test.ts` C/D 组。
2. **排程**：`--every <间隔>`（30s 起）与 `--cron "<5 段>"`（POSIX DOM/DOW OR 语义）二选一。见 A/B 组。
3. **默认关闭 or 显式创建**：必须显式 `add` 才有任务；配置 `settings.json` 顶层 `"automations": false` 全局关掉，此时 `/automation` 提示已关闭、不写盘。见 `src/config.ts`、`src/automation/handle.ts`。
4. **审批**：执行动作是 `bun run src/index.ts -p <提示>`，**不传 `-y`** —— 后台不会静默批准写操作；需要自动批准由用户在提示里显式选择。见 `src/automation/daemonMain.ts` `buildArgs`。
5. **结果可查**：每次运行写 `runs`（状态/exit code/输出尾部 8KB 上限/失败说明），`/automation runs [id]` 展示。见 E 组。
6. **文档与闸门**：本文件 + tsc/定向测试/verify 结果见 PR。

## 4. 架构

```
src/automation/
  types.ts       数据模型（Automation / AutomationRun / State）+ 坏数据兜底
  schedule.ts    interval/cron 解析、下次运行时间（纯函数，本地时区）
  store.ts       JSON 原子落盘（临时文件 + rename），路径可注入
  command.ts     /automation 参数解析与展示文案（纯函数）
  daemon.ts      常驻调度器（注入 now/execute/timers）+ PID 文件
  daemonMain.ts  真实执行器（spawn neo -p）+ 常驻入口
  handle.ts      命令实现，接 cfg/config/ui
```

状态目录：`~/.neo/automations/automations.json`（可用 `NEO_AUTOMATIONS_DIR` 覆盖），PID 同目录 `daemon.pid`。

- **常驻进程**：`neo automation-daemon`，在 `index.ts` 的 `bootstrap()` 之前短路（daemon 不需要 settings.json、不进首用向导）；一旦进入就 `await new Promise(()=>{})` 永久驻留，避免组合根 `process.exit` 杀掉它。
- **拉起**：`/automation add` 与 `/automation daemon start` 用 `Bun.spawn({detached:true})` + `unref()`，交互会话退出后仍存活；重复调用靠 PID 文件 + `kill(pid,0)` 幂等。
- **开机自启**：本单**不注册** launchd/systemd（避免改用户系统配置）；文档说明可选配，交给用户自己决定。

## 5. 调度语义

- interval：过期的 `nextRunAt` 快进到未来，**不补跑一串**（避免开机后瞬间执行几十次）；同一任务在执行中不会重复触发（inflight 集合）。
- cron：逐分钟扫描，最长一年上限；非法表达式创建时拒绝、存储层过滤。
- 执行异常/非零退出都记为 `error` 并写明原因，不静默消失。

## 6. 不做

- 沙箱 / 隔离执行；云端 cron；跨机器调度；邮件 / IM 推送；替代 `/loop` / `/monitor`；#110 浏览器自动化。

## 7. 验证

- `bun x tsc --noEmit`：exit 0
- `bun test tests/automation-103.test.ts tests/commands.test.ts`：36 pass / 0 fail
- 全量 `bash scripts/verify.sh`：见 PR 描述（基线说明：并发会话下全量套件存在与本项目无关的环境噪声失败，见 PR）

## 8. 已知限制

- 开机自启需用户自行配置 launchd/systemd；本单不写系统级文件。
- 后台执行不联网之外的外部审批 UI 尚未接线：daemon 用 `-p` 走现有审批策略，复杂交互审批在无人值守下的体验后续迭代。
