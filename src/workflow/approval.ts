/**
 * 工作流子代理的审批串行队列（issue #129）。
 *
 * Composer.ask 在已有 askState 时直接返回空串，Console.confirm 把空串当拒绝。
 * 这里保证同一时间只调用一次 confirm；还没轮到的不调用 confirm。
 * stop 之后尚未弹出的项直接返回 false，不再弹 [y/N]。
 */

type Confirm = (question: string, signal?: AbortSignal) => Promise<boolean>;

export class SerialApprovalQueue {
  private tail: Promise<void> = Promise.resolve();
  /** 以 `wf-N/` 为前缀丢掉该 run 尚未弹出的审批。 */
  private dropped = new Set<string>();

  dropRun(runId: string): void {
    this.dropped.add(`${runId}/`);
  }

  request(agentId: string, question: string, signal: AbortSignal | undefined, confirm: Confirm): Promise<boolean> {
    const run = this.tail.then(async () => {
      if (this.isDropped(agentId) || signal?.aborted) return false;
      try {
        return await confirm(question, signal);
      } catch (e) {
        if (signal?.aborted || (e as Error)?.name === "AbortError") return false;
        throw e;
      }
    });
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private isDropped(agentId: string): boolean {
    for (const prefix of this.dropped) {
      if (agentId.startsWith(prefix)) return true;
    }
    return false;
  }
}
