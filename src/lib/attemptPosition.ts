import type { AttemptSummary } from "./types";

/** 按练习 ID 保存续做位置；附带开始时间签名，避免备份恢复或重建后同一编号串到另一份练习。 */
export interface AttemptPosition {
  questionId: number;
  questionNumber: number;
  /** 相对当前题目卡片高度的锚点；0 为题目顶部，1 为题目底部。 */
  ratio: number;
  startedAt: string;
}

const POSITION_PREFIX = "tokero.exam.position.";
const MARKS_PREFIX = "tokero.exam.marks.";
const PENDING_SUBMIT_KEY = "tokero.pending-submit";

function storage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function clampRatio(v: number): number {
  return Number.isFinite(v) ? Math.min(1.25, Math.max(-1.25, v)) : 0;
}

export function readAttemptPosition(attemptId: number, startedAt: string): AttemptPosition | null {
  try {
    const raw = storage()?.getItem(POSITION_PREFIX + attemptId);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AttemptPosition>;
    if (typeof parsed.startedAt !== "string" || parsed.startedAt !== startedAt) return null;
    if (typeof parsed.questionId !== "number" || !Number.isFinite(parsed.questionId)) return null;
    return {
      questionId: parsed.questionId,
      questionNumber: typeof parsed.questionNumber === "number" && Number.isFinite(parsed.questionNumber) ? parsed.questionNumber : 0,
      ratio: clampRatio(Number(parsed.ratio)),
      startedAt: parsed.startedAt,
    };
  } catch {
    return null;
  }
}

export function writeAttemptPosition(
  attempt: Pick<AttemptSummary, "id" | "started_at">,
  position: Omit<AttemptPosition, "startedAt">,
): void {
  try {
    storage()?.setItem(
      POSITION_PREFIX + attempt.id,
      JSON.stringify({ ...position, ratio: clampRatio(position.ratio), startedAt: attempt.started_at }),
    );
  } catch {
    /* 无法写入本地存储时只影响续做位置，不影响作答保存。 */
  }
}

/** 给首页/题库/记录共用摘要使用的最近题号。 */
export function lastAttemptQuestionNumber(a: Pick<AttemptSummary, "id" | "started_at">): number | null {
  const saved = readAttemptPosition(a.id, a.started_at);
  return saved && saved.questionNumber > 0 ? saved.questionNumber : null;
}

export function clearAttemptLocalState(attemptId?: number): void {
  const s = storage();
  if (!s) return;
  try {
    if (attemptId != null) {
      s.removeItem(POSITION_PREFIX + attemptId);
      s.removeItem(MARKS_PREFIX + attemptId);
      const ids = readPendingSubmitIds().filter((id) => id !== attemptId);
      if (ids.length) s.setItem(PENDING_SUBMIT_KEY, JSON.stringify(ids));
      else s.removeItem(PENDING_SUBMIT_KEY);
      return;
    }
    const keys: string[] = [];
    for (let i = 0; i < s.length; i += 1) {
      const key = s.key(i);
      if (key && (key.startsWith(POSITION_PREFIX) || key.startsWith(MARKS_PREFIX))) keys.push(key);
    }
    for (const key of keys) s.removeItem(key);
    s.removeItem(PENDING_SUBMIT_KEY);
  } catch {
    /* 存储不可用时无需处理。 */
  }
}

export function readPendingSubmitIds(): number[] {
  try {
    const raw = storage()?.getItem(PENDING_SUBMIT_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is number => typeof x === "number" && Number.isFinite(x)) : [];
  } catch {
    return [];
  }
}

export function isSubmitPending(attemptId: number): boolean {
  return readPendingSubmitIds().includes(attemptId);
}

export function markSubmitPending(attemptId: number): void {
  const s = storage();
  if (!s) return;
  try {
    const ids = readPendingSubmitIds();
    if (!ids.includes(attemptId)) s.setItem(PENDING_SUBMIT_KEY, JSON.stringify([...ids, attemptId]));
  } catch {
    /* 忽略存储失败 */
  }
}

export function clearSubmitPending(attemptId: number): void {
  const s = storage();
  if (!s) return;
  try {
    const ids = readPendingSubmitIds().filter((id) => id !== attemptId);
    if (ids.length) s.setItem(PENDING_SUBMIT_KEY, JSON.stringify(ids));
    else s.removeItem(PENDING_SUBMIT_KEY);
  } catch {
    /* 忽略存储失败 */
  }
}
