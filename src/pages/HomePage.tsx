import { useMemo } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, CheckCircle2, Clock3, NotebookPen, Play, RefreshCw } from "lucide-react";
import { api } from "../lib/api";
import type { AttemptSummary } from "../lib/types";
import { Button, Chip, Empty } from "../components/ui";
import { describeAttempt, fmtNumber, useNowMs, type AttemptView } from "../lib/attemptView";
import { isSubmitPending, lastAttemptQuestionNumber, readPendingSubmitIds } from "../lib/attemptPosition";

const pad2 = (n: number) => (n < 10 ? "0" + n : String(n));

function fmtWhen(value: string | null) {
  if (!value) return "—";
  const d = new Date(value.replace(" ", "T"));
  if (Number.isNaN(d.getTime())) return value;
  const hm = pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  const md = d.getMonth() + 1 + "月" + d.getDate() + "日";
  return d.getFullYear() === new Date().getFullYear() ? md + " " + hm : d.getFullYear() + "年" + md;
}

interface TaskRow {
  a: AttemptSummary;
  view: AttemptView;
  lastNumber: number | null;
}

function sortDrafts(rows: TaskRow[], now: number): TaskRow[] {
  const rank = (row: TaskRow) => {
    const deadline = row.a.timer_deadline_ms;
    if (isSubmitPending(row.a.id) || (deadline != null && deadline <= now)) return 0;
    if (deadline != null) return 1;
    return 2;
  };
  return rows.slice().sort((x, y) => {
    const rx = rank(x);
    const ry = rank(y);
    if (rx !== ry) return rx - ry;
    if (rx === 0) {
      const px = isSubmitPending(x.a.id) ? 0 : 1;
      const py = isSubmitPending(y.a.id) ? 0 : 1;
      if (px !== py) return px - py;
      const dx = x.a.timer_deadline_ms ?? Number.MAX_SAFE_INTEGER;
      const dy = y.a.timer_deadline_ms ?? Number.MAX_SAFE_INTEGER;
      if (dx !== dy) return dx - dy;
    } else if (rx === 1) {
      return (x.a.timer_deadline_ms ?? 0) - (y.a.timer_deadline_ms ?? 0);
    }
    return (y.a.last_saved_at ?? y.a.started_at).localeCompare(x.a.last_saved_at ?? x.a.started_at) || y.a.id - x.a.id;
  });
}

function describeAll(a: AttemptSummary, now: number): TaskRow {
  const lastNumber = lastAttemptQuestionNumber(a);
  return {
    a,
    lastNumber,
    view: describeAttempt(a, { now, lastNumber, submitPending: isSubmitPending(a.id) }),
  };
}

