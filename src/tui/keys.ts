/**
 * tui/keys.ts — raw keypress → 语义动作归一化 + bracketed paste 状态机（v0.3.0 K1）。
 *
 * 纯逻辑，无 IO：输入是 `emitKeypressEvents` 给的对象形状，输出是 composer 可直接消费的
 * KeyAction；粘贴态由调用方先问 `PasteMachine.active` 再决定走 feed 还是 mapKey。
 *
 * M0 实测（docs/v0.3.0-tui-prd[done].md §2 P1、docs/v0.2.4-m0-probes[done].md P3/P4）：
 *  - Ctrl+J(0x0A) 到达时 `{name:"enter", sequence:"\n", ctrl:false}`，Enter(0x0D) 是
 *    `{name:"return", sequence:"\r"}` —— **换行/提交必须看 sequence，不能看 name**。
 *  - UTF-8 `中` 以 `{ch:"中", name:undefined}` 到达，按 name 过滤会把中文整片丢掉。
 *  - Tab 在下游 readline 会字面插入 `\t`；键层只给 tab 动作，绝不产生 insert("\t")。
 *  - bracketed paste 以 `paste-start` / 内容键 / `paste-end` 到达。
 *
 * 纪律：本模块不做任何终端/状态副作用；Ctrl+C 等「信号语义」由调用方兜底（见 PasteMachine）。
 */

export interface RawKey {
  ch?: string;
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
  sequence?: string;
  paste?: boolean;
}

export type KeyAction =
  | { type: "insert"; text: string }
  | { type: "submit" }
  | { type: "newline" }
  | { type: "backspace" }
  | { type: "delete" }
  | { type: "left" }
  | { type: "right" }
  | { type: "up" }
  | { type: "down" }
  | { type: "home" }
  | { type: "end" }
  | { type: "word-left" }
  | { type: "word-right" }
  | { type: "kill-end" }
  | { type: "kill-start" }
  | { type: "kill-word" }
  // issue #79：按词删除（与 Ctrl+W 的「删到上一空白」区分）
  | { type: "kill-word-alnum" }
  | { type: "kill-word-right" }
  // issue #79：kill ring 与撤销
  | { type: "yank" }
  | { type: "yank-pop" }
  | { type: "undo" }
  // issue #79：Shift+Tab / Alt+M 循环权限模式
  | { type: "cycle-mode" }
  // issue #79：Ctrl+X 和弦前缀（Ctrl+X Ctrl+S = 立即发送排队）
  | { type: "ctrl-x" }
  | { type: "tab" }
  | { type: "escape" }
  | { type: "escape-escape" }
  | { type: "ctrl-c" }
  | { type: "ctrl-d" }
  | { type: "ctrl-o" }
  | { type: "ctrl-f" }
  | { type: "ctrl-v" }
  | { type: "ctrl-g" }
  | { type: "ctrl-r" }
  | { type: "ctrl-s" }
  | { type: "page-up" }
  | { type: "page-down" }
  | { type: "paste-start" }
  | { type: "paste-end" }
  // issue #97：F8 语音听写切换（禁用时首按仅开启不录音；录音与转写由 voice controller 负责）
  | { type: "voice-toggle" }
  // #140：Alt+P 暂停/继续工作流。只在页脚这一下真能做动作时才由 composer 消费。
  | { type: "workflow-key" };

/** 控制字符（含 Tab / LF / CR / DEL）；粘贴区间之外一律不可插入。 */
const CONTROL = /[\x00-\x1f\x7f]/;

/**
 * 可插入文本判定。
 *
 * 只认 `ch`（**不看 name**：UTF-8 字符的 name 可能是 undefined）；
 * ctrl/meta 组合、控制字符返回 null。空格与 UTF-8 原样保留，多字符块（IME/粘贴块）整体返回。
 */
export function insertableText(k: RawKey): string | null {
  if (k.ctrl || k.meta) return null;
  const ch = k.ch;
  if (typeof ch !== "string" || ch.length === 0) return null;
  if (CONTROL.test(ch)) return null;
  return ch;
}

