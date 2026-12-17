import { useMemo } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, CheckCircle2, Clock3, NotebookPen, Play } from "lucide-react";
import { api } from "../lib/api";
import type { AttemptMode } from "../lib/types";
import { Button, Chip, Empty } from "../components/ui";

const MODE_LABEL: Record<AttemptMode, string> = { exam: "整卷", custom: "自选", review: "复练" };
const pad2 = (n: number) => (n < 10 ? "0" + n : String(n));
const num = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(1));

function fmtWhen(value: string | null) {
  if (!value) return "—";
  const d = new Date(value.replace(" ", "T"));
  if (Number.isNaN(d.getTime())) return value;
  const hm = pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  const md = d.getMonth() + 1 + "月" + d.getDate() + "日";
  return d.getFullYear() === new Date().getFullYear() ? md + " " + hm : d.getFullYear() + "年" + md;
}

function fmtSpent(from: string | null, to: string | null) {
  if (!from || !to) return "—";
  const a = new Date(from.replace(" ", "T")).getTime();
  const b = new Date(to.replace(" ", "T")).getTime();
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return "—";
  const m = Math.round((b - a) / 60000);
  if (m < 1) return "<1 分钟";
  if (m < 60) return m + " 分钟";
  const hours = Math.floor(m / 60);
  const rest = m % 60;
  return rest ? hours + " 小时 " + rest + " 分" : hours + " 小时";
}

