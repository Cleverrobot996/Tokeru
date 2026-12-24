import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, CheckCircle2, RotateCcw, Save, Sparkles, Undo2, XCircle } from "lucide-react";
import { toast } from "sonner";
import { api } from "../lib/api";
import type { AppSettings, AttemptDetail, AttemptQuestion, AttemptSummary, GradeAttemptResult, Mistake } from "../lib/types";
import { Button, Chip, Markdown, Modal } from "../components/ui";
import StartPracticeDialog from "../components/StartPracticeDialog";
import { answerText, qtypeLabel } from "../lib/labels";
import { answerState } from "../lib/attemptState";
import { syncAttemptQueries } from "../lib/querySync";
import { richInlineHtml, richStemHtml, richTextHtml } from "../lib/richText";

export type ResultFilter = "all" | "zero" | "partial" | "pending" | "unanswered" | "full";

const FILTERS: ResultFilter[] = ["all", "zero", "partial", "pending", "unanswered", "full"];

export const RESULT_FILTER_LABELS: Record<ResultFilter, string> = {
  all: "全部",
  zero: "已评零分",
  partial: "部分得分",
  pending: "待评",
  unanswered: "未答",
  full: "满分",
};

type StateSource = Pick<AttemptQuestion, "answer_raw" | "is_correct" | "graded_by">;

/** 旧链接的 filter=wrong 归入「已评零分」，无效参数回退到全部。 */
export function normalizeResultFilter(raw: string | null | undefined): ResultFilter {
  if (raw === "wrong") return "zero";
  if (raw && (FILTERS as string[]).includes(raw)) return raw as ResultFilter;
  return "all";
}

export function countResultStates(questions: StateSource[]): Record<ResultFilter, number> {
  const counts: Record<ResultFilter, number> = { all: 0, zero: 0, partial: 0, pending: 0, unanswered: 0, full: 0 };
  for (const q of questions) {
    counts[answerState(q).key] += 1;
    counts.all += 1;
  }
  return counts;
}

/** 从异常里取出可读文字：后端命令拒绝时通常直接抛出字符串。 */
export function errorText(e: unknown): string {
  if (e instanceof Error) return e.message || String(e);
  if (typeof e === "string") return e;
  if (e && typeof e === "object" && "message" in e && typeof (e as { message?: unknown }).message === "string") {
    return (e as { message: string }).message;
  }
  try {
    const s = JSON.stringify(e);
    if (s && s !== "{}") return s;
  } catch {
    /* 忽略无法序列化的值 */
  }
  return String(e);
}

/** 与后端 ensure_ready 对齐：需要服务地址（或 provider）和模型，才展示批量 AI 按钮。 */
export function isAiConfigured(settings: Pick<AppSettings, "provider" | "base_url" | "model"> | null | undefined): boolean {
  if (!settings) return false;
  const endpoint = (settings.provider ?? "").trim() || (settings.base_url ?? "").trim();
  return Boolean(endpoint && (settings.model ?? "").trim());
}

/** 与后端 ai_grade_attempt 的筛题条件保持一致，失败时也能逐题展示受影响的题目。 */
export function aiGradeTargets(questions: AttemptQuestion[], onlyPending: boolean): AttemptQuestion[] {
  return questions.filter((aq) => {
    const raw = (aq.answer_raw ?? "").trim();
    if (!raw) return false;
    const subjective = ["short_answer", "writing", "dictation"].includes(aq.qtype);
    const pending = aq.graded_by === "pending" || aq.is_correct == null;
    return onlyPending ? pending && (subjective || aq.graded_by === "pending") : subjective || pending;
  });
}

/** 当前显示顺序里，刚评完的题之后的下一个待评；已是最后一道则回到前面尚未评的题，没有剩余时返回 null。 */
export function nextPendingAfter<T extends StateSource & { id: number }>(questions: T[], gradedId: number): T | null {
  const pending = questions.filter((x) => answerState(x).key === "pending" && x.id !== gradedId);
  if (!pending.length) return null;
  const index = questions.findIndex((x) => x.id === gradedId);
  const next = questions.slice(index + 1).find((x) => answerState(x).key === "pending");
  return next ?? pending[0];
}

export function draftMeta(d: Pick<AttemptSummary, "question_count" | "started_at" | "answered_count">): string {
  const started = (d.started_at ?? "").replace("T", " ").slice(0, 16);
  return `${d.question_count} 题 · 已答 ${d.answered_count} 题 · 开始于 ${started}`;
}

type GradeResult = { ok: true; score: number } | { ok: false; error: string };

const RESULT_PAGE_CSS = `
.result-page .stat-btn { font: inherit; color: inherit; text-align: left; cursor: pointer; border: 1px solid transparent; transition: border-color .15s var(--ease), background .15s var(--ease); }
.result-page .stat-btn:hover:not(:disabled) { border-color: var(--line-strong); }
.result-page .stat-btn[data-on="true"] { border-color: var(--accent); background: var(--surface); }
.result-page .stat-btn:disabled { opacity: .42; cursor: not-allowed; }
.result-page .stat-btn:focus-visible, .result-page button.num:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.result-page .seg button:disabled { opacity: .42; cursor: not-allowed; }
.result-page button.num { padding: 0; font-family: inherit; cursor: pointer; }
.result-page .q-head { flex-wrap: wrap; }
.result-page .result-card:focus { outline: 2px solid var(--accent); outline-offset: 2px; }
.result-grade-notice { display: flex; align-items: center; gap: 6px; margin: -8px 0 14px; color: var(--ok); font-size: 12.5px; font-weight: 650; }
.result-grade-error { color: var(--bad); margin: -2px 0 10px; line-height: 1.6; }
`;

