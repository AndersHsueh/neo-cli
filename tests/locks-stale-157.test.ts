/**
 * issue #157：withLock 识别残留写锁（staleMs，默认 120_000，与捕获路径一致）。
 *
 *  - 正例：10 分钟前的残留锁能取到（删除后取锁成功）；
 *  - 反例：刚建的活锁在超时内仍然抛「等待锁超时」，不误删；
 *  - 后台 wiki 维护 worker 的写锁 stale 阈值显式等于默认值。
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DEFAULT_LOCK_STALE_MS, withLock } from "../src/memory/locks.ts";
import { MemoryError } from "../src/memory/types.ts";
import { WIKI_WORKER_LOCK_STALE_MS } from "../src/memory/wikiMaintainer.ts";

const SANDBOX = mkdtempSync(join(tmpdir(), "neo-lock157-"));
afterAll(() => rmSync(SANDBOX, { recursive: true, force: true }));

describe("#157 withLock 残留锁自愈", () => {
  test("#157 L1 10 分钟前的残留锁：识别为 stale，删除后取锁成功并在结束后释放", async () => {
    const lockDir = join(SANDBOX, "stale", ".write.lock");
    mkdirSync(lockDir, { recursive: true });
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(lockDir, old, old);
    const out = await withLock(lockDir, () => "ok", { timeoutMs: 200 });
    expect(out).toBe("ok");
    expect(existsSync(lockDir)).toBe(false);
  });

  test("#157 L2 刚建的活锁：超时内仍抛「等待锁超时」，且不误删活锁", async () => {
    const lockDir = join(SANDBOX, "live", ".write.lock");
    mkdirSync(lockDir, { recursive: true });
    let ran = false;
    const err = await withLock(lockDir, () => {
      ran = true;
      return "never";
    }, { timeoutMs: 200 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MemoryError);
    expect((err as MemoryError).code).toBe("raw_concurrent_modify");
    expect((err as Error).message).toContain("等待锁超时");
    expect(ran).toBe(false);
    expect(existsSync(lockDir)).toBe(true);
    rmSync(lockDir, { recursive: true, force: true });
  });

  test("#157 L3 staleMs 默认 120_000（与 CaptureEngine 一致）；worker 写锁显式带同一阈值", () => {
    expect(DEFAULT_LOCK_STALE_MS).toBe(120_000);
    expect(WIKI_WORKER_LOCK_STALE_MS).toBe(DEFAULT_LOCK_STALE_MS);
  });

  test("#157 L4 显式 staleMs 更小时按显式值判定（3 秒前的锁在 staleMs=1000 下可取）", async () => {
    const lockDir = join(SANDBOX, "custom", ".write.lock");
    mkdirSync(lockDir, { recursive: true });
    const t = new Date(Date.now() - 3_000);
    utimesSync(lockDir, t, t);
    expect(await withLock(lockDir, () => "ok", { timeoutMs: 200, staleMs: 1_000 })).toBe("ok");
  });
});
