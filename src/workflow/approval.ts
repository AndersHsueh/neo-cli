/**
 * 审批串行队列（issue #129，暂停见 #133）。
 *
 * 工作流子代理、主会话工具确认、已保存命令的确认都进这一条队列，
 * 同一时间只调用一次 confirm。还没轮到的不调用 confirm。
 * 交互会话里后来的 ask 由 Composer 等到当前模态结束再弹（#142），
 * 不要在这条队列外面再包一层。
 * stop / 脚本失败之后，该 run 尚未弹出的项直接返回 false，不再弹 [y/N]。
 * 一次 No 只结束这一次 request，不表示整次 run 停止。
 *
 * 暂停（#133）：该 run 还没调用 confirm 的项先按住。已经在 confirm 里的那次走完。
 * 主会话自己的确认不带 run 前缀，不被按住，所以暂停时主会话仍能应答。
 */

type Confirm = (question: string, signal?: AbortSignal) => Promise<boolean>;

interface PendingApproval {
  agentId: string;
  question: string;
  signal: AbortSignal | undefined;
  confirm: Confirm;
  resolve: (value: boolean) => void;
  reject: (reason: unknown) => void;
}

export class SerialApprovalQueue {
  private dropped = new Set<string>();
  /** 暂停中的 run。这些 run 还没弹出的审批先不调用 confirm。 */
  private held = new Set<string>();
  private pending: PendingApproval[] = [];
  private pumping = false;

  dropRun(runId: string): void {
    this.dropped.add(`${runId}/`);
    this.held.delete(runId);
    this.kick();
  }

  hold(runId: string): void {
    this.held.add(runId);
  }

  release(runId: string): void {
    if (!this.held.delete(runId)) return;
    this.kick();
  }

  request(agentId: string, question: string, signal: AbortSignal | undefined, confirm: Confirm): Promise<boolean> {
    return new Promise((resolve, reject) => {
      this.pending.push({ agentId, question, signal, confirm, resolve, reject });
      this.kick();
    });
  }

  private kick(): void {
    if (this.pumping) return;
    this.pumping = true;
    void this.drain();
  }

  private async drain(): Promise<void> {
    try {
      for (;;) {
        const idx = this.nextIndex();
        if (idx < 0) return;
        const item = this.pending.splice(idx, 1)[0];
        if (!item) return;
        if (this.isDropped(item.agentId) || item.signal?.aborted) {
          item.resolve(false);
          continue;
        }
        try {
          const answer = await item.confirm(item.question, item.signal);
          item.resolve(answer);
        } catch (e) {
          if (item.signal?.aborted || (e as Error)?.name === "AbortError") item.resolve(false);
          else item.reject(e);
        }
      }
    } finally {
      this.pumping = false;
      if (this.nextIndex() >= 0) this.kick();
    }
  }

  /** 已丢掉或已中止的先清掉。暂停中的工作流审批先跳过，主会话确认仍可弹出。 */
  private nextIndex(): number {
    for (let i = 0; i < this.pending.length; i++) {
      const item = this.pending[i]!;
      if (this.isDropped(item.agentId) || item.signal?.aborted) return i;
    }
    for (let i = 0; i < this.pending.length; i++) {
      const item = this.pending[i]!;
      if (!this.isHeld(item.agentId)) return i;
    }
    return -1;
  }

  private isDropped(agentId: string): boolean {
    for (const prefix of this.dropped) {
      if (agentId.startsWith(prefix)) return true;
    }
    return false;
  }

  private isHeld(agentId: string): boolean {
    const slash = agentId.indexOf("/");
    if (slash <= 0) return false;
    return this.held.has(agentId.slice(0, slash));
  }
}