const STATS: { key: Exclude<ResultFilter, "all">; color?: string }[] = [
  { key: "full", color: "var(--ok)" },
  { key: "zero", color: "var(--bad)" },
  { key: "partial", color: "var(--warn)" },
  { key: "pending", color: "var(--warn)" },
  { key: "unanswered" },
];

function focusCardElement(el: HTMLElement) {
  if (typeof el.scrollIntoView === "function") el.scrollIntoView({ behavior: "smooth", block: "center" });
  el.focus({ preventScroll: true });
}

export default function ResultPage() {
  const { attemptId } = useParams();
  const id = Number(attemptId);
  const nav = useNavigate();
  const loc = useLocation();
  const [params] = useSearchParams();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["attempt", id], queryFn: () => api.getAttempt(id) });
  // 复练清单始终查询：本题即使不是复习模式，也要区分「本次已登记」与「已经在复练清单」。
  const mistakesQ = useQuery({ queryKey: ["mistakes"], queryFn: api.listMistakes });
  const settingsQ = useQuery({ queryKey: ["settings"], queryFn: api.getSettings });
  const [filter, setFilter] = useState<ResultFilter>(() => normalizeResultFilter(params.get("filter")));
  const filterRef = useRef(filter);
  filterRef.current = filter;
  const [returnFilter, setReturnFilter] = useState<ResultFilter | null>(null);
  const [pendingFocus, setPendingFocus] = useState<{ id: number; seq: number } | null>(null);
  const focusSeq = useRef(0);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [saving, setSaving] = useState(false);
  const [grading, setGrading] = useState(false);
  const [gradeReport, setGradeReport] = useState<GradeAttemptResult | null>(null);
  const [gradeError, setGradeError] = useState<{ message: string; targets: { id: number; label: string }[] } | null>(null);
  const [gradeNotice, setGradeNotice] = useState("");
  const [againOpen, setAgainOpen] = useState(false);
  const [againBusy, setAgainBusy] = useState(false);
  const [drafts, setDrafts] = useState<AttemptSummary[]>([]);
  const [draftOpen, setDraftOpen] = useState(false);
  const [localCollected, setLocalCollected] = useState<{ attemptId: number; ids: number[] }>(() => ({ attemptId: id, ids: [] }));
  const draftNoteId = useId();

  const groups = useMemo(() => {
    if (!q.data) return [];
    return q.data.sections
      .map((s) => ({ section: s, questions: q.data!.questions.filter((x) => x.section_id === s.id) }))
      .filter((g) => g.questions.length > 0);
  }, [q.data]);
  const orderedQuestions = useMemo(() => groups.flatMap((g) => g.questions), [groups]);
  const pendingList = useMemo(() => orderedQuestions.filter((x) => answerState(x).key === "pending"), [orderedQuestions]);
  const counts = useMemo<Record<ResultFilter, number>>(
    () => countResultStates(q.data?.questions ?? []),
    [q.data],
  );
  const registeredIds = useMemo(() => new Set(q.data?.registered_mistake_ids ?? []), [q.data]);
  const collectedThisAttempt = useMemo(() => {
    const set = new Set<number>(registeredIds);
    if (localCollected.attemptId === id) for (const questionId of localCollected.ids) set.add(questionId);
    return set;
  }, [registeredIds, localCollected, id]);
  const mistakeByQuestion = useMemo(() => {
    const map = new Map<number, Mistake>();
    for (const m of mistakesQ.data ?? []) map.set(m.question_id, m);
    return map;
  }, [mistakesQ.data]);
  const mistakesQuestionIds = useMemo(
    () => new Set((mistakesQ.data ?? []).map((m) => m.question_id)),
    [mistakesQ.data],
  );

  useEffect(() => {
    if (!pendingFocus) return;
    const el = document.getElementById(`rq-${pendingFocus.id}`);
    if (!el) return;
    setPendingFocus(null);
    focusCardElement(el);
  }, [pendingFocus, filter, q.data]);

  useEffect(() => {
    if (!q.data || q.isFetching) return;
    if (filter !== "all" && counts[filter] === 0) {
      filterRef.current = "all";
      setFilter("all");
    }
    if (returnFilter && counts[returnFilter] === 0) setReturnFilter(null);
  }, [filter, returnFilter, counts, q.data, q.isFetching]);

  if (q.isLoading) return <main className="page"><div className="empty">载入结果…</div></main>;
  if (!q.data) return <main className="page"><div className="empty">结果不存在。</div></main>;

  const a = q.data;
  const stateOf = (x: AttemptQuestion) => answerState(x).key;
  const wrong = a.questions.filter((x) => stateOf(x) === "zero");
  const uncollectedWrong = wrong.filter((x) => !collectedThisAttempt.has(x.id));
  const partial = a.questions.filter((x) => stateOf(x) === "partial");
  const unanswered = a.questions.filter((x) => stateOf(x) === "unanswered");
  const pending = a.questions.filter((x) => stateOf(x) === "pending");
  const right = a.questions.filter((x) => stateOf(x) === "full");
  const confirmed = a.questions.reduce((sum, x) => (stateOf(x) === "pending" ? sum : sum + (x.score ?? 0)), 0);
  const pendingPotential = pending.reduce((sum, x) => sum + x.points, 0);
  const regradable = a.questions.filter((x) => ["short_answer", "writing", "dictation"].includes(x.qtype) && Boolean(x.answer_raw?.trim()));
  const aiConfigState = settingsQ.data ? isAiConfigured(settingsQ.data) : undefined;
  const aiConfigured = aiConfigState === true;
  const primaryPending = pending.length > 0;
  const visible = (list: AttemptQuestion[]) => list.filter((x) => filter === "all" || stateOf(x) === filter);

  function labelForNumber(n: number): string {
    const matches = a.questions.filter((x) => x.number === n);
    if (!matches.length) return `第 ${n} 题`;
    return matches.map((x) => x.label || `第 ${x.number} 题`).join(" / ");
  }

  const entryFrom = (loc.state as { from?: unknown } | null)?.from;
  const backTo = typeof entryFrom === "string" && entryFrom.startsWith("/") ? entryFrom : "/records";
  const backLabel = backTo === "/" ? "返回首页" : backTo.startsWith("/records") ? "返回练习记录" : backTo.startsWith("/bank") ? "返回题库" : "返回";
  function back() {
    nav(backTo, { replace: true });
  }

  function toggle(qid: number) {
    setPicked((prev) => {
      const n = new Set(prev);
      if (n.has(qid)) n.delete(qid);
      else n.add(qid);
      return n;
    });
  }

  function chooseFilter(next: ResultFilter) {
    if (next !== "all" && counts[next] === 0) return;
    filterRef.current = next;
    setFilter(next);
    setReturnFilter(null);
  }

  function restoreFilter() {
    if (!returnFilter) return;
    const target = returnFilter;
    filterRef.current = target;
    setFilter(target);
    setReturnFilter(null);
  }

  /** 总览定位：已渲染直接滚动并聚焦；未渲染则先切到全部，等渲染后由 effect 定位。 */
  function revealQuestion(questionId: number) {
    const existing = document.getElementById(`rq-${questionId}`);
    if (existing) {
      focusCardElement(existing);
      return;
    }
    const current = filterRef.current;
    if (current !== "all") setReturnFilter(current);
    filterRef.current = "all";
    setFilter("all");
    focusSeq.current += 1;
    setPendingFocus({ id: questionId, seq: focusSeq.current });
  }

  function focusPending() {
    const first = pendingList[0];
    setReturnFilter(null);
    filterRef.current = "pending";
    setFilter("pending");
    if (!first) return;
    focusSeq.current += 1;
    setPendingFocus({ id: first.id, seq: focusSeq.current });
  }

  function rememberCollected(ids: number[]) {
    if (!ids.length) return;
    setLocalCollected((prev) => {
      const base = prev.attemptId === id ? prev.ids : [];
      return { attemptId: id, ids: Array.from(new Set([...base, ...ids])) };
    });
    qc.setQueryData<AttemptDetail>(["attempt", id], (old) => {
      if (!old) return old;
      return {
        ...old,
        registered_mistake_ids: Array.from(new Set([...(old.registered_mistake_ids ?? []), ...ids])),
      };
    });
  }

  async function collect() {
    if (!picked.size || saving) return;
    const ids = Array.from(picked);
    setSaving(true);
    try {
      await api.collectMistakes(ids, "manual");
      toast.success(`已加入复练清单：${ids.length} 题`);
      setPicked(new Set());
      await qc.invalidateQueries({ queryKey: ["mistakes"] });
    } catch (e) {
      toast.error(`加入失败：${errorText(e)}`);
    } finally {
      setSaving(false);
    }
  }

  async function collectAllWrong() {
    const ids = uncollectedWrong.map((x) => x.id);
    if (!ids.length || saving) return;
    setSaving(true);
    try {
      await api.collectMistakes(ids, "result", id);
      rememberCollected(ids);
      toast.success(`已收录本次错题：${ids.length} 题`);
      await qc.invalidateQueries({ queryKey: ["mistakes"] });
    } catch (e) {
      toast.error(`收录失败：${errorText(e)}`);
    } finally {
      setSaving(false);
    }
  }

  async function master(mistakeId: number) {
    try {
      await api.setMistakeStatus(mistakeId, "mastered");
      await qc.invalidateQueries({ queryKey: ["mistakes"] });
      toast.success("已标为已掌握");
    } catch (e) {
      toast.error("更新失败：" + errorText(e));
    }
  }

  async function runAiGrade(onlyPending: boolean) {
    if (grading) return;
    const targets = aiGradeTargets(a.questions, onlyPending);
    setGrading(true);
    setGradeReport(null);
    setGradeError(null);
    setGradeNotice("");
    let r: GradeAttemptResult;
    try {
      r = await api.aiGradeAttempt(id, onlyPending);
    } catch (e) {
      const message = errorText(e);
      setGradeError({ message, targets: targets.map((x) => ({ id: x.id, label: x.label })) });
      toast.error(`AI 判卷失败：${message}`);
      setGrading(false);
      return;
    }
    setGradeReport(r);
    const skipped = r.skipped?.length ?? 0;
    const missing = r.missing?.length ?? 0;
    const parts: string[] = [];
    if (r.graded) parts.push(`AI 已判 ${r.graded} 题`);
    if (missing) parts.push(`${missing} 题未返回`);
    if (skipped) parts.push(`跳过 ${skipped} 题，保留现有评分`);
    if (parts.length) {
      if (r.graded) toast.success(parts.join("；"));
      else toast.warning(parts.join("；"));
    } else {
      toast.message("没有需要判的主观题。");
    }
    try {
      const fresh = await api.getAttempt(id);
      qc.setQueryData(["attempt", id], fresh);
    } catch {
      /* 下面的 invalidate 会继续尝试刷新 */
    }
    try {
      await syncAttemptQueries(qc, id);
    } catch {
      /* 本次成绩已写入，缓存刷新失败不影响反馈区 */
    }
    setGrading(false);
  }

  function aiGrade() {
    return runAiGrade(true);
  }

  function aiRegrade() {
    const count = regradable.length;
    const ok = window.confirm(`用 AI 重新评定 ${count} 道已作答的主观题？这会覆盖这 ${count} 道题原有的自评或 AI 评分；重判期间你新改的评分会自动保留。`);
    if (!ok) return;
    void runAiGrade(false);
  }

  async function grade(questionId: number, score: number): Promise<GradeResult> {
    setGradeNotice("");
    const gradingQuestion = orderedQuestions.find((x) => x.id === questionId);
    const wasPending = Boolean(gradingQuestion && stateOf(gradingQuestion) === "pending");
    const nextPending = wasPending ? nextPendingAfter(orderedQuestions, questionId) : null;
    try {
      await api.selfGrade(id, questionId, score);
    } catch (e) {
      const msg = errorText(e);
      toast.error("评分失败：" + msg);
      return { ok: false, error: msg };
    }
    let fresh: AttemptDetail | null = null;
    try {
      fresh = await api.getAttempt(id);
      qc.setQueryData(["attempt", id], fresh);
    } catch {
      /* 刷新失败时仍由 invalidate 重新拉取；已保存的分数不会回滚 */
    }
    try {
      await syncAttemptQueries(qc, id);
    } catch {
      /* 忽略缓存刷新错误，成功结果仍会给用户明确提示 */
    }
    const label = gradingQuestion?.label ?? `第 ${questionId} 题`;
    const fallbackTotal =
      a.questions.reduce((sum, x) => (x.id === questionId || stateOf(x) === "pending" ? sum : sum + (x.score ?? 0)), 0) + score;
    const totalScore = fresh?.total_score ?? fallbackTotal;
    const maxScore = fresh?.max_score ?? a.max_score;
    if (wasPending && nextPending) {
      const text = `第 ${label} 题已评 ${score} 分，下一道待评：${nextPending.label}`;
      setGradeNotice(text);
      toast.success(text);
      revealQuestion(nextPending.id);
    } else if (wasPending) {
      const text = `待评已全部完成，最新总分 ${totalScore.toFixed(1)} / ${maxScore} 分`;
      setGradeNotice(text);
      toast.success(text);
    } else {
      const text = `第 ${label} 题评分已更新为 ${score} 分`;
      setGradeNotice(text);
      toast.success(text);
    }
    return { ok: true, score };
  }

  async function again() {
    if (againBusy) return;
    if (a.set_id != null && a.mode === "exam" && a.set) {
      const setId = a.set_id;
      setAgainBusy(true);
      try {
        const list = await api.listDrafts({ setId, mode: "exam" });
        if (list.length > 0) {
          setDrafts(list);
          setDraftOpen(true);
        } else {
          setAgainOpen(true);
        }
      } catch (e) {
        toast.error("查看未完成练习失败：" + errorText(e));
      } finally {
        setAgainBusy(false);
      }
      return;
    }
    setAgainBusy(true);
    try {
      const payload = a.set_id && a.mode === "exam"
        ? { setId: a.set_id, mode: "exam" }
        : { questionIds: a.questions.map((x) => x.id), mode: a.mode, title: a.title };
      const next = await api.createAttempt(payload);
      nav("/exam/" + next, { state: { from: loc.pathname + loc.search } });
    } catch (e) {
      toast.error("新建练习失败：" + errorText(e));
      setAgainBusy(false);
    }
  }

  function continueDraft(draftId: number) {
    setDraftOpen(false);
    setDrafts([]);
    nav("/exam/" + draftId, { state: { from: loc.pathname + loc.search } });
  }

  function startNewFromDrafts() {
    setDraftOpen(false);
    setDrafts([]);
    setAgainOpen(true);
  }

  return (
    <main className="page result-page">
      <style>{RESULT_PAGE_CSS}</style>
      <Button variant="ghost" size="sm" style={{ paddingLeft: 0, marginBottom: 8 }} onClick={back}>
        <ArrowLeft size={15} /> {backLabel}
      </Button>

      <div className="page-head">
        <div>
          <h1>练习结果</h1>
          <div className="sub">{a.title} · {a.finished_at ? `交卷 ${a.finished_at}` : "进行中"} · 共 {counts.all} 题</div>
        </div>
        <div className="acts">
          {primaryPending ? (
            <>
              <Button variant="primary" onClick={focusPending}>完成评分 {pending.length}</Button>
              {aiConfigured ? (
                <Button onClick={aiGrade} disabled={grading}>
                  <Sparkles size={15} /> {grading ? "AI 判卷中…" : `AI 判卷 ${pending.length}`}
                </Button>
              ) : null}
              <Button variant="ghost" onClick={again} disabled={againBusy}><RotateCcw size={15} /> 再做一次</Button>
            </>
          ) : (
            <>
              {wrong.length > 0 ? (
                uncollectedWrong.length > 0 ? (
                  <Button variant="primary" onClick={() => void collectAllWrong()} disabled={saving}>
                    <Save size={15} /> {saving ? "收录中…" : `收录本次错题 ${uncollectedWrong.length}`}
                  </Button>
                ) : (
                  <Button variant="primary" disabled>
                    <CheckCircle2 size={15} /> 本次错题已登记
                  </Button>
                )
              ) : (
                <Button variant="primary" onClick={again} disabled={againBusy}><RotateCcw size={15} /> 再做一次</Button>
              )}
              {aiConfigured && regradable.length ? (
                <Button onClick={aiRegrade} disabled={grading} title="覆盖已有的自评或 AI 评分；重判期间新提交的自评会保留">
                  <Sparkles size={15} /> {grading ? "AI 重判中…" : `AI 重判 ${regradable.length}`}
                </Button>
              ) : null}
              {wrong.length > 0 ? (
                <Button variant="ghost" onClick={again} disabled={againBusy}><RotateCcw size={15} /> 再做一次</Button>
              ) : null}
            </>
          )}
        </div>
      </div>

      <div className="result-hero">
        <div>
          <div className="score-wrap">
            {primaryPending ? <span className="score-label">已确认</span> : null}
            <span className="score-big">{(primaryPending ? confirmed : a.total_score).toFixed(1)}</span>
            <span className="score-max">/ {a.max_score} 分</span>
          </div>
          {primaryPending ? (
            <div className="result-pending-note">还有 {pending.length} 题待评，最多加 {pendingPotential} 分</div>
          ) : null}
        </div>
        <div className="stat-row" style={{ marginTop: 0 }} role="group" aria-label="结果统计与筛选">
          {STATS.map((s) => {
            const count = counts[s.key];
            const active = filter === s.key;
            return (
              <button
                key={s.key}
                type="button"
                className="stat stat-btn"
                data-on={active ? "true" : "false"}
                aria-pressed={active}
                disabled={count === 0}
                onClick={() => chooseFilter(s.key)}
                title={`筛选${RESULT_FILTER_LABELS[s.key]}`}
              >
                <b style={s.color ? { color: s.color } : undefined}>{count}</b>
                <span>{RESULT_FILTER_LABELS[s.key]}</span>
              </button>
            );
          })}
        </div>
      </div>

      {gradeNotice ? (
        <div className="result-grade-notice" role="status" aria-live="polite">
          <CheckCircle2 size={15} /> <span>{gradeNotice}</span>
        </div>
      ) : null}

      {gradeReport || gradeError ? (
        <section
          className="panel panel-pad"
          aria-label="AI 判卷反馈"
          style={{ marginBottom: 14, borderColor: gradeError ? "var(--bad)" : "var(--warn)" }}
        >
          <div className="panel-head" style={{ marginBottom: 6 }}>
            <div>
              <div className="panel-title">{gradeError ? "AI 判卷失败" : "AI 判卷反馈"}</div>
              {gradeReport ? (
                <div className="panel-sub">
                  AI 已判 {gradeReport.graded} 题 · 当前总分 {gradeReport.total_score} / {gradeReport.max_score} 分
                  {gradeReport.missing.length ? ` · 未返回 ${gradeReport.missing.length} 题` : ""}
                  {gradeReport.skipped.length ? ` · 跳过 ${gradeReport.skipped.length} 题` : ""}
                </div>
              ) : null}
            </div>
          </div>
          {gradeError ? (
            <div role="alert" className="small" style={{ display: "grid", gap: 4 }}>
              <div style={{ color: "var(--bad)", fontWeight: 650 }}>本次判卷没有完成：{gradeError.message}</div>
              {gradeError.targets.map((t) => (
                <div key={t.id}><b>{t.label}</b> · 未完成，未写入评分</div>
              ))}
            </div>
          ) : null}
          {gradeReport?.missing?.length ? (
            <div className="small" style={{ display: "grid", gap: 4, marginTop: gradeError ? 8 : 0 }}>
              <div style={{ fontWeight: 650 }}>未返回评分（{gradeReport.missing.length} 题）</div>
              {gradeReport.missing.map((n) => (
                <div key={`missing-${n}`}><b>{labelForNumber(n)}</b> · 未返回评分，保留原状态，可重试</div>
              ))}
            </div>
          ) : null}
          {gradeReport?.skipped?.length ? (
            <div className="small" style={{ display: "grid", gap: 4, marginTop: 8 }}>
              <div style={{ fontWeight: 650 }}>跳过（{gradeReport.skipped.length} 题，保留现有评分）</div>
              {gradeReport.skipped.map((item) => (
                <div key={`skipped-${item.question_id}`}>
                  <b>{item.label || `第 ${item.number} 题`}</b> · {item.reason}
                </div>
              ))}
            </div>
          ) : null}
          {gradeReport?.items?.length ? (
            <details className="small" style={{ marginTop: 8 }}>
              <summary>已判 {gradeReport.items.length} 题明细</summary>
              <div style={{ display: "grid", gap: 4, marginTop: 4 }}>
                {gradeReport.items.map((item) => (
                  <div key={`graded-${item.question_id}`}>
                    <b>{item.label || `第 ${item.number} 题`}</b> · {item.score} / {item.max_score} 分
                    {item.comment ? ` · ${item.comment}` : ""}
                  </div>
                ))}
              </div>
            </details>
          ) : null}
          {gradeReport && !gradeReport.graded && !gradeReport.missing.length && !gradeReport.skipped.length && !gradeReport.items.length ? (
            <div className="small muted">本次没有写入评分的题目。</div>
          ) : null}
        </section>
      ) : null}

      <div className="result-layout">
        <aside className="result-overview">
          <div className="panel panel-pad">
            <div className="panel-head" style={{ marginBottom: 8 }}>
              <div>
                <div className="panel-title">题号总览</div>
              </div>
            </div>
            <div className="legend-row">
              <span className="small"><i className="dot dot-ok" />满分</span>
              <span className="small"><i className="dot dot-bad" />已评零分</span>
              <span className="small"><i className="dot dot-warn" />待评 / 部分得分</span>
              <span className="small"><i className="dot dot-plain" />未答</span>
            </div>
            {groups.map((g) => (
              <div key={g.section.id} className="sheet-group">
                <h4>{g.section.title}</h4>
                <div className="num-grid">
                  {g.questions.map((x) => {
                    const key = stateOf(x);
                    const st = key === "full" ? "correct" : key === "zero" ? "wrong" : key === "pending" || key === "partial" ? "pending" : "";
                    return (
                      <button
                        key={x.id}
                        type="button"
                        className={`num ${st}`}
                        data-state={key}
                        title={`${x.label} · ${answerState(x).label}`}
                        onClick={() => revealQuestion(x.id)}
                      >
                        {x.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </aside>

        <section>
          <div className="toolbar" style={{ marginBottom: 12 }}>
            <div className="seg" role="group" aria-label="结果筛选">
              {FILTERS.map((k) => (
                <button
                  key={k}
                  type="button"
                  data-on={filter === k ? "true" : "false"}
                  aria-pressed={filter === k}
                  disabled={counts[k] === 0}
                  onClick={() => chooseFilter(k)}
                >
                  {RESULT_FILTER_LABELS[k]} {counts[k]}
                </button>
              ))}
            </div>
            {returnFilter ? (
              <Button variant="primary" size="sm" onClick={restoreFilter}>
                <Undo2 size={14} /> 返回原筛选（{RESULT_FILTER_LABELS[returnFilter]}）
              </Button>
            ) : null}
          </div>

          {groups.map((g) => {
            const list = visible(g.questions);
            if (!list.length) return null;
            return (
              <section key={g.section.id} style={{ marginBottom: 22 }}>
                <div className="eyebrow" style={{ marginBottom: 8 }}>{g.section.title} · {list.length} 题</div>
                {list.map((x) => {
                  const m = a.mode === "review" ? mistakeByQuestion.get(x.id) : undefined;
                  return (
                    <ResultCard
                      key={x.id}
                      q={x}
                      picked={picked.has(x.id)}
                      onPick={() => toggle(x.id)}
                      onGrade={(s) => grade(x.id, s)}
                      onGoSettings={() => nav("/settings")}
                      attemptId={id}
                      mistake={m}
                      onMaster={m && m.status === "learning" ? () => master(m.id) : undefined}
                      collected={collectedThisAttempt.has(x.id)}
                      inMistakesList={mistakesQuestionIds.has(x.id)}
                      aiConfigured={aiConfigState}
                    />
                  );
                })}
              </section>
            );
          })}

          {groups.every((g) => visible(g.questions).length === 0) ? <div className="empty">这个筛选下没有题目。</div> : null}
          <div style={{ height: picked.size ? 74 : 0 }} />
        </section>
      </div>

      {picked.size ? (
        <div className="sticky-actions">
          <span className="small" style={{ fontWeight: 600 }}>已选 {picked.size} 题</span>
          <Button size="sm" variant="ghost" onClick={() => setPicked(new Set())}>清空</Button>
          <div className="grow" />
          <Button variant="primary" onClick={collect} disabled={saving}><Save size={15} /> {saving ? "写入中…" : "加入复练清单"}</Button>
        </div>
      ) : null}

      <Modal open={draftOpen} onClose={() => setDraftOpen(false)} title="发现未完成的同卷练习" width={540}>
        <div style={{ display: "grid", gap: 12 }}>
          <div className="small muted">同卷有 {drafts.length} 份未完成的草稿，可继续已有练习，或另开一次。</div>
          {drafts.map((d) => (
            <div
              key={d.id}
              className="panel panel-pad"
              style={{ padding: 12, display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}
            >
              <div style={{ flex: "1 1 200px", minWidth: 0 }}>
                <div style={{ fontWeight: 650, fontVariantNumeric: "tabular-nums" }}>{draftMeta(d)}</div>
                <div className="small muted">{d.title}</div>
              </div>
              <Button variant="primary" size="sm" onClick={() => continueDraft(d.id)}>继续已有练习</Button>
            </div>
          ))}
          <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 10, flexWrap: "wrap" }}>
            <span id={draftNoteId} className="small muted">另开一次将采用当前题库版本，已有草稿会保留。</span>
            <Button onClick={startNewFromDrafts} aria-describedby={draftNoteId}><RotateCcw size={15} /> 另开一次</Button>
          </div>
        </div>
      </Modal>

      <StartPracticeDialog
        open={againOpen}
        set={a.set ?? null}
        skipDraftCheck
        onClose={() => setAgainOpen(false)}
        onStarted={(next) => { setAgainOpen(false); nav("/exam/" + next, { state: { from: loc.pathname + loc.search } }); }}
      />
    </main>
  );
}

function ResultCard({
  q,
  picked,
  onPick,
  onGrade,
  onGoSettings,
  attemptId,
  mistake,
  onMaster,
  collected,
  inMistakesList,
  aiConfigured,
}: {
  q: AttemptQuestion;
  picked: boolean;
  onPick: () => void;
  onGrade: (score: number) => Promise<GradeResult>;
  onGoSettings: () => void;
  attemptId: number;
  mistake?: Mistake;
  onMaster?: () => void;
  collected: boolean;
  inMistakesList: boolean;
  aiConfigured?: boolean;
}) {
  const [ai, setAi] = useState<{ content: string; reasoning: string } | null>(null);
  const [aiErr, setAiErr] = useState("");
  const [aiBusy, setAiBusy] = useState(false);
  const correct = answerText(q.answer);
  const info = answerState(q);
  const state = info.tone === "ok" && q.graded_by === "ai" ? "AI 已判 · 满分" : info.label;
  const tone = info.tone;
  const stateClass = info.key === "full" ? "correct" : info.key === "zero" ? "wrong" : info.key === "pending" || info.key === "partial" ? "pending" : "plain";
  const answered = Boolean(q.answer_raw?.trim());
  const canGrade = answered && q.points > 0;
  const subjective = q.qtype === "writing" || q.qtype === "short_answer";
  const rubricItems = Object.entries(q.answer?.rubric ?? {}) as [string, string[]][];
  const rubricAsk = rubricItems.length
    ? "按下面的检查清单逐项检查我的答案，指出最该改的一处，最后给出建议分数：" +
      rubricItems.map(([k, list]) => k + "：" + list.join("、")).join("；")
    : "按 内容 / 结构 / 语言 三个维度逐项检查我的答案，指出最该改的一处，最后给出建议分数。";
  const serverValue = info.key === "pending" ? "" : String(q.score ?? 0);
  const [scoreDraft, setScoreDraft] = useState(serverValue);
  const [gradeErr, setGradeErr] = useState("");
  const [selfBusy, setSelfBusy] = useState(false);
  const gradeErrorId = useId();

  useEffect(() => {
    setScoreDraft(serverValue);
    setGradeErr("");
  }, [serverValue, q.id]);

  async function handleGradeChange(raw: string) {
    if (raw === "" || selfBusy) return;
    setScoreDraft(raw);
    setGradeErr("");
    setSelfBusy(true);
    try {
      const res = await onGrade(Number(raw));
      if (!res.ok) setGradeErr(res.error);
    } catch (e) {
      setGradeErr(errorText(e));
    } finally {
      setSelfBusy(false);
    }
  }

  async function explain(mode: string, followup = "") {
    setAiBusy(true);
    setAiErr("");
    try {
      const r = await api.aiExplain({ questionId: q.id, mode, customPrompt: "", followup, thinking: false, attemptId });
      setAi(r);
    } catch (e) {
      setAiErr(errorText(e));
    } finally {
      setAiBusy(false);
    }
  }

  const noAi = /未配置|未设置|api\s*key|配置/i.test(aiErr);
  const wrong = info.key === "zero" || info.key === "partial";

  return (
    <article
      id={`rq-${q.id}`}
      className={`result-card st-${stateClass}`}
      style={{ scrollMarginTop: 84 }}
      tabIndex={-1}
      data-question-id={q.id}
    >
      <div className="q-head">
        <span className="q-no">{q.label}</span>
        <Chip>{qtypeLabel(q.qtype)}</Chip>
        <Chip tone={tone as "ok" | "bad" | "warn" | "default"}>{state}</Chip>
        {collected ? <Chip tone="ok">本次已登记</Chip> : null}
        {inMistakesList ? <Chip tone="accent">已经在复练清单</Chip> : null}
        <span className="small muted" style={{ marginLeft: "auto", fontVariantNumeric: "tabular-nums" }}>
          {info.key === "pending" ? `待评 / ${q.points} 分` : `${q.score ?? 0} / ${q.points} 分`}
        </span>
        {mistake && mistake.status === "learning" && onMaster ? (
          <Button size="sm" variant="ghost" onClick={onMaster}><CheckCircle2 size={14} /> 标已掌握</Button>
        ) : mistake?.status === "mastered" ? <Chip tone="ok">已掌握</Chip> : null}
        <label className="check small" style={{ marginLeft: 10 }}>
          <input type="checkbox" className="checkbox" checked={picked} onChange={onPick} /> 复练
        </label>
      </div>

      <div className="q-stem" dangerouslySetInnerHTML={{ __html: richStemHtml(q.stem) }} />

      {q.options?.length ? (
        <div className="opts" style={{ margin: "10px 0" }}>
          {q.options.map((o) => {
            const right = Array.isArray(q.answer.correct) ? q.answer.correct.includes(o.key) : q.answer.correct === o.key;
            const mine = q.answer_raw?.split(/[,，\s]+/).includes(o.key);
            return (
              <div className={`opt ${right ? "correct" : mine ? "wrong" : ""}`} key={o.key}>
                <b>{o.key}</b>
                <span dangerouslySetInnerHTML={{ __html: richInlineHtml(o.text) }} />
                {right ? <span style={{ marginLeft: "auto", display: "flex" }}><CheckCircle2 size={14} /></span> : mine ? <span style={{ marginLeft: "auto", display: "flex" }}><XCircle size={14} /></span> : null}
              </div>
            );
          })}
        </div>
      ) : null}

      <div className={`answer-compare${(correct ?? "").length > 380 || (q.answer_raw ?? "").length > 380 ? " long" : ""}`}>
        <div className="answer-box">
          <div className="label">你的答案</div>
          <div className="value answer-value">{q.answer_raw?.trim() || "未作答"}</div>
        </div>
        <div className="answer-box correct">
          <div className="label">正确答案</div>
          <div className="value answer-value" dangerouslySetInnerHTML={{ __html: richTextHtml(correct, true) }} />
        </div>
      </div>

      {q.comment ? (
        <div className="ai-grade-comment">
          <Sparkles size={13} />
          <span>{q.comment}</span>
        </div>
      ) : null}

      {canGrade ? (
        <>
          <div className="hstack" style={{ gap: 8, marginBottom: 8 }}>
            <span className="small muted">评分（满分 {q.points}）</span>
            <select
              className="select"
              style={{ maxWidth: 140 }}
              value={scoreDraft}
              onChange={(e) => void handleGradeChange(e.target.value)}
              disabled={selfBusy}
              aria-label="评分"
              aria-invalid={Boolean(gradeErr)}
              aria-describedby={gradeErr ? gradeErrorId : undefined}
            >
              {info.key === "pending" ? <option value="">待评</option> : null}
              {Array.from({ length: q.points + 1 }, (_, i) => <option key={i} value={String(i)}>{i} 分</option>)}
            </select>
            {selfBusy ? <span className="small muted">保存中…</span> : null}
          </div>
          {gradeErr ? (
            <div id={gradeErrorId} role="alert" className="small result-grade-error">
              评分未保存：{gradeErr}。已保留你的选择，可重试。
            </div>
          ) : null}
        </>
      ) : null}

      {q.explanation || rubricItems.length ? (
        <details className="result-explain">
          <summary>解析</summary>
          {q.explanation ? <div dangerouslySetInnerHTML={{ __html: richTextHtml(q.explanation, true) }} /> : null}
          {rubricItems.length ? (
            <ul className="ai-rubric">
              {rubricItems.map(([k, list]) => (
                <li key={k}><b>{k}</b><span>{list.join("、")}</span></li>
              ))}
            </ul>
          ) : null}
        </details>
      ) : null}

      <div className="ai-panel no-print">
        <div className="ai-head">
          <Sparkles size={15} style={{ color: "var(--accent)" }} />
          <b style={{ fontSize: 12.5 }}>AI 辅助</b>
        </div>

        {aiConfigured === false && !ai && !aiErr ? (
          <div className="small muted" style={{ marginTop: 8 }}>
            还没配置 AI 服务。<button type="button" className="link-inline" onClick={onGoSettings}>去设置</button>
          </div>
        ) : null}

        <div className="ai-presets">
          <button className="ai-chip" type="button" onClick={() => explain("brief")} disabled={aiBusy}>解释题目</button>
          <button className="ai-chip" type="button" onClick={() => explain("full")} disabled={aiBusy}>详细讲解</button>
          {answered ? (
            <button className="ai-chip" type="button" onClick={() => explain("analyze")} disabled={aiBusy}>分析我的作答</button>
          ) : null}
          {subjective && answered ? (
            <button className="ai-chip" type="button" onClick={() => explain("rubric", rubricAsk)} disabled={aiBusy}>对照清单检查</button>
          ) : null}
        </div>

        {aiBusy ? <div className="small muted" style={{ marginTop: 10 }}>思考中…</div> : null}
        {aiErr ? (
          <div className="small muted" style={{ marginTop: 10, lineHeight: 1.7 }}>
            {noAi ? "还没配置 AI 服务。" : `讲解失败：${aiErr}`}
            <button type="button" className="link-inline" onClick={onGoSettings}>去设置</button>
          </div>
        ) : null}
        {ai ? (
          <div style={{ marginTop: 10 }}>
            <Markdown>{ai.content}</Markdown>
            {ai.reasoning ? <details className="reasoning"><summary>思考过程</summary><div style={{ whiteSpace: "pre-wrap" }}>{ai.reasoning}</div></details> : null}
            <FollowUp q={q} attemptId={attemptId} onResult={(r) => setAi(r)} onError={(m) => setAiErr(m)} />
          </div>
        ) : null}
      </div>
    </article>
  );
}

function FollowUp({ q, attemptId, onResult, onError }: { q: AttemptQuestion; attemptId: number; onResult: (r: { content: string; reasoning: string }) => void; onError: (m: string) => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);

  async function send() {
    if (!text.trim()) return;
    setBusy(true);
    try {
      const r = await api.aiExplain({ questionId: q.id, mode: "followup", customPrompt: "", followup: text, thinking: false, attemptId });
      onResult(r);
      setText("");
    } catch (e) {
      onError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="hstack" style={{ gap: 6, marginTop: 10 }}>
      <input
        className="input"
        placeholder="追问"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") send();
        }}
      />
      <Button size="sm" variant="primary" onClick={send} disabled={busy || !text.trim()}>追问</Button>
    </div>
  );
}