/** 单键归一化。返回 null 表示本键无输入层语义（调用方可忽略）。 */
export function mapKey(k: RawKey): KeyAction | null {
  // 1) Ctrl+J：M0 实测 sequence 是 "\n"（name 仍是 "enter"）——必须最先判。
  if (k.sequence === "\n") return { type: "newline" };

  // 1.1) issue #97：F8 语音听写。F8 的 CSI 序列是 \x1b[19~；
  //      注意 \x1bOQ 是 F2（O 前缀只覆盖 F1–F4），绝不能当成 F8（Boris 评审项 3）。
  if (k.name === "f8" || k.sequence === "\x1b[19~") {
    return { type: "voice-toggle" };
  }

  // 1.5) 连按两下 Esc：PTY / readline 会把两个 ESC 字节合并成一个 keypress
  //      （name=escape、meta=true、sequence="\x1b\x1b"）。issue #47 用它开 rewind 菜单；
  //      必须早于下面按 name=escape 的判定，否则会被当成单 Esc。
  if (k.sequence === "\x1b\x1b") return { type: "escape-escape" };

  // 1.6) issue #79：Ctrl+_ 撤销。终端对它的编码不统一 ——
  //      US(0x1F) 有时带 name="_"、有时带 name="-" + shift、有时 name 直接缺失，
  //      所以先按 sequence 兜底，再按 name 判（放在 Enter/修饰键分支之前，避免被吞）。
  if (k.sequence === "\x1f") return { type: "undo" };
  if (k.ctrl && (k.name === "_" || (k.name === "-" && k.shift === true))) return { type: "undo" };

  // 2) 换行组合键：Shift+Enter（Kitty 协议）/ Ctrl+Enter / Alt+Enter。
  //    必须在 sequence "\r" 的提交判定之前 —— 否则它们会被当成提交。
  const enterName = k.name === "return" || k.name === "enter";
  if (enterName && k.shift === true) return { type: "newline" };
  if (enterName && (k.ctrl === true || k.meta === true)) return { type: "newline" };

  // 3) Enter(0x0D) = 提交（无修饰）。
  if (k.sequence === "\r" && !k.ctrl && !k.meta && k.shift !== true) return { type: "submit" };
  if (k.name === "return" && !k.ctrl && !k.meta && !k.shift) return { type: "submit" };

  // 4) 保守：name=enter 但 sequence 不是 "\n"（\n 已在上面拦下）也按提交。
  if (k.name === "enter" && !k.ctrl && !k.meta && k.shift !== true) return { type: "submit" };

  // 4.5) issue #79：Shift+Tab（CSI Z）循环权限模式。必须早于下面通用的 tab 判定，
  //      否则 Shift+Tab 会被当成普通 Tab 去补全。
  if (k.name === "tab" && (k.shift === true || k.sequence === "\x1b[Z")) return { type: "cycle-mode" };

  // 4.6) issue #79：按词删除。Ctrl+Backspace / Alt+Backspace / Alt+Delete 都是
  //      「删掉光标前一个字母数字词」，必须早于通用 backspace/delete 判定。
  if (k.name === "backspace" && (k.ctrl === true || k.meta === true)) return { type: "kill-word-alnum" };
  if (k.name === "delete" && k.meta === true) return { type: "kill-word-alnum" };

  // 5) Ctrl 组合键（信号语义由调用方兜底，这里只做编辑器语义）。
  if (k.ctrl) {
    switch (k.name) {
      case "o": return { type: "ctrl-o" };
      case "f": return { type: "ctrl-f" };
      case "c": return { type: "ctrl-c" };
      case "d": return { type: "ctrl-d" };
      case "v": return { type: "ctrl-v" };
      // issue #62：Ctrl+G 调起外部编辑器撰写提示词（与 Ctrl+V 贴图同级的独立动作）。
      case "g": return { type: "ctrl-g" };
      // issue #74：Ctrl+R 历史反向检索、Ctrl+S 草稿暂存（raw mode 下由 keypress 到达，
      // 不依赖终端流控；XOFF 语义在 raw mode 里不生效）。
      case "r": return { type: "ctrl-r" };
      case "s": return { type: "ctrl-s" };
      // issue #79：Ctrl+X 是和弦前缀（Ctrl+X Ctrl+S = 立即发送排队）。
      case "x": return { type: "ctrl-x" };
      // issue #79：kill ring / 撤销。
      case "y": return { type: "yank" };
      case "j": return { type: "newline" };
      case "a": return { type: "home" };
      case "e": return { type: "end" };
      case "k": return { type: "kill-end" };
      case "u": return { type: "kill-start" };
      case "w": return { type: "kill-word" };
      // issue #79：Ctrl+P / Ctrl+N 作为 ↑ / ↓ 别名（多行时先在框内移动，到首/末行再翻历史）。
      case "p": return { type: "up" };
      case "n": return { type: "down" };
      case "left": return { type: "word-left" };
      case "right": return { type: "word-right" };
      default: break;
    }
  }

  // 6) Alt/⌥ 组合键：←/→ 按词移动；B/F/D 是 emacs 同款按词移动/删除；Y 循环 kill ring；
  //    M 循环权限模式（与 Shift+Tab 同义）。
  //    #140：Alt+P（meta && name==="p"）是工作流暂停/继续。Ctrl+P 已在上面回到 ↑，不要改。
  if (k.meta) {
    switch (k.name) {
      case "left": return { type: "word-left" };
      case "right": return { type: "word-right" };
      case "b": return { type: "word-left" };
      case "f": return { type: "word-right" };
      case "d": return { type: "kill-word-right" };
      case "y": return { type: "yank-pop" };
      case "m": return { type: "cycle-mode" };
      case "p": return { type: "workflow-key" };
      default: break;
    }
  }

  // 7) 无修饰（或未识别的修饰组合）的命名键。
  switch (k.name) {
    case "tab": return { type: "tab" };
    case "escape": return { type: "escape" };
    case "up": return { type: "up" };
    case "down": return { type: "down" };
    case "left": return { type: "left" };
    case "right": return { type: "right" };
    case "home": return { type: "home" };
    case "end": return { type: "end" };
    case "delete": return { type: "delete" };
    case "backspace": return { type: "backspace" };
    case "pageup": return { type: "page-up" };
    case "pagedown": return { type: "page-down" };
    case "paste-start": return { type: "paste-start" };
    case "paste-end": return { type: "paste-end" };
    default: break;
  }

  // 8) 其余可打印字符（含 name=undefined 的 UTF-8）。
  const text = insertableText(k);
  return text === null ? null : { type: "insert", text };
}

