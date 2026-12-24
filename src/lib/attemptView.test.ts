import { describe, expect, it } from "vitest";
import type { AttemptSummary } from "./types";
import { describeAttempt, fmtRemaining } from "./attemptView";

function a(over: Partial<AttemptSummary>): AttemptSummary {
  return {
    id: 1, set_id: 1, title: "卷", mode: "exam", status: "in_progress", started_at: "2026-12-24 14:00:00",
    finished_at: null, total_score: 0, max_score: 20, question_count: 20, answered_count: 12, pending_count: 0,
    last_saved_at: "2026-12-24 14:10:00", time_limit: 0, timer_deadline_ms: null, zero_count: 0,
    ...over,
  };
}

describe("describeAttempt", () => {
  it("进行中不限时显示已答、上次题号，并在未知题号时退回通用继续", () => {
    const v = describeAttempt(a({}), { now: 1000, lastNumber: 16 });
    expect(v.phase).toBe("in_progress");
    expect(v.summary).toBe("已答 12/20 · 上次第 16 题 · 不限时");
    expect(v.actionLabel).toBe("继续第 16 题");
    expect(describeAttempt(a({}), { now: 1000 }).actionLabel).toBe("继续练习");
  });

  it("限时摘要从持久化截止值计算剩余与绝对时刻", () => {
    const now = new Date(2026, 11, 24, 14, 20, 0).getTime();
    const deadline = new Date(2026, 11, 24, 14, 30, 0).getTime();
    const v = describeAttempt(a({ timer_deadline_ms: deadline, time_limit: 30 }), { now, lastNumber: 16 });
    expect(v.summary).toContain("剩余 10:00");
    expect(v.summary).toContain("14:30 截止");
    expect(fmtRemaining(deadline - now)).toBe("10:00");
    expect(fmtRemaining(-5)).toBe("00:00");
  });

  it("到点仍未交卷进入等待交卷状态，不再显示可继续作答", () => {
    const now = new Date(2026, 11, 24, 14, 31, 0).getTime();
    const v = describeAttempt(a({ timer_deadline_ms: now - 1000 }), { now, lastNumber: 16 });
    expect(v.phase).toBe("overdue");
    expect(v.summary).toBe("已到时 · 等待交卷");
    expect(v.actionLabel).toBe("核对交卷");
  });

  it("待评显示已确认分与待评题数；完成显示最终分和零分题数", () => {
    const pending = describeAttempt(a({ status: "submitted", pending_count: 2, total_score: 4 }), { now: 1000 });
    expect(pending.phase).toBe("pending");
    expect(pending.summary).toBe("已确认 4/20 分 · 2 题待评");
    expect(pending.actionLabel).toBe("去评分");
    const done = describeAttempt(a({ status: "submitted", total_score: 16, zero_count: 2 }), { now: 1000 });
    expect(done.phase).toBe("done");
    expect(done.summary).toBe("16/20 分 · 2 道零分题");
    expect(done.actionLabel).toBe("看结果");
  });
});
