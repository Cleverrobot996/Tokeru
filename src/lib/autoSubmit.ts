/** 到点自动交卷的重试节奏：首次失败后自动退避重试，直到提交成功或页面卸载。 */
export const AUTO_SUBMIT_RETRY_MS = [3000, 5000, 10000, 15000] as const;

export type AutoSubmitPhase = "waiting" | "submitting" | "done";

export interface AutoSubmitProgress {
  phase: AutoSubmitPhase;
  /** 已经失败的自动交卷次数；0 表示尚未失败，成功后保持成功时的次数。 */
  failures: number;
  /** waiting 时距离下一次尝试的毫秒数；提交中/已成功时为空。 */
  retryInMs: number | null;
}

export function autoSubmitRetryDelay(failures: number): number {
  const index = Math.min(Math.max(failures - 1, 0), AUTO_SUBMIT_RETRY_MS.length - 1);
  return AUTO_SUBMIT_RETRY_MS[index];
}

/**
 * 启动一个不会因一次失败就停下的自动提交循环。
 * run 返回 true 表示已成功交卷，循环终止；返回 false 或抛错都会按退避节奏继续重试。
 * 返回清理函数：页面卸载或更换倒计时后必须调用，取消尚未触发的定时器并忽略在途回包。
 */
export function startAutoSubmitLoop({
  run,
  onProgress,
  initialDelayMs = 0,
}: {
  run: () => Promise<boolean>;
  onProgress?: (progress: AutoSubmitProgress) => void;
  initialDelayMs?: number;
}): () => void {
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let failures = 0;
  const tick = async () => {
    if (cancelled) return;
    timer = null;
    onProgress?.({ phase: "submitting", failures, retryInMs: null });
    let ok = false;
    try {
      ok = await run();
    } catch {
      ok = false;
    }
    if (cancelled) return;
    if (ok) {
      onProgress?.({ phase: "done", failures, retryInMs: null });
      return;
    }
    failures += 1;
    const retryInMs = autoSubmitRetryDelay(failures);
    onProgress?.({ phase: "waiting", failures, retryInMs });
    timer = setTimeout(() => { void tick(); }, retryInMs);
  };
  onProgress?.({ phase: "waiting", failures: 0, retryInMs: initialDelayMs });
  timer = setTimeout(() => { void tick(); }, initialDelayMs);
  return () => {
    cancelled = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
}
