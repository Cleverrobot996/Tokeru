import { describe, expect, it } from "vitest";
import { answerState, isPendingAnswer, isWrongForMistakes } from "./attemptState";
import { localDay, recentLocalRange } from "./labels";

const q = (patch: Record<string, any>) => ({
  answer_raw: "",
  is_correct: null,
  graded_by: null,
  ...patch,
});

describe("answerState", () => {
  it("把空白主观题算未答，而不是待评", () => {
    expect(answerState(q({ graded_by: "pending" })).key).toBe("unanswered");
    expect(answerState(q({ graded_by: "unanswered" })).label).toBe("未答");
    expect(isPendingAnswer(q({ graded_by: "pending", answer_raw: "  " }))).toBe(false);
  });

  it("已作答未评分是待评，部分得分不再显示为未答或错误", () => {
    expect(answerState(q({ answer_raw: "作答", graded_by: "pending" }))).toMatchObject({ key: "pending", label: "待评" });
    expect(answerState(q({ answer_raw: "作答", is_correct: -1, graded_by: "self", score: 1 }))).toMatchObject({ key: "partial", label: "部分得分" });
  });

  it("区分满分、自动判错与自评零分", () => {
    expect(answerState(q({ answer_raw: "A", is_correct: 1, graded_by: "auto" })).label).toBe("满分");
    expect(answerState(q({ answer_raw: "B", is_correct: 0, graded_by: "wrong" })).label).toBe("已评零分");
    expect(answerState(q({ answer_raw: "作答", is_correct: 0, graded_by: "self" })).label).toBe("已评零分");
  });

  it("待评与部分得分不自动算错题", () => {
    expect(isWrongForMistakes(q({ answer_raw: "作答", is_correct: 0, graded_by: "wrong" }))).toBe(true);
    expect(isWrongForMistakes(q({ answer_raw: "作答", is_correct: -1, graded_by: "self" }))).toBe(false);
    expect(isWrongForMistakes(q({ answer_raw: "作答", is_correct: null, graded_by: "pending" }))).toBe(false);
    expect(isWrongForMistakes(q({ answer_raw: "", is_correct: 0, graded_by: "wrong" }))).toBe(false);
  });
});

describe("localDay", () => {
  it("使用本地日历分量而不是 UTC 日期", () => {
    expect(localDay(new Date(2026, 11, 16, 0, 30))).toBe("2026-12-16");
    expect(localDay(new Date(2026, 0, 1, 0, 0))).toBe("2026-01-01");
  });

  it("近 7 天区间包含今天并向前数 6 个本地日", () => {
    const range = recentLocalRange(7);
    expect(range.to).toBe(localDay());
    const [y, m, d] = range.from.split("-").map(Number);
    const start = new Date(y, m - 1, d);
    const diff = Math.round((new Date(new Date().getFullYear(), new Date().getMonth(), new Date().getDate()).getTime() - start.getTime()) / 86400000);
    expect(diff).toBe(6);
  });
});
