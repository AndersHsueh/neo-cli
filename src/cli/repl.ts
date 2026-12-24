import { bindExitGuardSources } from "./exitGuard.ts";
import { dispatchCommand } from "./commands.ts";
import { classifyMidTurnSlash } from "./midTurnSlash.ts";
import { forkBusyReason } from "./forkSession.ts";
import { workflowBusyCounts } from "../workflow/runtime.ts";
import { makePreviousCwdSlot } from "./cdWorkdir.ts";
import { lspServers } from "../lsp/index.ts";
import { closeTurnSpacing, persist } from "./sessions.ts";
import { authorizeShell, executeShell, runShell } from "./shell.ts";
import { bindAttachments, type Attachment, type QueuedLine } from "../attachments.ts";
import type { SelectDeps } from "../ui/select.ts";
import { c } from "../ui/theme.ts";
import { FileIndex } from "../input/fileIndex.ts";
import type { Composer } from "../tui/composer.ts";
import type { TitleAnimator } from "../tui/title.ts";
import { expandUserLine, prepareUserLine } from "./expandUserLine.ts";
import { SteerController } from "./midTurnSteer.ts";
import { chatStream, contentText } from "../llm.ts";
import { runSubagent } from "../tools/task.ts";
import { resumeIsolationWorktree } from "../subagentWorktree.ts";
import { saveSubagentTranscript, loadSubagentTranscript } from "../tools/transcript.ts";
import type { ToolCtx } from "../tools/types.ts";
import { backgroundShells } from "../tools/backgroundShell.ts";
import { sessionMonitors } from "../monitors.ts";
import { insertBeforeQueuedUser, MONITOR_QUEUE_ORIGIN } from "../monitor.ts";
import { formatChannelFrame, formatChannelPreview } from "../channels/format.ts";
import type { ChannelTarget } from "../channels/types.ts";
import { WatchFilesWatcher } from "../watchFilesWatcher.ts";
import { runDriveCheck } from "../driveCheck.ts";
import * as mailboxState from "../mailbox/state.ts";
import { formatIncomingFrame, formatNotice, formatNoticePreview, formatPreview } from "../mailbox/inbound.ts";
import { LoopScheduler, formatLoopStatus } from "../loop.ts";
import type { RewindMode } from "../rewind.ts";
import { DriveManager, formatDriveState } from "../drive.ts";
import { makeDriveJudge } from "../driveJudge.ts";
import { outcomeOf, type LastTurnMeta } from "../turnDiagnostics.ts";
import type { AppSession } from "./sessionStart.ts";

export type QueueOrigin = "user" | "mailbox" | "notice" | "monitor" | "channel";
export interface QueueItem extends QueuedLine {
  origin: QueueOrigin;
  /** mailbox/notice 的来源 session（状态机 turn.from）。 */
  from?: string;
  /** issue #109：通道消息的回写目标；轮末 auto-relay 用。 */
  channelTarget?: ChannelTarget;
  /** 由 `/loop` 注入的拍（issue #25）：需要像用户输入一样在 scrollback 回显一行。 */
  loop?: boolean;
  /**
   * shell 输入模式（issue #30）提交的命令：text 是命令原文（不含 `!`），
   * 由 drain 直接交给 runShellWithTui —— 不再走「整行 startsWith !」那条，避免双重剥前缀。
   */
  shell?: boolean;
  /** #66：本条作为运行中转向时被 UserPromptSubmit 阻断 —— 不再中途尝试，等 drain 作为新一轮。 */
  steerBlocked?: boolean;
  /** #66 补签 1：enqueueUserTurn 排进来的合成消息（/技能名、MCP prompt），不可运行中注入。 */
  synthetic?: true;
}

/**
 * REPL 层可变状态 + 入口函数。createRepl 建好队列 / drain / idle tick，
 * inputLayer 再接上输入源（composer 或 readline）并覆写 promptInput / closeInput / selectDeps。
 * 字段与拆分前 src/index.ts 交互段的 let/const 一一对应（类型照搬）。
 */
export interface ReplState {
  // ---- 输入源（inputLayer 装配）----
  composer: Composer | null;
  titleAnimator: TitleAnimator | null;
  /** `!cmd` 让出终端期间为 true。 */
  externalShellActive: boolean;
  promptInput: () => void;
  closeInput: () => void;
  selectDeps: SelectDeps;
  // ---- 空闲 tick 互斥条件 ----
  selectActive: boolean;
  /** select 期间 Ctrl+C 路由为取消选择（C9）。 */
  selectCancel: (() => void) | undefined;
  questionPending: boolean;
  clipboardUnsupportedNotified: boolean;
  // ---- 队列 / turn 记账 ----
  queue: QueueItem[];
  draining: boolean;
  /** 管道 EOF 时等待当前整批输入处理完毕。 */
  drainDone: Promise<void>;
  turnSeq: number;
  autoTurnChain: number;
  turnStartedAt: number;
  lastTurnMs: number;
  turnActive: boolean;
  drive: DriveManager;
  loopScheduler: LoopScheduler;
  /** #66 运行中转向：队列 → Agent 切点（AgentOptions.pollSteer）。 */
  steer: SteerController;
  // ---- 粘贴 chip / @ 补全 ----
  pasteTextCounter: number;
  pasteImageCounter: number;
  fileIndex: FileIndex;
  fileIndexPreheat: Promise<void>;
  // ---- 入口函数 ----
  submitUserLine: (raw: string, attachments: Attachment[]) => void;
  /** #181：供回合中立即执行的只读斜杠命令复用与 drain 相同的 CommandContext。 */
  makeCommandCtx: () => import("./commandContext.ts").CommandContext;
  shutdown: () => Promise<void>;
  runShellWithTui: (cmd: string) => Promise<void>;
  drain: () => Promise<void>;
  runDrainSafely: () => void;
  runIdleTick: () => void;
  // ---- 状态行上下文占用（500ms 缓存）----
  ctxCacheValue: number;
  ctxCacheAt: number;
  ctxUsage: () => number;
}