export default function HomePage() {
  const nav = useNavigate();
  const location = useLocation();
  const backPath = location.pathname + location.search;
  const now = useNowMs(5000);
  const sets = useQuery({ queryKey: ["sets"], queryFn: () => api.listSets() });
  const overviewQ = useQuery({ queryKey: ["records", "homeOverview"], queryFn: api.getHomeOverview });
  const mistakes = useQuery({ queryKey: ["mistakes"], queryFn: () => api.listMistakes() });

  const setList = sets.data ?? [];
  const overview = overviewQ.data;
  const reviewActive = useMemo(() => (mistakes.data ?? []).filter((m) => m.status === "learning"), [mistakes.data]);
  const totalQuestions = setList.reduce((sum, s) => sum + s.question_count, 0);

  // 提交失败待重试的记录记在本机；即使后端紧急列表被其他任务占满，也把它找回来并排到最前。
  const retryIds = readPendingSubmitIds().filter((id) => !(overview?.drafts ?? []).some((d) => d.id === id));
  const retryKey = retryIds.join(",");
  const retryDraftsQ = useQuery({
    queryKey: ["records", "submitRetryDrafts", retryKey],
    queryFn: async () => {
      const list = await Promise.all(retryIds.map((id) => api.getAttempt(id).catch(() => null)));
      return list.filter((a): a is NonNullable<typeof a> => Boolean(a && a.status === "in_progress"));
    },
    enabled: Boolean(overview) && retryIds.length > 0,
    staleTime: 0,
  });
  const mergedDrafts = useMemo(() => {
    const byId = new Map<number, AttemptSummary>();
    for (const a of overview?.drafts ?? []) byId.set(a.id, a);
    for (const a of retryDraftsQ.data ?? []) if (!byId.has(a.id)) byId.set(a.id, a);
    return Array.from(byId.values());
  }, [overview?.drafts, retryDraftsQ.data]);
  const draftRows = useMemo(() => sortDrafts(mergedDrafts.map((a) => describeAll(a, now)), now), [mergedDrafts, now]);
  const pendingRows = useMemo(
    () => (overview?.pending_attempts ?? []).map((a) => describeAll(a, now)),
    [overview?.pending_attempts, now],
  );
  const recentRows = useMemo(
    () => (overview?.recent_done ?? []).map((a) => describeAll(a, now)),
    [overview?.recent_done, now],
  );

  const firstDraft = draftRows[0] ?? null;
  const otherDrafts = draftRows.slice(1);
  const firstPending = pendingRows[0] ?? null;
  const otherPending = draftRows.length === 0 ? pendingRows.slice(1) : pendingRows;

  const goTask = (a: AttemptSummary, phase: AttemptView["phase"], filterPending = false) => {
    if (phase === "pending") nav(`/attempts/${a.id}?filter=pending`, { state: { from: backPath } });
    else if (phase === "done") nav(`/attempts/${a.id}`, { state: { from: backPath } });
    else if (filterPending) nav(`/attempts/${a.id}?filter=pending`, { state: { from: backPath } });
    else nav(`/exam/${a.id}`, { state: { from: backPath } });
  };

  const renderTaskRow = (row: TaskRow, options: { primary?: boolean } = {}) => (
    <div className="recent-row home-task-row" key={row.a.id}>
      <span className="recent-when">
        <Clock3 size={14} aria-hidden="true" />
        {fmtWhen(row.a.last_saved_at ?? row.a.finished_at ?? row.a.started_at)}
      </span>
      <span className="recent-main">
        <span className="recent-title" title={row.a.title}>{row.a.title}</span>
        <Chip tone={row.view.tone === "default" ? undefined : row.view.tone}>{row.view.phaseLabel}</Chip>
      </span>
      <span className="recent-metrics">
        <span className="recent-dim">{row.view.summary}</span>
        <span className="recent-dim">{row.a.question_count} 题</span>
      </span>
      <Button
        variant={options.primary ? "primary" : "default"}
        size="sm"
        onClick={() => goTask(row.a, row.view.phase)}
      >
        {row.view.actionLabel}
        {options.primary ? <ArrowRight size={14} /> : null}
      </Button>
    </div>
  );

  const reviewSection = (
            <section className="home-sec">
              <div className="home-sec-head">
                <h2 className="home-sec-title">复练清单</h2>
                <span className="home-sec-rule" />
                <Link className="home-more" to="/mistakes">全部复练</Link>
              </div>
              {mistakes.isPending ? (
                <div className="home-inline-empty">正在读取复练清单…</div>
              ) : mistakes.isError ? (
                <div className="home-error-panel" role="alert">
                  <div><b>复练清单读取失败</b><span>已有的练习任务不受影响。</span></div>
                  <Button size="sm" onClick={() => void mistakes.refetch()}><RefreshCw size={13} /> 重试</Button>
                </div>
              ) : reviewActive.length === 0 ? (
                <div className="home-inline-empty">暂无待复练题目。</div>
              ) : (
                <div className="recent">
                  <div className="recent-row">
                    <span className="recent-when"><NotebookPen size={14} aria-hidden="true" />待复练</span>
                    <span className="recent-main"><span className="recent-title">{reviewActive.length} 道题</span></span>
                    <Button size="sm" onClick={() => nav("/mistakes")}>去复练 <ArrowRight size={14} /></Button>
                  </div>
                </div>
              )}
            </section>
  );

  return (
    <main className="page home-page">
      <header className="home-head">
        <span className="home-brand">Tokeru</span>
        <p className="home-stats">
          {sets.isPending
            ? "正在读取试卷…"
            : sets.isError
              ? "试卷读取失败"
              : setList.length + " 份试卷 · " + totalQuestions + " 道题"}
        </p>
        {sets.isError ? (
          <Button size="sm" variant="ghost" onClick={() => void sets.refetch()}>
            <RefreshCw size={13} /> 重试
          </Button>
        ) : null}
      </header>

      {sets.isSuccess && setList.length === 0 ? (
        <div className="home-empty-strip">
          <span>还没有试卷。</span>
          <Link className="home-link" to="/import">导入第一份</Link>
        </div>
      ) : null}

      {overviewQ.isPending ? (
        <section className="home-pulse-card home-pending-card" aria-busy="true">
          <div className="home-pulse-top"><Clock3 size={16} /><span>练习任务</span></div>
          <b>正在读取练习记录…</b>
        </section>
      ) : overviewQ.isError ? (
        <section className="home-error-panel" role="alert">
          <div>
            <b>练习记录读取失败</b>
            <span>试卷和复练清单仍可单独使用；草稿与待评暂时无法显示。</span>
          </div>
          <Button size="sm" onClick={() => void overviewQ.refetch()} disabled={overviewQ.isFetching}>
            <RefreshCw size={13} /> {overviewQ.isFetching ? "正在重试…" : "重试"}
          </Button>
        </section>
      ) : overview ? (
        <>
          {firstDraft ? (
            <section className="home-focus-card" aria-label="最优先的练习">
              <div className="home-focus-top">
                <span className="chip chip-accent"><Play size={13} /> {firstDraft.view.phaseLabel}</span>
                <span className="home-focus-time">{fmtWhen(firstDraft.a.last_saved_at ?? firstDraft.a.started_at)}</span>
              </div>
              <h2>{firstDraft.a.title}</h2>
              <p className="home-focus-summary">{firstDraft.view.summary}</p>
              <p className="home-focus-meta">{firstDraft.view.meta}</p>
              <Button variant="primary" onClick={() => goTask(firstDraft.a, firstDraft.view.phase)}>
                {firstDraft.view.actionLabel} <ArrowRight size={15} />
              </Button>
            </section>
          ) : firstPending ? (
            <section className="home-focus-card" aria-label="最优先的练习">
              <div className="home-focus-top">
                <span className="chip chip-warn"><CheckCircle2 size={13} /> 待评分</span>
                <span className="home-focus-time">{fmtWhen(firstPending.a.finished_at)}</span>
              </div>
              <h2>{firstPending.a.title}</h2>
              <p className="home-focus-summary">{firstPending.view.summary}</p>
              <Button variant="primary" onClick={() => goTask(firstPending.a, firstPending.view.phase, true)}>
                去评分 <ArrowRight size={15} />
              </Button>
            </section>
          ) : mistakes.isSuccess && reviewActive.length > 0 ? (
            <section className="home-focus-card" aria-label="最优先的任务">
              <div className="home-focus-top">
                <span className="chip chip-accent"><NotebookPen size={13} /> 复练</span>
              </div>
              <h2>{reviewActive.length} 道题等待复练</h2>
              <p className="home-focus-summary">从复练清单勾选题目，或到题库选一份试卷开始。</p>
              <div className="hstack" style={{ flexWrap: "wrap" }}>
                <Button variant="primary" onClick={() => nav("/mistakes")}>去复练 <ArrowRight size={15} /></Button>
                <Button variant="ghost" onClick={() => nav("/bank")}>去题库</Button>
              </div>
            </section>
          ) : (
            <section className="home-focus-card" aria-label="开始练习">
              <div className="home-focus-top"><span className="chip"><Play size={13} /> 开始</span></div>
              <h2>选一份试卷开始练习</h2>
              <p className="home-focus-summary">从题库选题，或导入新的试卷。</p>
              <div className="hstack" style={{ flexWrap: "wrap" }}>
                <Button variant="primary" onClick={() => nav("/bank")}>去题库 <ArrowRight size={15} /></Button>
                <Button variant="ghost" onClick={() => nav("/import")}>导入试卷</Button>
              </div>
            </section>
          )}

          {otherDrafts.length > 0 ? (
            <section className="home-sec">
              <div className="home-sec-head">
                <h2 className="home-sec-title">其他进行中</h2>
                <span className="home-sec-rule" />
                <Link className="home-more" to="/records?status=in_progress">全部进行中</Link>
              </div>
              <div className="recent">{otherDrafts.map((row) => renderTaskRow(row))}</div>
            </section>
          ) : null}

          {draftRows.length === 0 && pendingRows.length !== 1 ? (
            <section className="home-sec">
              <div className="home-sec-head">
                <h2 className="home-sec-title">待评分</h2>
                <span className="home-sec-rule" />
                {(overview.pending_attempt_count ?? 0) > 0 ? (
                  <>
                    <span className="home-sec-meta">{overview.pending_question_count} 题 · {overview.pending_attempt_count} 份</span>
                    <Link className="home-more" to="/records?status=pending">全部待评</Link>
                  </>
                ) : null}
              </div>
              {otherPending.length > 0 ? (
                <div className="recent">{otherPending.map((row) => renderTaskRow(row))}</div>
              ) : (
                <div className="home-inline-empty">暂无待评题目。</div>
              )}
            </section>
          ) : pendingRows.length > 0 ? (
            <section className="home-sec">
              <div className="home-sec-head">
                <h2 className="home-sec-title">待评分</h2>
                <span className="home-sec-rule" />
                <span className="home-sec-meta">{overview.pending_question_count} 题 · {overview.pending_attempt_count} 份</span>
                <Link className="home-more" to="/records?status=pending">全部待评</Link>
              </div>
              <div className="recent">{pendingRows.map((row) => renderTaskRow(row))}</div>
            </section>
          ) : null}

{reviewSection}

          <section className="home-sec">
            <div className="home-sec-head">
              <h2 className="home-sec-title">最近完成</h2>
              <span className="home-sec-rule" />
              {recentRows.length > 0 ? <Link className="home-more" to="/records?status=done">全部记录</Link> : null}
            </div>
            {recentRows.length === 0 ? (
              <div className="home-inline-empty">还没有完成的练习，<Link className="home-link" to="/bank">去题库选一份</Link>。</div>
            ) : (
              <div className="recent">
                {recentRows.map((row) => (
                  <div className="recent-row" key={row.a.id}>
                    <span className="recent-when"><Clock3 size={14} aria-hidden="true" />{fmtWhen(row.a.finished_at ?? row.a.started_at)}</span>
                    <span className="recent-main">
                      <span className="recent-title" title={row.a.title}>{row.a.title}</span>
                      <Chip>{row.a.mode === "exam" ? "整卷" : row.a.mode === "custom" ? "自选" : "复练"}</Chip>
                    </span>
                    <span className="recent-metrics">
                      <span className="recent-score">{fmtNumber(row.a.total_score)}<span className="recent-max"> / {fmtNumber(row.a.max_score)}</span></span>
                      <span className="recent-dim">{row.a.zero_count ?? 0} 道零分题</span>
                    </span>
                      <Button variant="ghost" size="sm" onClick={() => nav("/attempts/" + row.a.id, { state: { from: backPath } })}>看结果 <ArrowRight size={14} /></Button>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      ) : (
        <Empty>暂无练习记录。</Empty>
      )}

      {!overview ? reviewSection : null}
    </main>
  );
}
