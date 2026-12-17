import { useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, CheckCircle2, RotateCcw, Save, Sparkles, XCircle } from "lucide-react";
import { toast } from "sonner";
import { api } from "../lib/api";
import type { AttemptQuestion, GradeAttemptResult, Mistake } from "../lib/types";
import { Button, Chip, Markdown } from "../components/ui";
import StartPracticeDialog from "../components/StartPracticeDialog";
import { answerText, qtypeLabel } from "../lib/labels";
import { answerState } from "../lib/attemptState";
import { richInlineHtml, richStemHtml, richTextHtml } from "../lib/richText";

type Filter = "all" | "wrong" | "unanswered" | "pending" | "partial";
const FILTERS: Filter[] = ["all", "wrong", "unanswered", "pending", "partial"];

export default function ResultPage() {
  const { attemptId } = useParams();
  const id = Number(attemptId);
  const nav = useNavigate();
  const loc = useLocation();
  const [params] = useSearchParams();
  const qc = useQueryClient();
  const initialFilter = params.get("filter") as Filter | null;
  const q = useQuery({ queryKey: ["attempt", id], queryFn: () => api.getAttempt(id) });
  const mistakesQ = useQuery({ queryKey: ["mistakes"], queryFn: api.listMistakes, enabled: q.data?.mode === "review" });
  const [filter, setFilter] = useState<Filter>(initialFilter && FILTERS.includes(initialFilter) ? initialFilter : "all");
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [saving, setSaving] = useState(false);
  const [grading, setGrading] = useState(false);
  const [gradeReport, setGradeReport] = useState<GradeAttemptResult | null>(null);
  const [againOpen, setAgainOpen] = useState(false);

  const groups = useMemo(() => {
    if (!q.data) return [];
    return q.data.sections
      .map((s) => ({ section: s, questions: q.data!.questions.filter((x) => x.section_id === s.id) }))
      .filter((g) => g.questions.length > 0);
  }, [q.data]);

  const pendingList = useMemo(
    () => (q.data?.questions ?? []).filter((x) => answerState(x).key === "pending"),
    [q.data],
  );
  const mistakeByQuestion = useMemo(() => {
    const map = new Map<number, Mistake>();
    for (const m of mistakesQ.data ?? []) map.set(m.question_id, m);
    return map;
  }, [mistakesQ.data]);
  useEffect(() => {
    if (filter === "pending" && q.data && !q.isFetching && pendingList.length === 0) setFilter("all");
  }, [filter, q.data, q.isFetching, pendingList.length]);

  if (q.isLoading) return <main className="page"><div className="empty">载入结果…</div></main>;
  if (!q.data) return <main className="page"><div className="empty">结果不存在。</div></main>;

  const a = q.data;
  const stateOf = (x: AttemptQuestion) => answerState(x).key;
  const wrong = a.questions.filter((x) => stateOf(x) === "zero");
  const partial = a.questions.filter((x) => stateOf(x) === "partial");
  const unanswered = a.questions.filter((x) => stateOf(x) === "unanswered");
  const pending = a.questions.filter((x) => stateOf(x) === "pending");
  const right = a.questions.filter((x) => stateOf(x) === "full");
  const confirmed = a.questions.reduce((sum, x) => (stateOf(x) === "pending" ? sum : sum + (x.score ?? 0)), 0);
  const pendingPotential = pending.reduce((sum, x) => sum + x.points, 0);
  const regradable = a.questions.filter((x) => ["short_answer", "writing", "dictation"].includes(x.qtype) && Boolean(x.answer_raw?.trim()));
  const visible = (list: AttemptQuestion[]) => list.filter((x) => filter === "all" || stateOf(x) === filter);
  function back() {
    if (loc.key !== "default") nav(-1);
    else nav("/records");
  }

  function toggle(qid: number) {
    setPicked((prev) => {
      const n = new Set(prev);
      if (n.has(qid)) n.delete(qid);
      else n.add(qid);
      return n;
    });
  }

  async function collect() {
    if (!picked.size) return;
    setSaving(true);
    try {
      await api.collectMistakes(Array.from(picked), "manual");
      toast.success(`已加入复练清单：${picked.size} 题`);
      setPicked(new Set());
      await qc.invalidateQueries({ queryKey: ["mistakes"] });
    } catch (e) {
      toast.error(`加入失败：${e}`);
    } finally {
      setSaving(false);
    }
  }

  async function collectAllWrong() {
    if (!wrong.length || saving) return;
    setSaving(true);
    try {
      await api.collectMistakes(wrong.map((x) => x.id), "result", id);
      toast.success(`已收录错题：${wrong.length} 题`);
      await qc.invalidateQueries({ queryKey: ["mistakes"] });
    } catch (e) {
      toast.error(`收录失败：${e}`);
    } finally {
      setSaving(false);
    }
  }

  function focusPending() {
    setFilter("pending");
    const first = pending[0];
    if (!first) return;
    window.setTimeout(() => document.getElementById(`rq-${first.id}`)?.scrollIntoView({ behavior: "smooth", block: "center" }), 40);
  }

  async function master(mistakeId: number) {
    try {
      await api.setMistakeStatus(mistakeId, "mastered");
      await qc.invalidateQueries({ queryKey: ["mistakes"] });
      toast.success("已标为已掌握");
    } catch (e) {
      toast.error("更新失败：" + String(e));
    }
  }

  async function runAiGrade(onlyPending: boolean) {
    setGrading(true);
    try {
      const r = await api.aiGradeAttempt(id, onlyPending);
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
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["attempt", id] }),
        qc.invalidateQueries({ queryKey: ["records"] }),
      ]);
    } catch (e) {
      toast.error(String(e));
    } finally {
      setGrading(false);
    }
  }

  function aiGrade() {
    return runAiGrade(true);
  }

  function aiRegrade() {
    const ok = window.confirm("用 AI 重新评定已作答的主观题？这会覆盖原有的自评或 AI 评分；重判期间你新改的评分会自动保留。");
    if (!ok) return;
    void runAiGrade(false);
  }

  async function grade(questionId: number, score: number) {
    try {
      await api.selfGrade(id, questionId, score);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["attempt", id] }),
        qc.invalidateQueries({ queryKey: ["records"] }),
      ]);
    } catch (e) {
      toast.error("评分失败：" + String(e));
    }
  }

  async function again() {
    if (a.set_id && a.mode === "exam" && a.set) {
      setAgainOpen(true);
      return;
    }
    try {
      const payload = a.set_id && a.mode === "exam"
        ? { setId: a.set_id, mode: "exam" }
        : { questionIds: a.questions.map((x) => x.id), mode: a.mode, title: a.title };
      const next = await api.createAttempt(payload);
      nav("/exam/" + next);
    } catch (e) {
      toast.error("新建练习失败：" + e);
    }
  }

  const primaryPending = pending.length > 0;

  return (
    <main className="page">
      <Button variant="ghost" size="sm" style={{ paddingLeft: 0, marginBottom: 8 }} onClick={back}>
        <ArrowLeft size={15} /> 返回
      </Button>

      <div className="page-head">
        <div>
          <h1>练习结果</h1>
          <div className="sub">{a.title} · {a.finished_at ? `交卷 ${a.finished_at}` : "进行中"} · 共 {a.question_count} 题</div>
        </div>
        <div className="acts">
          {primaryPending ? (
            <>
              <Button variant="primary" onClick={focusPending}>完成评分 {pending.length}</Button>
              <Button onClick={aiGrade} disabled={grading}>
                <Sparkles size={15} /> {grading ? "AI 判卷中…" : `AI 判卷 ${pending.length}`}
              </Button>
              <Button variant="ghost" onClick={again}><RotateCcw size={15} /> 再做一次</Button>
            </>
          ) : (
            <>
              {wrong.length > 0 ? (
                <Button variant="primary" onClick={() => void collectAllWrong()} disabled={saving}>
                  <Save size={15} /> {saving ? "收录中…" : `收录本次错题 ${wrong.length}`}
                </Button>
              ) : (
                <Button variant="primary" onClick={again}><RotateCcw size={15} /> 再做一次</Button>
              )}
              {regradable.length ? (
                <Button onClick={aiRegrade} disabled={grading} title="覆盖已有的自评或 AI 评分；重判期间新提交的自评会保留">
                  <Sparkles size={15} /> {grading ? "AI 重判中…" : `AI 重判 ${regradable.length}`}
                </Button>
              ) : null}
              {wrong.length > 0 ? (
                <Button variant="ghost" onClick={again}><RotateCcw size={15} /> 再做一次</Button>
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
        <div className="stat-row" style={{ marginTop: 0 }}>
          <div className="stat"><b style={{ color: "var(--ok)" }}>{right.length}</b><span>满分</span></div>
          <div className="stat"><b style={{ color: "var(--bad)" }}>{wrong.length}</b><span>已评零分</span></div>
          <div className="stat"><b style={{ color: "var(--warn)" }}>{partial.length}</b><span>部分得分</span></div>
          <div className="stat"><b style={{ color: "var(--warn)" }}>{pending.length}</b><span>待评</span></div>
          <div className="stat"><b>{unanswered.length}</b><span>未答</span></div>
        </div>
      </div>

      {gradeReport?.skipped?.length ? (
        <div className="panel panel-pad" role="status" style={{ marginBottom: 14, borderColor: "var(--warn)" }}>
          <div className="panel-head" style={{ marginBottom: 6 }}>
            <div>
              <div className="panel-title">AI 批次反馈：跳过 {gradeReport.skipped.length} 题</div>
              <div className="panel-sub">这些题的现有评分已保留，AI 返回的分数没有写入。</div>
            </div>
          </div>
          <div className="small" style={{ display: "grid", gap: 4 }}>
            {gradeReport.skipped.map((item) => (
              <div key={item.question_id}>
                <b>{item.label || item.number}</b> · {item.reason}
              </div>
            ))}
          </div>
        </div>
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
                      <a
                        key={x.id}
                        href={`#rq-${x.id}`}
                        className={`num ${st}`}
                        onClick={(e) => {
                          e.preventDefault();
                          document.getElementById(`rq-${x.id}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
                        }}
                      >
                        {x.label}
                      </a>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </aside>

        <section>
          <div className="toolbar" style={{ marginBottom: 12 }}>
            <div className="seg">
              {([
                ["all", `全部 ${a.question_count}`],
                ["wrong", `零分 ${wrong.length}`],
                ["partial", `部分得分 ${partial.length}`],
                ["pending", `待评 ${pending.length}`],
                ["unanswered", `未答 ${unanswered.length}`],
              ] as [Filter, string][]).map(([k, label]) => (
                <button key={k} data-on={filter === k} onClick={() => setFilter(k)}>{label}</button>
              ))}
            </div>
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

      <StartPracticeDialog
        open={againOpen}
        set={a.set ?? null}
        onClose={() => setAgainOpen(false)}
        onStarted={(next) => { setAgainOpen(false); nav("/exam/" + next); }}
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
}: {
  q: AttemptQuestion;
  picked: boolean;
  onPick: () => void;
  onGrade: (score: number) => void;
  onGoSettings: () => void;
  attemptId: number;
  mistake?: Mistake;
  onMaster?: () => void;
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

  async function explain(mode: string, followup = "") {
    setAiBusy(true);
    setAiErr("");
    try {
      const r = await api.aiExplain({ questionId: q.id, mode, customPrompt: "", followup, thinking: false, attemptId });
      setAi(r);
    } catch (e) {
      setAiErr(String(e));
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
    >
      <div className="q-head">
        <span className="q-no">{q.label}</span>
        <Chip>{qtypeLabel(q.qtype)}</Chip>
        <Chip tone={tone as "ok" | "bad" | "warn" | "default"}>{state}</Chip>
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
        <div className="hstack" style={{ gap: 8, marginBottom: 8 }}>
          <span className="small muted">评分（满分 {q.points}）</span>
          <select
            className="select"
            style={{ maxWidth: 140 }}
            value={info.key === "pending" ? "" : String(q.score ?? 0)}
            onChange={(e) => {
              if (e.target.value === "") return;
              onGrade(Number(e.target.value));
            }}
            aria-label="评分"
          >
            {info.key === "pending" ? <option value="">待评</option> : null}
            {Array.from({ length: q.points + 1 }, (_, i) => <option key={i} value={String(i)}>{i} 分</option>)}
          </select>
        </div>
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
            <button className="link-inline" onClick={onGoSettings}>去设置</button>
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
      onError(String(e));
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
