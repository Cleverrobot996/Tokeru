import type { AttemptQuestion } from "./types";

export type AnswerTone = "ok" | "bad" | "warn" | "default";
export type AnswerStateKey = "unanswered" | "pending" | "full" | "partial" | "zero";

export interface AnswerState {
  key: AnswerStateKey;
  label: string;
  tone: AnswerTone;
}

type StateSource = Pick<AttemptQuestion, "answer_raw" | "is_correct" | "graded_by">;

/** 结果页、筛选、统计与题卡共用同一套状态判断，避免空白主观题被算成待评、部分得分被显示成未答。 */
export function answerState(q: StateSource): AnswerState {
  if (!(q.answer_raw ?? "").trim()) return { key: "unanswered", label: "未答", tone: "default" };
  if (q.graded_by === "pending" || q.is_correct == null) return { key: "pending", label: "待评", tone: "warn" };
  if (q.is_correct < 0) return { key: "partial", label: "部分得分", tone: "warn" };
  if (q.is_correct === 1) return { key: "full", label: "满分", tone: "ok" };
  return { key: "zero", label: q.graded_by === "auto" || q.graded_by === "wrong" ? "错误" : "已评零分", tone: "bad" };
}

export function isPendingAnswer(q: StateSource): boolean {
  return answerState(q).key === "pending";
}

/** 只有已作答且已被判为 0 分的题才自动算错题；待评、部分得分与未答不自动收录。 */
export function isWrongForMistakes(q: StateSource): boolean {
  const raw = (q.answer_raw ?? "").trim();
  return Boolean(raw) && q.is_correct === 0;
}
