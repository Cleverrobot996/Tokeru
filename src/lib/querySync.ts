import type { QueryClient } from "@tanstack/react-query";

/**
 * 让首页、记录、题库和结果缓存同时看到同一次练习的最新状态。
 * 记录类查询即使当前未挂载也重新拉取，避免「交卷后立即返回仍看见草稿」。
 */
export async function syncAttemptQueries(qc: QueryClient, attemptId?: number): Promise<void> {
  const jobs: Promise<unknown>[] = [
    qc.invalidateQueries({ queryKey: ["records"], refetchType: "all" }),
    qc.invalidateQueries({ queryKey: ["sets"], refetchType: "active" }),
  ];
  if (attemptId != null) {
    jobs.push(qc.invalidateQueries({ queryKey: ["attempt", attemptId], refetchType: "all" }));
  }
  await Promise.all(jobs);
}

/** 保存进度后只把记录类缓存标脏；离开该页时再统一等待刷新完成。 */
export function markRecordQueriesStale(qc: QueryClient): void {
  void qc.invalidateQueries({ queryKey: ["records"], refetchType: "none" });
}
