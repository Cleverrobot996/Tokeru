import { useEffect, useState } from "react";
import type { AttemptSummary } from "./types";

export type AttemptPhase = "in_progress" | "overdue" | "pending" | "done";

export interface AttemptView {
  phase: AttemptPhase;
  /** 首页、题库、记录共用的状态名称。 */
  phaseLabel: string;
  tone: "accent" | "warn" | "ok" | "default";
  /** 同一条练习在各处使用的摘要。 */
  summary: string;
  /** 当前最应该执行的下一步。 */
  actionLabel: string;
  /** 进行中草稿的题数、开始时间等用于多份草稿区分。 */
  meta: string;
}

export function fmtNumber(v: number): string {
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

/** 将毫秒差格式化为 mm:ss 或 h:mm:ss；到点后返回 00:00。 */
export function fmtRemaining(ms: number): string {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? h + ":" + mm + ":" + ss : mm + ":" + ss;
}

/** 截止时刻按本地钟点显示；跨天时带上日期，避免误读为今天。 */
export function formatDeadline(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const n = new Date(now);
  const pad = (v: number) => String(v).padStart(2, "0");
  const hm = pad(d.getHours()) + ":" + pad(d.getMinutes());
  if (d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()) {
    return hm;
  }
  return (d.getMonth() + 1) + "月" + d.getDate() + "日 " + hm;
}

/**
 * 由后端摘要、本地续做位置和当前时间派生出同一条练习的唯一展示口径。
 * - 倒计时已到但记录仍在进行中：先回到锁定页核对提交状态；
 * - 限时进行中：显示剩余时间与绝对截止时刻；
 * - 已交卷但有待评：显示已确认得分与待评题数，不冒充最终分数；
 * - 全部评完：显示最终得分与零分题数。
 */
export function describeAttempt(
  a: AttemptSummary,
  options: { now?: number; lastNumber?: number | null; submitPending?: boolean } = {},
): AttemptView {
  const now = options.now ?? Date.now();
  const meta = a.question_count + " 题 · 开始于 " + a.started_at.slice(5, 16);
  if (a.status === "in_progress") {
    const deadline = a.timer_deadline_ms;
    if (deadline != null && deadline <= now) {
      return {
        phase: "overdue",
        phaseLabel: "已到时",
        tone: "warn",
        summary: "已到时 · 等待交卷",
        actionLabel: "核对交卷",
        meta,
      };
    }
    if (deadline != null) {
      const next = options.lastNumber ? "上次第 " + options.lastNumber + " 题 · " : "";
      return {
        phase: "in_progress",
        phaseLabel: "进行中",
        tone: "accent",
        summary: next + "剩余 " + fmtRemaining(deadline - now) + " · " + formatDeadline(deadline, now) + " 截止",
        actionLabel: options.lastNumber ? "继续第 " + options.lastNumber + " 题" : "继续练习",
        meta,
      };
    }
    const next = options.lastNumber ? " · 上次第 " + options.lastNumber + " 题" : "";
    return {
      phase: "in_progress",
      phaseLabel: "进行中",
      tone: "accent",
      summary: "已答 " + a.answered_count + "/" + a.question_count + next + " · 不限时",
      actionLabel: options.lastNumber ? "继续第 " + options.lastNumber + " 题" : "继续练习",
      meta,
    };
  }
  if (a.pending_count > 0) {
    return {
      phase: "pending",
      phaseLabel: "待评分",
      tone: "warn",
      summary: "已确认 " + fmtNumber(a.total_score) + "/" + fmtNumber(a.max_score) + " 分 · " + a.pending_count + " 题待评",
      actionLabel: "去评分",
      meta,
    };
  }
  return {
    phase: "done",
    phaseLabel: "已完成",
    tone: "ok",
    summary: fmtNumber(a.total_score) + "/" + fmtNumber(a.max_score) + " 分 · " + (a.zero_count ?? 0) + " 道零分题",
    actionLabel: "看结果",
    meta,
  };
}
/** 让限时摘要与截止时刻在页面停留期间保持最新。 */
export function useNowMs(intervalMs = 10_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}
