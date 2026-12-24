// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import {
  clearAttemptLocalState, clearSubmitPending, isSubmitPending, lastAttemptQuestionNumber,
  markSubmitPending, readAttemptPosition, readPendingSubmitIds, writeAttemptPosition,
} from "./attemptPosition";

const attempt = { id: 7, started_at: "2026-12-24 14:00:00" };

describe("按练习保存续做位置", () => {
  beforeEach(() => localStorage.clear());

  it("保存题号、题内相对位置和开始时间签名", () => {
    writeAttemptPosition(attempt, { questionId: 16, questionNumber: 16, ratio: 0.4 });
    expect(readAttemptPosition(7, attempt.started_at)).toMatchObject({ questionId: 16, questionNumber: 16, ratio: 0.4 });
    expect(lastAttemptQuestionNumber(attempt)).toBe(16);
  });

  it("恢复备份或重建后开始时间不同，旧位置不会串到另一份练习", () => {
    writeAttemptPosition(attempt, { questionId: 16, questionNumber: 16, ratio: 0.4 });
    expect(readAttemptPosition(7, "2026-12-25 09:00:00")).toBeNull();
    expect(lastAttemptQuestionNumber({ id: 7, started_at: "2026-12-25 09:00:00" })).toBeNull();
  });

  it("清理单个练习只移除该次位置、标记与待重试提交", () => {
    localStorage.setItem("tokero.exam.marks.7", "[1]");
    localStorage.setItem("tokero.exam.marks.8", "[2]");
    writeAttemptPosition(attempt, { questionId: 16, questionNumber: 16, ratio: 0 });
    markSubmitPending(7);
    markSubmitPending(8);
    expect(isSubmitPending(7)).toBe(true);
    clearAttemptLocalState(7);
    expect(readAttemptPosition(7, attempt.started_at)).toBeNull();
    expect(localStorage.getItem("tokero.exam.marks.7")).toBeNull();
    expect(localStorage.getItem("tokero.exam.marks.8")).toBe("[2]");
    expect(readPendingSubmitIds()).toEqual([8]);
    clearSubmitPending(8);
    expect(readPendingSubmitIds()).toEqual([]);
  });
});