export default function HomePage() {
  const nav = useNavigate();
  const sets = useQuery({ queryKey: ["sets"], queryFn: () => api.listSets() });
  const overviewQ = useQuery({ queryKey: ["records", "homeOverview"], queryFn: api.getHomeOverview });
  const mistakes = useQuery({ queryKey: ["mistakes"], queryFn: () => api.listMistakes() });

  const setList = sets.data ?? [];
  const overview = overviewQ.data;
  const inProgress = overview?.drafts ?? [];
  const pendingAttempts = overview?.pending_attempts ?? [];
  const recentDone = overview?.recent_done ?? [];
  const reviewActive = useMemo(() => (mistakes.data ?? []).filter((m) => m.status === "learning"), [mistakes.data]);
  const draftCount = overview?.in_progress_count ?? 0;
  const pendingTotal = overview?.pending_question_count ?? 0;
  const totalQuestions = setList.reduce((sum, s) => sum + s.question_count, 0);
  const loading = sets.isLoading || overviewQ.isLoading;
  const firstDraft = inProgress[0];
  const firstPending = pendingAttempts[0];

  return (
    <main className="page">
      <header className="home-head">
        <span className="home-brand">Tokeru</span>
        <p className="home-stats">
          {loading ? "载入中…" : setList.length + " 份试卷 · " + totalQuestions + " 道题"}
        </p>
      </header>

      {!loading && setList.length === 0 ? (
        <Empty>
          还没有试卷，<Link className="home-link" to="/import">导入第一份</Link>。
        </Empty>
      ) : (
        <>
          <div className="home-pulse">
            <section className="home-pulse-card">
              <div className="home-pulse-top"><Play size={16} /><span>继续练习</span></div>
              <b>{draftCount ? draftCount + " 份草稿" : "暂无草稿"}</b>
              {firstDraft ? (
                <div className="home-pulse-foot">
                  <span className="truncate">{firstDraft.title}</span>
                  <Button size="sm" variant="soft" onClick={() => nav("/exam/" + firstDraft.id)}>继续</Button>
                </div>
              ) : (
                <div className="home-pulse-foot">
                  <span />
                  <Button size="sm" variant="soft" onClick={() => nav("/bank")}>去题库</Button>
                </div>
              )}
            </section>
            <section className="home-pulse-card">
              <div className="home-pulse-top"><CheckCircle2 size={16} /><span>待评</span></div>
              <b>{pendingTotal ? pendingTotal + " 题" : "无待评"}</b>
              <div className="home-pulse-foot">
                <span className="truncate">{firstPending ? firstPending.title : ""}</span>
                {firstPending ? (
                  <Button size="sm" variant="soft" onClick={() => nav("/attempts/" + firstPending.id + "?filter=pending")}>去评分</Button>
                ) : null}
              </div>
            </section>
            <section className="home-pulse-card">
              <div className="home-pulse-top"><NotebookPen size={16} /><span>复练清单</span></div>
              <b>{reviewActive.length ? reviewActive.length + " 题" : "暂无题目"}</b>
              <div className="home-pulse-foot">
                <span>{reviewActive.length ? "待复练" : ""}</span>
                <Button size="sm" variant="soft" onClick={() => nav("/mistakes")}>去复练</Button>
              </div>
            </section>
          </div>

          {inProgress.length ? (
            <section className="home-sec">
              <div className="home-sec-head">
                <h2 className="home-sec-title">继续练习</h2>
                <span className="home-sec-rule" />
                <Link className="home-more" to="/records">全部记录</Link>
              </div>
              <div className="recent">
                {inProgress.map((r) => (
                  <div className="recent-row" key={r.id}>
                    <span className="recent-when"><Clock3 size={14} aria-hidden="true" />{fmtWhen(r.last_saved_at ?? r.started_at)}</span>
                    <span className="recent-main">
                      <span className="recent-title" title={r.title}>{r.title}</span>
                      <Chip>{MODE_LABEL[r.mode]}</Chip>
                    </span>
                    <span className="recent-metrics">
                      <span className="recent-dim">已答 {r.answered_count}/{r.question_count}</span>
                      <span className="recent-dim">最近保存 {fmtWhen(r.last_saved_at ?? r.started_at)}</span>
                    </span>
                    <Button variant="primary" size="sm" onClick={() => nav("/exam/" + r.id)}>继续</Button>
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {pendingAttempts.length ? (
            <section className="home-sec">
              <div className="home-sec-head">
                <h2 className="home-sec-title">待评</h2>
                <span className="home-sec-rule" />
                <span className="home-sec-meta">{pendingTotal} 题</span>
              </div>
              <div className="recent">
                {pendingAttempts.map((r) => (
                  <div className="recent-row" key={r.id}>
                    <span className="recent-when"><Clock3 size={14} aria-hidden="true" />{fmtWhen(r.finished_at ?? r.started_at)}</span>
                    <span className="recent-main">
                      <span className="recent-title" title={r.title}>{r.title}</span>
                      <Chip tone="warn">待评 {r.pending_count}</Chip>
                    </span>
                    <span className="recent-metrics">
                      <span className="recent-dim">已确认 {num(r.total_score)} / {num(r.max_score)} 分</span>
                    </span>
                    <Button variant="primary" size="sm" onClick={() => nav("/attempts/" + r.id + "?filter=pending")}>去评分</Button>
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          <section className="home-sec">
            <div className="home-sec-head">
              <h2 className="home-sec-title">最近练习</h2>
              <span className="home-sec-rule" />
              {recentDone.length > 0 ? <Link className="home-more" to="/records">全部记录</Link> : null}
            </div>
            {overviewQ.isError ? (
              <Empty>练习记录载入失败，刷新页面重试。</Empty>
            ) : overviewQ.isLoading ? (
              <Empty>载入中…</Empty>
            ) : recentDone.length === 0 ? (
              <Empty>还没有完成的练习，<Link className="home-link" to="/bank">去题库选一份</Link>。</Empty>
            ) : (
              <div className="recent">
                {recentDone.map((r) => (
                  <div className="recent-row" key={r.id}>
                    <span className="recent-when"><Clock3 size={14} aria-hidden="true" />{fmtWhen(r.finished_at ?? r.started_at)}</span>
                    <span className="recent-main">
                      <span className="recent-title" title={r.title}>{r.title}</span>
                      <Chip>{MODE_LABEL[r.mode]}</Chip>
                    </span>
                    <span className="recent-metrics">
                      <span className="recent-score">{num(r.total_score)}<span className="recent-max"> / {num(r.max_score)}</span></span>
                      <span className="recent-dim">{r.question_count} 题</span>
                      <span className="recent-dim">{fmtSpent(r.started_at, r.finished_at)}</span>
                    </span>
                    <Button variant="ghost" size="sm" onClick={() => nav("/attempts/" + r.id)}>看结果 <ArrowRight size={14} /></Button>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </main>
  );
}