/**
 * bracketed paste 状态机（纯判定）。
 *
 * 调用方约定：`active` 为真时把按键交给 `feed`，为假时走 `mapKey`。
 * 粘贴区间内**任何内容都按字面文本收**，只把 `\r` / `\r\n` 归一成 `\n`：
 *  - `mapKey` 的「Ctrl+J=换行 / Enter=提交」在这里**不生效**（否则粘贴文本会被拆成提交）；
 *  - 遇到 Ctrl+C 返回 `"ignore"` 且**不结束粘贴**、也不产生 ctrl-c —— 中止语义由调用方
 *    先查 `active` 后自行处理（M0 结论：粘贴期间信号键不能下发给编辑器）；
 *  - `paste-end` 结束；粘贴区间内再遇到 `paste-start`（异常嵌套）按 ignore 处理。
 */
export class PasteMachine {
  private isActive = false;

  get active(): boolean {
    return this.isActive;
  }

  start(): void {
    this.isActive = true;
  }

  reset(): void {
    this.isActive = false;
  }

  feed(k: RawKey): { kind: "text"; text: string } | { kind: "end" } | { kind: "ignore" } {
    if (!this.isActive) return { kind: "ignore" };
    if (k.name === "paste-end") {
      this.isActive = false;
      return { kind: "end" };
    }
    if (k.name === "paste-start") return { kind: "ignore" };
    // Ctrl+C 等修饰键：不产生文本、不结束粘贴，由调用方兜底。
    if (k.ctrl || k.meta) return { kind: "ignore" };

    const raw = k.ch ?? k.sequence;
    if (typeof raw !== "string" || raw.length === 0) return { kind: "ignore" };

    // \r\n 先整体归一，避免一次粘贴里的 CRLF 变成两个换行。
    const text = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    return { kind: "text", text };
  }
}