/**
 * 队列 / drain / shutdown / idle tick。输入源在 inputLayer 里接上。
 */
export function createRepl(s: AppSession): ReplState {
  let userBoundary: import("../agent/lifecycle.ts").UserTurnState | null = null;
  const {
    cfg,
    ui,
    classifier,
    sess,
    checkpoints,
    rewindLog,
    memoryMode,
    memory,
    mailbox,
    inboundRefs,
    collectInbound,
    promptManager,
    projectRules,
    alwaysOnRules,
    agent,
    restoredJobs,
    syncBackgroundJobs,
    mcpManager
  } = s;
  const previousCwd = makePreviousCwdSlot();
  const replaceProjectRules = (cwd: string, rules: typeof projectRules): void => {
    void cwd;
    projectRules.splice(0, projectRules.length, ...rules);
    const scoped = rules.filter((r) => r.paths.length > 0);
    const always = rules.filter((r) => r.paths.length === 0);
    s.scopedRuleList.splice(0, s.scopedRuleList.length, ...scoped);
    alwaysOnRules.splice(0, alwaysOnRules.length, ...always);
  };
  const repl = {} as ReplState;
  // #85：模型工具 enter_worktree / exit_worktree 与斜杠共用 /cd - 槽、FileIndex、规则与 LSP 重启。
  s.worktreeToolDeps = () => ({
    previousCwd,
    fileIndex: repl.fileIndex,
    replaceRules: replaceProjectRules,
    restartLsp: async (c) => {
      await lspServers.configure(c);
    },
    onStatusLineRefresh: () => s.statusLine?.requestRefresh(),
  });
  // ---- 共享：队列 / drain / 输入源抽象（TTY composer 与 readline 共用）----
  repl.composer = null;
  repl.titleAnimator = null;
  repl.externalShellActive = false;
  repl.promptInput = () => {};
  repl.closeInput = () => {};
  repl.selectDeps = {
    router: { on: ((_k, _fn) => () => {}) as SelectDeps["router"]["on"] },
    isTTY: false,
  };
  // 空闲 tick 的互斥条件（select / 审批问句期间不塞 mailbox 自动 turn）
  repl.selectActive = false;
  repl.selectCancel = undefined;
  repl.questionPending = false;
  repl.clipboardUnsupportedNotified = false;
  // 输入串行化：粘贴多行或快速回车时，readline 的 line 事件会并发触发。
  // 用队列 + 单 worker 保证处理顺序与输出不交错。
  // M1 粘贴增强（PRD §5.4）：queue 元素升级为 QueuedLine（行文本 + 绑定附件）。
  // 跨会话消息（PRD v1.2 §4.4 P2）：合成行带 origin，与用户行共享同一队列。
  repl.queue = [];
  repl.draining = false;
  repl.drainDone = Promise.resolve();
  /** 会话内 turn 序号（状态机审计用）。 */
  repl.turnSeq = 0;
  /** 连续自动 turn 计数（PRD §4.4 链条上限）；用户输入重置。 */
  repl.autoTurnChain = 0;
  repl.turnStartedAt = 0;
  repl.lastTurnMs = 0;
  /** 真正在跑 agent turn（不含斜杠命令/选择菜单）；状态行的时长只认它。 */
  repl.turnActive = false;
  /**
   * 目标驱动自动续跑（issue #24 / #50）。
   *  - 检查命令：用户显式配置（与 hooks 同口径：不经审批、按配置自动跑）；
   *  - 模型判断：只在用户显式 `--judge` 时启用，一次独立小请求，结果标注为「模型判断」。
   */
  repl.drive = new DriveManager({
    runCheck: async (cmd) => {
      try {
        return await runDriveCheck(cmd, cfg);
      } catch (e) {
        return { ok: false, code: null, output: `检查命令执行失败：${(e as Error).message}` };
      }
    },
    enqueue: (prompt) => {
      if (repl.turnActive || repl.queue.length > 0) return false;
      // 与 /loop 同款：注入的拍回显一行，用户要知道自动发了什么。
      repl.queue.push({ text: prompt, attachments: [], origin: "user", loop: true });
      s.composerRef?.setQueueCount(repl.queue.length);
      repl.runDrainSafely();
      return true;
    },
    // issue #50：模型判断 —— 一次独立小请求（与 compactNow 同模式），要求 JSON 输出。
    // issue #51：提示词与解析抽到 driveJudge.ts，交互 `/drive` 与 `-p --drive` 共用同一份。
    evaluate: makeDriveJudge({
      cfg,
      stream: (c, messages, tools, opts) =>
        (agent.injectedStreamFn ?? chatStream)(
          c,
          messages as Parameters<typeof chatStream>[1],
          tools as Parameters<typeof chatStream>[2],
          opts,
        ),
      recordUsage: (usage) => agent.recordUsage(usage),
    }),
    onEnd: (state, action) => {
      if (action === "continue") {
        ui.info(`自动续跑（第 ${state.rounds}/${state.spec.maxRounds} 轮）：条件未达成，已再排一轮`);
      } else if (action === "done") {
        // issue #50：来源决定文案 —— verified 才能说「已验证」，model 只能说「模型判断」。
        if (state.source === "verified") ui.success(state.reason ?? "目标达成（已验证）");
        else ui.success(state.reason ?? "目标达成（模型判断）");
      } else {
        ui.warn(state.reason ?? "自动续跑已暂停");
      }
    },
  });

  /**
   * 定时 / 自节奏循环提示（issue #25）。
   *
   * 丢弃条件用 `turnActive`（turn 正在跑）而不是 `draining`：`draining` 在「正在处理
   * /loop 命令」时也为 true，用它会把启动瞬间的第一拍误丢。命令本身不占 turn，
   * 此时把拍入队后 drain 的 while 会自然接上。
   */
  repl.loopScheduler = new LoopScheduler({
    enqueue: (prompt) => {
      if (repl.turnActive || repl.queue.length > 0) return false;
      repl.queue.push({ text: prompt, attachments: [], origin: "user", loop: true });
      s.composerRef?.setQueueCount(repl.queue.length);
      repl.runDrainSafely();
      return true;
    },
  });
  sessionMonitors.configure({
    isOneshot: () => false,
    isBusy: () => repl.turnActive,
    cfg,
    onInject: (owner, text) => {
      if (owner.kind !== "session") return;
      insertBeforeQueuedUser(repl.queue, { text, attachments: [], origin: MONITOR_QUEUE_ORIGIN });
      s.composerRef?.setQueueCount(repl.queue.length);
      repl.runDrainSafely();
    },
    onUserVisible: (line) => {
      // 不要用 notice()：会触发 #76 空闲 tick。
      if (line.startsWith("已开始监视") || line.startsWith("已取消监视")) ui.success(line);
      else ui.line(line);
    },
  });
  // issue #109：会话通道接线。晚绑定回调写进 s.channelHooks（runtime 在 startSession
  // 已构造好，只是等这里接上队列才 start）—— 消息与跨会话消息同走 repl.queue → drain。
  s.channelHooks ??= {};
  s.channelHooks.inject = (m) => {
    const target: ChannelTarget = {
      channel: m.channel, chatId: m.chatId, senderId: m.senderId,
      messageId: m.messageId, senderLabel: m.senderLabel,
    };
    ui.line(c.dim(formatChannelPreview(m)));
    repl.queue.push({
      text: formatChannelFrame(m), attachments: [], origin: "channel",
      from: `${m.channel}:${m.senderId}`, channelTarget: target,
    });
    s.composerRef?.setQueueCount(repl.queue.length);
    repl.runDrainSafely();
  };
  s.channelHooks.notice = (line) => ui.line(c.dim(line));
  const channelRuntime = s.channelRuntime;
  if (channelRuntime) {
    channelRuntime.start();
    if (channelRuntime.activeKinds().length > 0) {
      ui.info(`会话通道已启用：${channelRuntime.activeKinds().join(", ")}（/channel 查看 · /channel stop <名称> 停用）`);
    }
  }

  // #58：编辑器 AI 注释触发（AI! 改码 / AI? 提问）。仅交互会话接线。
  const watcher = new WatchFilesWatcher({
    cwd: cfg.cwd,
    isBusy: () => repl.turnActive,
    // plan 只读态：不触发新轮、不写盘移除注释（#58 复审 #4）。
    isReadOnly: () => agent.effectiveMode === "plan",
    onNotice: (line) => ui.line(c.dim(line)),
    onTrigger: (prompt) => {
      // 与监视事件同口径：插到排队用户消息前，作为自动轮跑一轮。
      insertBeforeQueuedUser(repl.queue, { text: prompt, attachments: [], origin: "monitor" });
      s.composerRef?.setQueueCount(repl.queue.length);
      repl.runDrainSafely();
    },
  });
  s.watchFiles = watcher;
  if (s.args?.watchFiles) {
    void watcher.start().then(() => {
      ui.success("已开启文件监视（--watch-files）：保存含 AI! / AI? 注释的文件即触发一轮。");
    });
  }
  // #66：只有交互 REPL 接上运行中转向（-p / ACP 不经 createRepl，不接线）。
  repl.steer = new SteerController({
    queue: () => repl.queue,
    // 补签 4：只在 stdin 是 TTY 时注入（每次切点现读，管道 / 非 TTY 每行各自成轮）。
    interactive: () => process.stdin.isTTY === true,
    prepare: (q) => prepareUserLine(s, q.text, q.attachments),
    onQueueChange: () => s.composerRef?.setQueueCount(repl.queue.length),
  });
  agent.opt.pollSteer = repl.steer.poll;
  repl.pasteTextCounter = 0; // chip 编号会话内递增（PRD §3），图片/文本各自独立
  repl.pasteImageCounter = 0;

  // 文件索引：@ 补全的唯一来源。启动预热一次（2 万文件 ~75ms），按键路径只读缓存。
  repl.fileIndex = new FileIndex({ cwd: cfg.cwd, extraRoots: cfg.additionalDirs ?? [] });
  // 不阻塞首帧：composer 先起来，索引在后台刷新（Tab 路径有 in-flight 去重）。
  repl.fileIndexPreheat = process.stdin.isTTY
    ? repl.fileIndex.refresh().catch(() => {
        // 索引失败不影响会话：后续 Tab 会再踢一次刷新
      })
    : Promise.resolve();

  repl.makeCommandCtx = function makeCommandCtx() {
    return {
                agent,
                ui,
                cfg,
                memory,
                classifier,
                meta: sess.meta,
                shutdown: repl.shutdown,
                selectDeps: repl.selectDeps,
                mailbox,
                channels: channelRuntime ? {
                  status: () => channelRuntime.statusLines(),
                  pair: (kind) => channelRuntime.pair(kind),
                  enable: (kind) => channelRuntime.enable(kind),
                  disable: (kind) => channelRuntime.disable(kind),
                  setAllow: (kind, id, allow) => channelRuntime.setAllow(kind, id, allow),
                  setAutoRelay: (on) => channelRuntime.setAutoRelay(on),
                } : undefined,
                checkpoints,
                injectMailbox: (env) => {
                  ui.line(c.dim(formatPreview(env)));
                  repl.queue.push({ text: formatIncomingFrame(env), attachments: [], origin: "mailbox", from: env.from.session });
                },
                onMailboxRekey: () => inboundRefs.clear(),
                // /context 要展示「当前 cfg 下会选哪一档」：探针回写窗口后到下一轮边界之间，
                // lastSelection 还是探针前的旧档，会和同一命令里的 window 行（读 cfg，已是新值）
                // 自相矛盾。currentSelection 只算不写 —— 不碰 messages[0]，提示词何时生效不受影响。
                promptManager,
                persistSession: persist,
                onStatusLineRefresh: () => s.statusLine?.requestRefresh(),
                voiceController: s.voiceController ?? undefined,
                previousCwd,
                fileIndex: repl.fileIndex,
                turnActive: () => repl.turnActive,
                loopRunning: () => repl.loopScheduler.state !== null,
                driveRunning: () => repl.drive.state?.status === "running",
                prepareFork: () => { syncBackgroundJobs(); sess.meta.rewind = rewindLog.serialize(); },
                onFork: () => { s.forkRuntimeState(); repl.ctxCacheAt = 0; },
                replaceRules: replaceProjectRules,
                restartLsp: async (c) => {
                  await lspServers.configure(c);
                },
                promptSelection: () =>
                  promptManager.currentSelection(cfg, { mcpLoaded: agent.mcpLoadedNames() }),
                // issue #17：规则条数与命中原因（/context 展示）。
                rules: () => ({ alwaysOn: alwaysOnRules, loaded: agent.activeRules, total: projectRules.length }),
                // issue #104：已收窄时展示实际发出的可见集；未收窄时仍是 dry-run。
                toolVisibility: () =>
                  promptManager.visibilityForContext(cfg, { mcpLoaded: agent.mcpLoadedNames() }),
                onNameChange: (name) => {
                  s.sessionLabel = name;
                  repl.titleAnimator?.setName(name);
                  // issue #19：名字进了系统提示词身份句，rename 后必须重建，否则模型仍自称旧名。
                  promptManager.setSessionName(name);
                  agent.refreshSystemPrompt();
                  if (name && !/^Neo#[1-9]\d*$/.test(name)) s.statusLine?.requestRefresh();
                },
                // issue #13：/技能名 把合成消息排进队列，由 drain 的 while 在下一轮取出。
                // 不在这里直接 agent.send —— drain 正在跑，重入会打乱 draining 状态机。
                enqueueUserTurn: (text) => {
                  repl.queue.push({ text, attachments: [], origin: "user", synthetic: true });
                  s.composerRef?.setQueueCount(repl.queue.length);
                },
                memoryMode,
                todos: () => sess.meta.todos ?? [],
                mcp: () => mcpManager.statuses(),
                mcpPrompts: () => mcpManager.connectedPrompts(),
                mcpGetPrompt: (server, name, args) => mcpManager.getPrompt(server, name, args),
                mcpSkills: () => mcpManager.connectedSkills(),
                mcpGetSkill: (server, uri) => mcpManager.getSkill(server, uri),
                mcpReadResource: (server, uri) => mcpManager.readResource(server, uri),
                mcpRefresh: () => mcpManager.refreshLists(),
                // issue #25：定时/自节奏循环（仅交互会话；-p 不传 → 命令提示不可用）
                loop: {
                  start: (spec) => repl.loopScheduler.start(spec),
                  stop: () => repl.loopScheduler.stop(),
                  status: (width?: number) => formatLoopStatus(repl.loopScheduler.state, Date.now(), width),
                },
                // issue #24：目标驱动自动续跑（完成条件 = 检查命令 exit 0）
                drive: {
                  start: (spec) => repl.drive.start(spec),
                  stop: () => repl.drive.stop(),
                  status: (width?: number) => formatDriveState(repl.drive.state, width),
                },
                // issue #27：按轮次回滚（代码 / 对话 / 两者）
                rewind: {
                  list: () => rewindLog.list(),
                  apply: (target, mode) => {
                    const r = rewindLog.rewind({
                      target,
                      mode: mode as RewindMode,
                      store: { undoSeqs: (seqs) => checkpoints.undoSeqs(seqs) },
                      conversation: {
                        length: () => agent.messages.length,
                        truncate: (n) => {
                          agent.messages.length = Math.max(1, n); // 永远保住 messages[0] 系统提示
                        },
                      },
                    });
                    sess.meta.rewind = rewindLog.serialize();
                    persist(agent.messages, sess.meta);
                    return r;
                  },
                  // issue #46：用户轮次 → 该轮起点的消息下标（定点 compact 的锚点）。
                  turnStart: (target) => {
                    const turns = rewindLog.list();
                    if (turns.length === 0) return null;
                    const idx = target === "last" ? turns.length - 1 : target;
                    return turns[idx]?.messagesBefore ?? null;
                  },
                },
                // issue #28：后台长驻 shell（列表 / 停止）
                shells: {
                  list: () => backgroundShells.list(),
                  kill: (target) => backgroundShells.kill(target),
                },
                monitors: {
                  start: (opts) => sessionMonitors.start({ command: opts.command, cwd: cfg.cwd, timeoutMs: opts.timeoutMs, description: opts.description }),
                  stop: (target) => sessionMonitors.stop(target),
                  listLines: (width?: number) => sessionMonitors.formatList(width),
                },
                // #58：编辑器 AI 注释触发。
                watchFiles: {
                  start: () => { void watcher.start(); },
                  stop: () => watcher.stop(),
                  status: () => watcher.status(),
                  running: () => watcher.isRunning(),
                },
                // issue #53：轮末后台 wiki 维护（/ingest 单飞判定用）。
                wikiMaintainer: s.wikiMaintainer ?? undefined,
                // issue #16：后台子代理任务（列表 / 取消）
                // issue #45：本进程没有任务时，回落到 resume 载入的只读历史（running 已映射成 interrupted）。
                tasks: {
                  list: () => {
                    const live = s.backgroundTasks?.list() ?? [];
                    return [...restoredJobs, ...live];
                  },
                  cancel: (target) => s.backgroundTasks?.cancel(target) ?? 0,
                  // issue #48：续聊 —— 读回该任务的子代理对话，追加用户消息后继续跑。
                  // 恢复后的任务没有活 Agent，这里重建一个（AbortController 也重新建）。
                  chat: async (id, text) => {
                    const messages = loadSubagentTranscript(sess.meta.id, id);
                    if (!messages || messages.length === 0) {
                      return {
                        ok: false as const,
                        error: `任务 ${id} 没有可续聊的对话记录（可能未落盘或已被清理）。`,
                      };
                    }
                    const ctrl = new AbortController();
                    const ctx: ToolCtx = {
                      cfg,
                      approve: (_tool, detail, signal) => ui.confirm(detail, signal),
                      checkpoint: checkpoints,
                      signal: ctrl.signal,
                    };
                    try {
                      const liveJob = s.backgroundTasks?.rawJobs().find((j) => j.id === id);
                      const agentName = liveJob?.agent ?? restoredJobs.find((j) => j.id === id)?.agent;
                      // #85：续聊挂回该任务自己的隔离树；树没了则警告并在父会话当前目录跑，不新建。
                      const recorded = liveJob?.worktree ?? restoredJobs.find((j) => j.id === id)?.worktree;
                      let notice: string | undefined;
                      let isolationOpts: { isolation?: string; isolationWorktree?: { name: string; path: string } } = {};
                      if (recorded) {
                        const settled = resumeIsolationWorktree(recorded);
                        if (settled.ok) {
                          isolationOpts = { isolation: "worktree", isolationWorktree: { name: settled.name, path: settled.path } };
                        } else {
                          notice = settled.notice;
                        }
                      }
                      const reply = await runSubagent(agent, text, undefined, ctx, undefined, {
                        messages,
                        onMessages: (msgs) => saveSubagentTranscript(sess.meta.id, id, msgs),
                      }, { jobId: id, agentName, ...isolationOpts }, agentName);
                      return { ok: true as const, reply, ...(notice ? { notice } : {}) };
                    } catch (e) {
                      return { ok: false as const, error: `续聊失败：${(e as Error).message}` };
                    }
                  },
                },
    };
  };

  /** 人类输入统一入口（readline 的 line 事件与 composer 的 onSubmit 都走这里）。 */
  repl.submitUserLine = function submitUserLine(raw: string, attachments: Attachment[]): void {
    const line = raw.trim();
    if (!line) return;
    if (/^\/fork(?:\s|$)/i.test(line)) {
      if (!/^\/fork\s*$/i.test(line)) { ui.warn("用法：/fork（不接受名字或 prompt）"); return; }
      const busy = forkBusyReason({ turnActive: repl.turnActive || repl.externalShellActive,
        wikiRunning: s.wikiMaintainer?.running, backgroundTasks: s.backgroundTasks?.list(),
        shells: backgroundShells.list(), loopRunning: repl.loopScheduler.state !== null,
        driveRunning: repl.drive.state?.status === "running",
        ...workflowBusyCounts() });
      if (busy) { ui.warn(`无法分叉：${busy}`); return; }
    }
    // #181：回合进行中的斜杠命令分档
    if (line.startsWith("/") && repl.turnActive) {
      const policy = classifyMidTurnSlash(line);
      if (policy === "interrupt") {
        // 丢掉已排队的后续输入，取消本轮，等 drain 收尾后再执行本命令
        repl.queue.length = 0;
        agent.cancel();
        const bound = bindAttachments(line, attachments);
        repl.queue.push({ text: line, attachments: bound, origin: "user" });
        s.composerRef?.setQueueCount(repl.queue.length);
        repl.runDrainSafely();
        return;
      }
      if (policy === "immediate") {
        void dispatchCommand(line, repl.makeCommandCtx());
        return;
      }
      // defer：落入下方排队，等本轮结束
    }
    const bound = bindAttachments(line, attachments);
    repl.queue.push({ text: line, attachments: bound, origin: "user" });
    s.composerRef?.setQueueCount(repl.queue.length);
    repl.runDrainSafely();
  }

  /** 退出：两类输入源都收敛到 closeInput()。 */
  repl.shutdown = async function shutdown(): Promise<void> {
    s.statusLine?.dispose();
    s.statusLine = null;
    // issue #45：退出前把后台任务表的最新状态同步进 session（任务可能在上一次请求之后才完成）。
    syncBackgroundJobs();
    // #58：关闭文件监视，确保无残留定时器。
    watcher.stop();
    // issue #40：资源清理统一走 cleanupEphemeral（与 -p / 非交互路径同一份清单）。
    s.cleanupEphemeralResources();
    try {
      await memory.flush();
    } catch {
      // 记忆失败不阻止退出
    }
    persist(agent.messages, sess.meta);
    ui.blank();
    ui.line(c.dim("再见。"));
    repl.closeInput();
    process.exit(0);
  }

  /** `!cmd`：TTY 下先让出终端（cooked + 显示光标 + 擦帧），命令跑完再恢复自绘帧。 */
  repl.runShellWithTui = async function runShellWithTui(cmd: string): Promise<void> {
    const command = cmd.trim();
    if (!command) return;
    if (!repl.composer || repl.composer.isSuspended) {
      await runShell(command, cfg, ui, agent.mode);
      return;
    }
    // issue #34：授权（ask 模式下会弹 y/N 确认框）必须在挂起输入框**之前**。
    // 旧顺序是先 suspend 再 runShell，而确认框要靠 composer 渲染 —— 挂起后 composer
    // 既不渲染也不收键，确认框永远不出现，shell 永远不执行（表面像「输入失效」的死锁）。
    const verdict = await authorizeShell(command, ui, agent.mode);
    if (verdict === "plan") {
      ui.warn(`plan 模式禁止执行 shell：${command}`);
      return;
    }
    if (verdict === "deny") {
      ui.info("已拒绝。");
      return;
    }
    repl.externalShellActive = true;
    repl.composer.suspend();
    try {
      await executeShell(command, cfg, ui);
    } finally {
      repl.externalShellActive = false;
      repl.composer.resume();
    }
  }

  repl.drain = async function drain(): Promise<void> {
    if (repl.draining) return;
    repl.draining = true;
    try {
      while (repl.queue.length > 0) {
        const q = repl.queue.shift();
        if (!q) continue;
        try {
          s.composerRef?.setQueueCount(repl.queue.length);
          const line = q.text;
          if (!line) continue;
          const origin = q.origin;
          const channelTarget = q.channelTarget;

          if (origin === "user") {
            // issue #25：循环注入的拍不是用户亲手敲的，必须回显一行，否则用户不知道自动发了什么。
            if (q.loop) ui.line(`${c.accent("❯ ")}${c.text(line)}`);
            // issue #30：输入态 shell 模式提交的命令（原文，无 `!`）直接执行。
            if (q.shell) {
              await repl.runShellWithTui(line);
              continue;
            }
            if (line.startsWith("!")) {
              await repl.runShellWithTui(line.slice(1));
              continue;
            }
            if (line.startsWith("/")) {
              await dispatchCommand(line, repl.makeCommandCtx());
              continue;
            }
            repl.autoTurnChain = 0;
            if (mailbox) {
              try {
                mailboxState.noteHumanInput(mailbox.root, mailbox.sessionId);
              } catch {
                // 状态写入失败不阻塞交互
              }
            }
          } else {
            repl.autoTurnChain++;
          }

          // 合成行（mailbox/notice）文本已经是 frame 后的内容，不经命令分发、不做 chip 还原。
          // 真人行的展开规则与 #66 运行中转向共用（expandUserLine）。
          const resolved =
            origin === "user"
              ? await expandUserLine(s, line, q.attachments)
              : { text: line, images: [] as string[] };
          ui.blank();
          repl.turnStartedAt = Date.now();
          repl.turnActive = true;
          s.composerRef?.setBusy(true);
          let outcome: "ok" | "aborted" | "error" = "ok";
          s.activeTurnFrom = origin === "user" ? null : (q.from ?? null);
          if (mailbox) {
            try {
              mailboxState.beginTurn(mailbox.root, mailbox.sessionId, {
                seq: ++repl.turnSeq,
                source: origin === "user" ? "user" : "mailbox",
                from: origin === "user" ? null : (q.from ?? null),
              });
            } catch {
              // 状态机失败不阻塞 turn
            }
          }
          // issue #27：轮次记账（回到「发这句话之前」的锚点）。begin 必须在 send 之前 ——
          // agent.send 会把 user 消息压进 messages，之后就拿不到精确边界了。
          const rewindPending = rewindLog.beginTurn({
            prompt: resolved.text,
            messagesLength: agent.messages.length,
            checkpointSeqBefore: checkpoints.list(1)[0]?.seq ?? 0,
            // issue #42：只有用户亲自发的轮次才是 /rewind 目标；跨会话 / 通知 / loop·drive 注入记为自动轮
            // （仍要记账，回滚用户轮次时它们的文件检查点也要一起恢复）。
            source: origin === "user" && !q.loop ? "human" : "auto",
          });
          let turnStats: Awaited<ReturnType<typeof agent.send>> | null = null;
          // #64：只有「真人亲手敲的输入」开启新的用户 boundary（UPS 一次、Stop 额度一次）。
          // drive / loop / 技能 / mailbox / notice 这些内部合成轮沿用当前 boundary，
          // 不得重置 Stop 额度，也不得再发一次 UserPromptSubmit。
          const humanInput = origin === "user" && q.loop !== true;
          if (humanInput) {
            userBoundary = agent.beginUserTurn(resolved.text);
          } else {
            if (!userBoundary) {
              userBoundary = agent.beginUserTurn();
              // 无真人发起的合成输入不触发 UPS，也不新发放 Stop 额度。
              userBoundary.result = { blocked: false, reason: "", context: "", continue: false };
              userBoundary.stopContinued = true;
            }
            agent.userTurn = userBoundary;
          }
          repl.steer.beginTurn();
          channelRuntime?.beginTurn();
          let channelReplyText = "";
          try {
            // ESC 回滚语义（PRD §4.11 裁决 A）：人类输入的 turn 保留回滚；
            // 由 mailbox / 状态通知触发的自动 turn 只停不删（否则会连任务消息与已完成结果一起抹掉）。
            // #66：本轮一旦写入过运行中转向，sendTurn 会把回滚关掉（只停不删）。
            turnStats = await agent.send(
              resolved.images.length > 0 ? { text: resolved.text, images: resolved.images } : resolved.text,
              { rollbackOnAbort: origin === "user", classificationInput: line, skipClassification: q.synthetic },
            );
            outcome = outcomeOf(turnStats);
            // issue #109：取本轮最后一段助手正文，供通道轮末自动回写。
            const lastAssistant = [...agent.messages].reverse().find((m) => m.role === "assistant");
            channelReplyText = lastAssistant ? (contentText(lastAssistant.content) ?? "") : "";
            if (turnStats.hadError || turnStats.emptyResponse) {
              ui.error(`本轮未完成：${turnStats.errorMessage ?? "模型未产出正文"}`);
              ui.line(c.dim("  诊断日志：~/.neo/logs/turns/（可用 NEO_LOG_DIR 覆盖）"));
            }
            closeTurnSpacing(ui, agent, cfg, turnStats);
            const last: LastTurnMeta = {
              at: new Date().toISOString(),
              outcome,
              finishReason: turnStats.finishReason,
              errorMessage: turnStats.errorMessage,
              durationMs: turnStats.durationMs,
              promptTokens: turnStats.promptTokens,
              completionTokens: turnStats.completionTokens,
            };
            sess.meta.lastTurn = last;
          } catch (e) {
            outcome = "error";
            ui.error(`未捕获异常: ${(e as Error).message}`);
            sess.meta.lastTurn = {
              at: new Date().toISOString(),
              outcome: "error",
              finishReason: null,
              errorMessage: (e as Error).message,
            };
            // C9：本轮带图且请求失败 → 追加一行软提示（无法可靠区分「服务端拒绝图片」
            // 与其他 4xx，用软提示近似 PRD 要求，不误导为确定结论）
            if (resolved.images.length > 0) ui.line(c.dim("  当前 provider 可能不支持图片输入"));
            if (ui.hasLiveDock) ui.blank();
            if (process.env["NEO_DEBUG"]) console.error(e);
          } finally {
            // 每次持久化前摘除临时上下文，但保留额度对象供同链内部轮复用。
            repl.steer.endTurn();
            agent.endUserTurn();
            repl.turnActive = false;
            s.composerRef?.setBusy(false);
            if (
              outcome !== "error"
              && !turnStats?.aborted
              && !turnStats?.blocked
              && !turnStats?.compactBlocked
              && agent.messages.some((m) => m.role === "assistant")
            ) {
              s.statusLine?.requestRefresh();
            }
            // issue #25：self 节奏循环在「每轮结束」后排下一拍（interval 模式自己在定时器里排）。
            if (turnStats?.blocked || turnStats?.compactBlocked || turnStats?.aborted) repl.loopScheduler.stop();
            else repl.loopScheduler.onTurnEnd();
            sessionMonitors.onTurnEnd();
            // #58：本轮结束后移除已处理的 AI 注释，并看看有没有新注释要触发。
            void watcher.onTurnEnd().catch(() => {});
            // issue #24：目标驱动续跑 —— 每轮结束跑检查命令，未通过则自动再排一轮。
            // issue #50：把最近一轮的工具输出摘要交给 judge（截断并标注，PRD §2.3）。
            // issue #50：只取**本轮**的工具输出（turnStats.toolCalls 条）；0 工具轮给空，避免混入上一轮尾巴。
            const thisTurnToolCalls = turnStats?.toolCalls ?? 0;
            const recentToolOutput =
              thisTurnToolCalls > 0
                ? agent.messages
                    .filter((m) => m.role === "tool")
                    .slice(-thisTurnToolCalls)
                    .map((m) => `tool(${m.name ?? ""}): ${contentText(m.content) ?? ""}`)
                    .join("\n")
                : "";
            const clipped =
              recentToolOutput.length > 2_000
                ? `${recentToolOutput.slice(-2_000)}\n…[已截断，只保留最近 2000 字符]`
                : recentToolOutput;
            if (turnStats?.blocked || turnStats?.compactBlocked || turnStats?.aborted) {
              repl.drive.stop(turnStats.errorMessage ?? "本轮已停止");
            } else void repl.drive
              .onTurnEnd({ toolCalls: turnStats?.toolCalls ?? 0, recentOutput: clipped })
              .catch((e: unknown) => {
                ui.warn(`自动续跑检查失败：${(e as Error).message}`);
              });
            // issue #27：把本轮新产生的检查点归到这一轮，并写回 session meta。
            try {
              const newSeqs = checkpoints
                .list(1_000)
                .filter((e) => e.seq > rewindPending.checkpointSeqBefore)
                .map((e) => e.seq);
              rewindLog.endTurn(rewindPending, newSeqs);
              sess.meta.rewind = rewindLog.serialize();
            } catch {
              /* 轮次记账失败不影响主流程 */
            }
            repl.lastTurnMs = repl.turnStartedAt > 0 ? Date.now() - repl.turnStartedAt : 0;
            s.activeTurnFrom = null;
            // issue #53：轮末按需起一次后台 wiki 维护（fire-and-forget，不阻塞主循环）。
            void s.wikiMaintainer?.onTurnSettled({ aborted: outcome === "aborted", planning: agent.planning }).catch(() => {});
            if (mailbox) {
              try {
                mailboxState.endTurn(mailbox.root, mailbox.sessionId, {
                  outcome,
                  abortSource: outcome === "aborted" ? "human" : outcome === "error" ? "error" : null,
                });
              } catch {
                // 状态机失败不阻塞交互
              }
            }
            // issue #109：通道触发的一轮，轮末把正文回写原聊天（auto_relay 且未被 channel_reply 显式回写）。
            if (channelRuntime && channelTarget && channelReplyText && outcome === "ok") {
              void channelRuntime.relay(channelReplyText, channelTarget).catch(() => {});
            }
          }
          persist(agent.messages, sess.meta);
        } catch (e) {
          // 单条输入失败只丢这一条：命令/工具抛错不能让 draining 永久卡死。
          ui.error(`处理输入失败: ${(e as Error).message}`);
        }
      }
    } finally {
      repl.draining = false;
      s.composerRef?.setQueueCount(repl.queue.length);
      repl.promptInput();
    }
  }

  /** 所有触发点统一走安全包装：drain 异常时复位 draining 并恢复提示符。 */
  repl.runDrainSafely = function runDrainSafely(): void {
    // 后续行由同一轮 while 消费，不能用重入时立即返回的 Promise 覆盖它。
    if (repl.draining) return;
    repl.drainDone = repl.drain().catch((e: unknown) => {
      repl.draining = false;
      ui.error(`队列处理异常: ${(e as Error).message}`);
      repl.promptInput();
    });
  }

  /**
   * P2 空闲 tick（PRD §4.4）：
   *  - 只在 draining=false && queue 空 && !questionPending && !selectActive 时工作；
   *  - inbox 每 1s 检查一次（消息落盘后静坐也能收到）；
   *  - 委派 watchdog 每 cross_session_watchdog_interval_s（默认 120s）检查一次；
   *  - 自动 turn 链超过上限时暂停拉取（用户输入会重置）。
   */
  repl.runIdleTick = (): void => {
    if (!mailbox) return;
    if (repl.draining || repl.queue.length > 0 || repl.selectActive || repl.questionPending) return;
    if (repl.autoTurnChain >= cfg.mailbox.autoTurnLimit) return;

    const now = Date.now();
    const remaining = cfg.mailbox.autoTurnLimit - repl.autoTurnChain;
    if (remaining <= 0) return;
    if (now - s.lastWatchdogAt >= cfg.mailbox.watchdogIntervalS * 1000) {
      s.lastWatchdogAt = now;
      try {
        for (const n of mailbox.watchdog()) {
          if (repl.queue.length >= remaining) break;
          ui.line(c.dim(formatNoticePreview(n)));
          repl.queue.push({ text: formatNotice(n), attachments: [], origin: "notice", from: n.target_id });
        }
      } catch {
        // watchdog 失败不阻塞交互
      }
    }
    if (repl.queue.length === 0) {
      for (const env of collectInbound(remaining)) {
        repl.queue.push({ text: formatIncomingFrame(env), attachments: [], origin: "mailbox", from: env.from.session });
      }
    }
    if (repl.queue.length > 0) repl.runDrainSafely();
  };

  if (mailbox) {
    s.mailboxTick = setInterval(repl.runIdleTick, 1000);
    // 不让 tick 阻止进程退出（Bun 定时器都有 unref）
    (s.mailboxTick as unknown as { unref?: () => void }).unref?.();
  }

  // 状态条每帧都会问 ctx；contextUsage() 会遍历全部 messages + stringify tools，
  // 500ms 节流一次即可（两位有效数字，人眼分辨不出）。
  repl.ctxCacheValue = 0;
  repl.ctxCacheAt = 0;
  repl.ctxUsage = (): number => {
    const now = Date.now();
    if (now - repl.ctxCacheAt >= 500) {
      repl.ctxCacheValue = agent.contextUsage();
      repl.ctxCacheAt = now;
    }
    return repl.ctxCacheValue;
  };

  s.drive = repl.drive;
  s.loopScheduler = repl.loopScheduler;
  bindExitGuardSources({
    tasks: () => s.backgroundTasks?.list() ?? [],
    shells: () => backgroundShells.list(),
    monitors: () => sessionMonitors.list(),
    loopLive: () => repl.loopScheduler.state !== null,
    driveLive: () => repl.drive.state?.status === "running",
  });
  return repl;
}
