import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTO_SUBMIT_RETRY_MS, autoSubmitRetryDelay, startAutoSubmitLoop, type AutoSubmitProgress } from "./autoSubmit";

describe("到点自动交卷重试", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("首次到期提交失败后自动退避重试，服务恢复后交卷成功且不再重复提交", async () => {
    let calls = 0;
    const progress: AutoSubmitProgress[] = [];
    const stop = startAutoSubmitLoop({
      run: async () => {
        calls += 1;
        return calls >= 3;
      },
      onProgress: (p) => progress.push({ ...p }),
    });
    expect(progress[0]).toEqual({ phase: "waiting", failures: 0, retryInMs: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    expect(progress.at(-1)).toEqual({ phase: "waiting", failures: 1, retryInMs: AUTO_SUBMIT_RETRY_MS[0] });
    await vi.advanceTimersByTimeAsync(AUTO_SUBMIT_RETRY_MS[0] - 1);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2);
    expect(progress.at(-1)).toEqual({ phase: "waiting", failures: 2, retryInMs: AUTO_SUBMIT_RETRY_MS[1] });
    await vi.advanceTimersByTimeAsync(AUTO_SUBMIT_RETRY_MS[1]);
    expect(calls).toBe(3);
    expect(progress.at(-1)).toEqual({ phase: "done", failures: 2, retryInMs: null });
    await vi.advanceTimersByTimeAsync(120000);
    expect(calls).toBe(3);
    stop();
  });

  it("提交抛错也视为失败并继续重试，等待时间有上限", async () => {
    let calls = 0;
    const progress: AutoSubmitProgress[] = [];
    const stop = startAutoSubmitLoop({
      run: async () => {
        calls += 1;
        if (calls === 1) throw new Error("磁盘暂时不可写");
        return true;
      },
      onProgress: (p) => progress.push({ ...p }),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    expect(progress.at(-1)).toMatchObject({ phase: "waiting", failures: 1 });
    await vi.advanceTimersByTimeAsync(AUTO_SUBMIT_RETRY_MS[0]);
    expect(calls).toBe(2);
    expect(progress.at(-1)).toMatchObject({ phase: "done", failures: 1 });
    expect(autoSubmitRetryDelay(1)).toBe(AUTO_SUBMIT_RETRY_MS[0]);
    expect(autoSubmitRetryDelay(2)).toBe(AUTO_SUBMIT_RETRY_MS[1]);
    expect(autoSubmitRetryDelay(999)).toBe(AUTO_SUBMIT_RETRY_MS[AUTO_SUBMIT_RETRY_MS.length - 1]);
    stop();
  });

  it("页面离开时取消等待中的重试，在途回包也不改变状态", async () => {
    let calls = 0;
    const holder: { release: ((ok: boolean) => void) | null } = { release: null };
    const progress: AutoSubmitProgress[] = [];
    const stop = startAutoSubmitLoop({
      run: () => {
        calls += 1;
        return new Promise<boolean>((resolve) => { holder.release = resolve; });
      },
      onProgress: (p) => progress.push({ ...p }),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    stop();
    holder.release?.(false);
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(60000);
    expect(calls).toBe(1);
    expect(progress.some((p) => p.phase === "waiting" && p.failures > 0)).toBe(false);
  });
});
