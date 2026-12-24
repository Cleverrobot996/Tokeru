import { useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, CheckCircle2, ChevronDown, Loader2, NotebookPen, Play, RefreshCw, Search } from "lucide-react";
import { toast } from "sonner";
import { api } from "../lib/api";
import { Button, Chip, Empty, Modal } from "../components/ui";
import { answerText, qtypeLabel } from "../lib/labels";
import { richTextHtml } from "../lib/richText";
import { sessionActions, useSessionState } from "../lib/session";
import { syncAttemptQueries } from "../lib/querySync";
import { isValidCustomMinutes, parseCustomMinutes } from "../lib/timer";

interface ActionError {
  key: string;
  kind: "create" | "master" | "restore";
  mistakeId?: number;
  questionId?: number;
  message: string;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? "未知错误");
}

export default function MistakesPage() {
  const nav = useNavigate();
  const location = useLocation();
  const qc = useQueryClient();
  const session = useSessionState();
  const q = useQuery({ queryKey: ["mistakes"], queryFn: api.listMistakes });
  const settingsQ = useQuery({ queryKey: ["settings"], queryFn: api.getSettings, staleTime: 60_000 });
  const [status, setStatus] = useState<"learning" | "mastered" | "all">("learning");
  const [setTitle, setSetTitle] = useState("");
  const [kw, setKw] = useState("");
  const [open, setOpen] = useState<Set<number>>(new Set());
  const [listOpen, setListOpen] = useState(false);
  const [timerChoice, setTimerChoice] = useState("unlimited");
  const [custom, setCustom] = useState("30");
  const [busy, setBusy] = useState(false);
  const [pendingMistakes, setPendingMistakes] = useState<Set<number>>(new Set());
  const [errors, setErrors] = useState<ActionError[]>([]);

  const all = useMemo(() => q.data ?? [], [q.data]);

  /* 只在拿到清单数据后清理已不存在的选择；加载中或读取失败时不动会话选择。 */
  useEffect(() => {
    if (!q.data) return;
    const valid = Array.from(new Set(q.data.map((m) => m.question_id)));
    sessionActions.pruneReview(valid);
  }, [q.data]);

  const learningCount = all.filter((m) => m.status === "learning").length;
  const rows = useMemo(() => {
    const k = kw.trim().toLowerCase();
    return all.filter(
      (m) =>
        (status === "all" || m.status === status) &&
        (!setTitle || m.set_title === setTitle) &&
        (!k || m.question.stem.toLowerCase().includes(k)),
    );
  }, [all, status, setTitle, kw]);
  const sets = useMemo(() => Array.from(new Set(all.map((m) => m.set_title))), [all]);

  /* 所有计数、按钮和创建都以完整清单换算出的有效、去重题目 ID 为准，不随当前筛选变化。 */
  const byQuestionId = useMemo(() => new Map(all.map((m) => [m.question_id, m])), [all]);
  const validSelectedIds = useMemo(() => {
    const seen = new Set<number>();
    const out: number[] = [];
    for (const id of session.reviewSelected) {
      if (seen.has(id) || !byQuestionId.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }, [session.reviewSelected, byQuestionId]);
  const selectedSet = useMemo(() => new Set(validSelectedIds), [validSelectedIds]);
  const selectedQuestions = useMemo(
    () => validSelectedIds.map((id) => byQuestionId.get(id)).filter((m): m is NonNullable<typeof m> => Boolean(m)),
    [validSelectedIds, byQuestionId],
  );
  const rowQuestionIds = useMemo(() => new Set(rows.map((m) => m.question_id)), [rows]);
  const outsideCount = useMemo(
    () => selectedQuestions.filter((m) => !rowQuestionIds.has(m.question_id)).length,
    [selectedQuestions, rowQuestionIds],
  );
  const selectedCount = validSelectedIds.length;

  const presets = useMemo(() => {
    const raw = settingsQ.data?.timer_presets;
    if (!Array.isArray(raw)) return [];
    const seen = new Set<number>();
    const out: number[] = [];
    for (const n of raw) {
      if (typeof n !== "number" || !isValidCustomMinutes(n) || seen.has(n)) continue;
      seen.add(n);
      out.push(n);
    }
    return out.sort((a, b) => a - b);
  }, [settingsQ.data]);
  const currentPreset = timerChoice.startsWith("p:") ? Number(timerChoice.slice(2)) : null;
  const presetOptions =
    currentPreset != null && isValidCustomMinutes(currentPreset) && !presets.includes(currentPreset)
      ? [...presets, currentPreset].sort((a, b) => a - b)
      : presets;
  const parsedCustom = parseCustomMinutes(custom);
  const timerValid = timerChoice !== "custom" || parsedCustom.ok;
  let minutes = 0;
  if (timerChoice === "custom") minutes = parsedCustom.ok ? parsedCustom.minutes : 0;
  else if (timerChoice.startsWith("p:")) minutes = Number(timerChoice.slice(2));
  const canCreate = selectedCount > 0 && timerValid && !busy;

  useEffect(() => {
    if (listOpen && selectedCount === 0) setListOpen(false);
  }, [listOpen, selectedCount]);

  function setActionError(error: ActionError) {
    setErrors((prev) => [...prev.filter((x) => x.key !== error.key), error]);
  }

  function clearActionError(key: string) {
    setErrors((prev) => (prev.some((x) => x.key === key) ? prev.filter((x) => x.key !== key) : prev));
  }

  async function review() {
    if (busy) return;
    const ids = validSelectedIds.slice();
    if (!ids.length || !timerValid) return;
    setBusy(true);
    try {
      let attemptId: number;
      try {
        attemptId = await api.createAttempt({
          questionIds: ids,
          mode: "review",
          title: `复练 · ${ids.length} 题`,
          timeLimit: minutes,
        });
      } catch (e) {
        const message = "创建复练失败：" + errorText(e);
        setActionError({ key: "create", kind: "create", message });
        toast.error(message);
        return;
      }
      sessionActions.clearReview();
      setListOpen(false);
      clearActionError("create");
      try {
        await syncAttemptQueries(qc);
      } catch {
        /* 练习已创建成功；缓存刷新失败不阻断进入，后续页面会重新读取记录。 */
      }
      nav(`/exam/${attemptId}`, { state: { from: location.pathname + location.search } });
    } finally {
      setBusy(false);
    }
  }

  async function applyStatus(mistakeId: number, questionId: number, next: "mastered" | "learning") {
    if (pendingMistakes.has(mistakeId)) return;
    const key = `${next === "mastered" ? "master" : "restore"}:${mistakeId}`;
    setPendingMistakes((prev) => new Set(prev).add(mistakeId));
    try {
      try {
        await api.setMistakeStatus(mistakeId, next);
      } catch (e) {
        const actionLabel = next === "mastered" ? "标为已掌握" : "恢复待复练";
        const message = `${actionLabel}失败：${errorText(e)}`;
        setActionError({
          key,
          kind: next === "mastered" ? "master" : "restore",
          mistakeId,
          questionId,
          message,
        });
        toast.error(message);
        return;
      }
      if (next === "mastered") {
        /* 只移除用户刚刚标为已掌握的这道题；恢复待复练不动当前选择。 */
        sessionActions.removeReview(questionId);
        toast.success("已标为已掌握");
      } else {
        toast.success("已恢复待复练");
      }
      clearActionError(key);
      try {
        await qc.invalidateQueries({ queryKey: ["mistakes"] });
      } catch {
        /* 状态已写入；刷新失败时保留旧列表，下一次进入或重试会重新读取。 */
      }
    } finally {
      setPendingMistakes((prev) => {
        const n = new Set(prev);
        n.delete(mistakeId);
        return n;
      });
    }
  }

  function retryError(err: ActionError) {
    if (err.kind === "create") {
      void review();
      return;
    }
    if (err.mistakeId == null || err.questionId == null) return;
    void applyStatus(err.mistakeId, err.questionId, err.kind === "master" ? "mastered" : "learning");
  }

  return (
    <main className="page mistakes-page" data-has-selection={selectedCount > 0 ? "true" : "false"}>
      <div className="page-head">
        <div>
          <h1>复练清单</h1>
          {q.data ? <div className="sub">{learningCount} 题待复练</div> : null}
        </div>
        <div className="acts mistakes-acts">
          <Button onClick={() => nav("/bank")}>去选题</Button>
          <div className="mistakes-timing">
            <label className="mistakes-timer">
              <span>计时</span>
              <select className="select" aria-label="计时" value={timerChoice} onChange={(e) => setTimerChoice(e.target.value)}>
                <option value="unlimited">不限时</option>
                {presetOptions.map((n) => (
                  <option key={n} value={`p:${n}`}>{n} 分钟</option>
                ))}
                <option value="custom">自定义</option>
              </select>
            </label>
            {timerChoice === "custom" ? (
              <input
                className="input mistakes-custom"
                value={custom}
                onChange={(e) => setCustom(e.target.value)}
                placeholder="分钟数"
                inputMode="numeric"
                aria-label="自定义分钟数"
                aria-invalid={!parsedCustom.ok}
              />
            ) : null}
            {timerChoice === "custom" && !parsedCustom.ok ? (
              <span className="mistakes-timer-error" role="alert">{parsedCustom.message}</span>
            ) : null}
            <Button
              variant="primary"
              onClick={() => void review()}
              disabled={!canCreate}
              aria-busy={busy || undefined}
            >
              {busy ? <Loader2 size={15} className="spin" aria-hidden="true" /> : <Play size={15} aria-hidden="true" />}
              {selectedCount ? `复练 ${selectedCount}` : "复练"}
            </Button>
          </div>
        </div>
      </div>

      {errors.length > 0 ? (
        <div className="mistakes-errors">
          {errors.map((err) => {
            const retrying = err.kind === "create" ? busy : err.mistakeId != null && pendingMistakes.has(err.mistakeId);
            const retryDisabled = err.kind === "create" ? !canCreate : err.mistakeId == null || retrying;
            return (
              <div key={err.key} className="mistakes-error-panel" role="alert">
                <div className="mistakes-error-text">
                  <AlertCircle size={15} aria-hidden="true" />
                  <span>{err.message}</span>
                </div>
                <div className="hstack" style={{ gap: 6 }}>
                  <Button size="sm" variant="soft" onClick={() => retryError(err)} disabled={retryDisabled}>
                    <RefreshCw size={14} aria-hidden="true" /> {retrying ? "正在重试…" : "重试"}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => clearActionError(err.key)}
                    aria-label={`关闭错误提示：${err.message}`}
                  >
                    关闭
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      <div className="toolbar" style={{ marginBottom: 18 }}>
        <div className="seg" role="group" aria-label="筛选状态">
          {([["learning", "待复练"], ["mastered", "已掌握"], ["all", "全部"]] as ["learning" | "mastered" | "all", string][]).map(([k, label]) => (
            <button key={k} data-on={status === k} onClick={() => setStatus(k)}>{label}</button>
          ))}
        </div>
        <select className="select" style={{ width: 200 }} aria-label="所属试卷" value={setTitle} onChange={(e) => setSetTitle(e.target.value)}>
          <option value="">全部试卷</option>
          {sets.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        <div style={{ position: "relative", width: 220 }}>
          <Search size={15} style={{ position: "absolute", left: 12, top: 12, color: "var(--text-3)" }} />
          <input className="input" style={{ paddingLeft: 34 }} aria-label="搜索题干" value={kw} onChange={(e) => setKw(e.target.value)} placeholder="搜题干" />
        </div>
      </div>

      {q.isError && q.data ? (
        <div className="mistakes-error-panel" role="alert">
          <div className="mistakes-error-text">
            <AlertCircle size={15} aria-hidden="true" />
            <span>刷新复练清单失败：{errorText(q.error)}。当前显示上次读取的内容。</span>
          </div>
          <Button size="sm" variant="soft" onClick={() => void q.refetch()} disabled={q.isFetching}>
            <RefreshCw size={14} aria-hidden="true" /> {q.isFetching ? "正在重试…" : "重试"}
          </Button>
        </div>
      ) : null}

      {q.isPending ? (
        <div className="empty" role="status">
          <Loader2 size={22} className="spin" aria-hidden="true" />
          <div style={{ marginTop: 8 }}>正在读取复练清单…</div>
        </div>
      ) : q.isError && !q.data ? (
        <div className="empty" role="alert">
          <div>复练清单读取失败</div>
          {q.error ? <div className="small muted" style={{ marginTop: 6 }}>{errorText(q.error)}</div> : null}
          <Button size="sm" style={{ marginTop: 12 }} onClick={() => void q.refetch()} disabled={q.isFetching}>
            <RefreshCw size={14} aria-hidden="true" /> {q.isFetching ? "正在重试…" : "重试"}
          </Button>
        </div>
      ) : all.length === 0 ? (
        <Empty>
          <NotebookPen size={22} />
          <div style={{ marginTop: 8 }}>复练清单还是空的。</div>
          <div className="small muted" style={{ marginTop: 6 }}>在练习结果或题库里加入题目。</div>
        </Empty>
      ) : rows.length === 0 ? (
        <Empty>
          <NotebookPen size={22} />
          <div style={{ marginTop: 8 }}>没有符合条件的题目。</div>
          {selectedCount > 0 ? <div className="small muted" style={{ marginTop: 6 }}>已勾选的题目仍保留，可继续开练或查看已选清单。</div> : null}
        </Empty>
      ) : (
        <div className="list">
          {rows.map((m) => {
            const expanded = open.has(m.id);
            const checked = selectedSet.has(m.question_id);
            const pending = pendingMistakes.has(m.id);
            return (
              <div key={m.id} className="tile" data-selected={checked} style={{ gap: 10 }}>
                <div className="hstack" style={{ gap: 10, flexWrap: "wrap" }}>
                  <input
                    type="checkbox"
                    className="checkbox"
                    checked={checked}
                    onChange={() => sessionActions.toggleReview(m.question_id)}
                    aria-label="选择这道题"
                  />
                  <span className="q-no">{m.question.number}</span>
                  <Chip>{qtypeLabel(m.question.qtype)}</Chip>
                  <span style={{ fontWeight: 600, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: "0 1 auto", maxWidth: 560 }}>
                    {m.question.stem}
                  </span>
                  <div className="grow" />
                  <Chip>{m.set_title}</Chip>
                  {m.manual_added ? <Chip>手动收录</Chip> : null}
                  {m.wrong_count > 0 ? <Chip tone="warn">做错 {m.wrong_count} 次</Chip> : null}
                  <Button size="sm" variant="ghost" onClick={() => setOpen((p) => { const n = new Set(p); if (n.has(m.id)) n.delete(m.id); else n.add(m.id); return n; })}>
                    <ChevronDown size={14} style={{ transform: expanded ? "rotate(180deg)" : undefined }} /> {expanded ? "收起" : "详情"}
                  </Button>
                  {m.status === "mastered" ? (
                    <Button size="sm" variant="ghost" disabled={pending} onClick={() => void applyStatus(m.id, m.question_id, "learning")}>
                      <ChevronDown size={14} /> {pending ? "处理中…" : "恢复待复练"}
                    </Button>
                  ) : (
                    <Button size="sm" variant="ghost" disabled={pending} onClick={() => void applyStatus(m.id, m.question_id, "mastered")}>
                      <CheckCircle2 size={14} /> {pending ? "处理中…" : "已掌握"}
                    </Button>
                  )}
                </div>
                {expanded ? (
                  <div className="vstack" style={{ gap: 8, paddingLeft: 30 }}>
                    <div className="answer-box correct">
                      <div className="label">正确答案</div>
                      <div className="value" dangerouslySetInnerHTML={{ __html: richTextHtml(answerText(m.question.answer), true) }} />
                    </div>
                    {m.question.explanation ? <div className="small" style={{ color: "var(--text-2)", lineHeight: 1.85 }} dangerouslySetInnerHTML={{ __html: richTextHtml(m.question.explanation, true) }} /> : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}

      {selectedCount > 0 ? (
        <div className="mistakes-reviewbar" role="region" aria-label="复练已选汇总">
          <span className="mistakes-reviewbar-count">已选 {selectedCount} 题，含筛选外 {outsideCount} 题</span>
          <div className="grow" />
          <Button size="sm" variant="soft" onClick={() => setListOpen(true)}>查看已选清单</Button>
        </div>
      ) : null}

      <Modal open={listOpen} onClose={() => setListOpen(false)} title={`已选题目（${selectedCount}）`} width={720}>
        {selectedQuestions.length === 0 ? (
          <div className="small muted">还没有选择题目。</div>
        ) : (
          <div className="vstack" style={{ gap: 10 }}>
            <div className="small muted">切换筛选不会清空勾选；筛选外的题目也会进入复练。</div>
            <div className="vstack" style={{ gap: 8 }}>
              {selectedQuestions.map((m) => {
                const outside = !rowQuestionIds.has(m.question_id);
                return (
                  <div key={m.question_id} className="tile mistakes-picked-row" style={{ gap: 6 }}>
                    <div className="hstack" style={{ gap: 8, flexWrap: "wrap" }}>
                      <span className="q-no">{m.question.number}</span>
                      <span className="mistakes-picked-stem">{m.question.stem}</span>
                      <Chip>{m.set_title}</Chip>
                      <Chip tone={outside ? "warn" : "accent"}>{outside ? "筛选外" : "当前筛选内"}</Chip>
                      <Button size="sm" variant="ghost" onClick={() => sessionActions.removeReview(m.question_id)}>移除</Button>
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="form-actions" style={{ justifyContent: "space-between", marginTop: 0 }}>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  sessionActions.clearReview();
                  setListOpen(false);
                }}
              >
                清空已选
              </Button>
              <Button size="sm" onClick={() => setListOpen(false)}>完成</Button>
            </div>
          </div>
        )}
      </Modal>
    </main>
  );
}
