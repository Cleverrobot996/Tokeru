import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, Play, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { api } from "../lib/api";
import { MAX_TIMER_MINUTES, parseCustomMinutes } from "../lib/timer";
import { syncAttemptQueries } from "../lib/querySync";
import type { AttemptSummary, SetSummary } from "../lib/types";
import { Button, Modal } from "./ui";

type Timing = "recommended" | "unlimited" | "custom";

function shortWhen(value: string | null): string {
  if (!value) return "—";
  const d = new Date(value.replace(" ", "T"));
  if (Number.isNaN(d.getTime())) return value;
  const pad = (n: number) => String(n).padStart(2, "0");
  return (d.getMonth() + 1) + "月" + d.getDate() + "日 " + pad(d.getHours()) + ":" + pad(d.getMinutes());
}

export default function StartPracticeDialog({
  open,
  set,
  draft,
  skipDraftCheck = false,
  onClose,
  onStarted,
}: {
  open: boolean;
  set: Pick<SetSummary, "id" | "title" | "duration_minutes" | "question_count" | "total_points"> | null;
  /** 从「重新开始」进入时传入要清除的旧草稿；普通开练不传。 */
  draft?: AttemptSummary | null;
  /** 调用方已经自行检查过同卷草稿时跳过二次查询，避免重复弹选择层。 */
  skipDraftCheck?: boolean;
  onClose: () => void;
  onStarted: (attemptId: number) => void;
}) {
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ["settings"], queryFn: api.getSettings, enabled: open });
  const draftsQ = useQuery({
    queryKey: ["records", "drafts", "exam", set?.id],
    queryFn: () => api.listDrafts({ setId: set!.id, mode: "exam" }),
    enabled: open && !!set && !draft && !skipDraftCheck,
  });
  const [timing, setTiming] = useState<Timing>("recommended");
  const [custom, setCustom] = useState("30");
  const [busy, setBusy] = useState(false);
  const [startNew, setStartNew] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open || !set) return;
    setBusy(false);
    setStartNew(false);
    setError("");
    setCustom(String(settings.data?.default_timer || 30));
    setTiming(set.duration_minutes && set.duration_minutes > 0 ? "recommended" : "unlimited");
  }, [open, set, settings.data?.default_timer]);

  if (!set) return null;
  const suggested = set.duration_minutes && set.duration_minutes > 0
    ? Math.min(Math.round(set.duration_minutes), MAX_TIMER_MINUTES)
    : 0;
  const parsedCustom = parseCustomMinutes(custom);
  const valid = timing !== "custom" || parsedCustom.ok;
  const minutes = timing === "recommended" ? suggested : timing === "custom" ? (parsedCustom.ok ? parsedCustom.minutes : 0) : 0;
  const existingDrafts = !draft && !startNew && draftsQ.isSuccess && (draftsQ.data?.length ?? 0) > 0 ? draftsQ.data ?? [] : [];

  async function start() {
    if (!set || busy) return;
    if (!valid) return;
    setBusy(true);
    setError("");
    try {
      const next = draft
        ? await api.restartAttempt({ attemptId: draft.id, setId: set.id, title: set.title, timeLimit: minutes })
        : await api.createAttempt({ setId: set.id, mode: "exam", title: set.title, timeLimit: minutes });
      await syncAttemptQueries(qc);
      onStarted(next);
    } catch (e) {
      const message = "开始失败：" + (e instanceof Error ? e.message : String(e));
      setError(message);
      toast.error(message);
      setBusy(false);
    }
  }

  function titleForRestart() {
    return "重新开始练习";
  }

  let body;
  if (!draft && !skipDraftCheck && !startNew && draftsQ.isPending) {
    body = (
      <div className="vstack" style={{ gap: 12 }}>
        <div className="small muted" role="status"><Loader2 size={14} className="spin" /> 正在查找进度…</div>
        <div className="form-actions" style={{ justifyContent: "flex-end" }}>
          <Button onClick={onClose} data-autofocus>取消</Button>
        </div>
      </div>
    );
  } else if (!draft && !skipDraftCheck && !startNew && draftsQ.isError) {
    body = (
      <div className="vstack" style={{ gap: 12 }}>
        <div role="alert" style={{ color: "var(--bad)" }}>读取未完成练习失败：{String(draftsQ.error instanceof Error ? draftsQ.error.message : draftsQ.error)}</div>
        <div className="form-actions" style={{ justifyContent: "flex-end" }}>
          <Button onClick={onClose} data-autofocus>取消</Button>
          <Button variant="primary" onClick={() => void draftsQ.refetch()}><RefreshCw size={14} /> 重试</Button>
        </div>
      </div>
    );
  } else if (existingDrafts.length > 0) {
    body = (
      <div className="vstack" style={{ gap: 12 }}>
        <div className="small muted">这份试卷还有未完成的练习，先继续原来的进度，或者另开一份。</div>
        <div className="vstack" style={{ gap: 8 }}>
          {existingDrafts.map((item, index) => (
            <div key={item.id} className="tile" style={{ gap: 4 }}>
              <div className="hstack" style={{ flexWrap: "wrap" }}>
                <b>{item.question_count} 题</b>
                {existingDrafts.length > 1 ? <span className="small muted">第 {index + 1} 份</span> : null}
                <span className="small muted">开始于 {shortWhen(item.started_at)}</span>
                <span className="small muted">已答 {item.answered_count}/{item.question_count}</span>
              </div>
              <div className="hstack">
                <Button size="sm" variant="primary" onClick={() => onStarted(item.id)}>继续已有练习</Button>
              </div>
            </div>
          ))}
        </div>
        <div className="form-actions" style={{ justifyContent: "flex-end" }}>
          <Button onClick={onClose} data-autofocus>取消</Button>
          <Button onClick={() => setStartNew(true)}>另开一次</Button>
        </div>
      </div>
    );
  } else {
    body = (
      <div style={{ display: "grid", gap: 14 }}>
        <div>
          <div style={{ fontWeight: 650 }}>{set.title}</div>
          <div className="small muted">{set.question_count} 题 · {set.total_points} 分 · 整卷练习</div>
        </div>
        {startNew ? (
          <div className="small" style={{ color: "var(--warn)" }}>另开一次将采用当前题库版本，并新建一份练习。</div>
        ) : null}
        {draft ? (
          <div className="small" style={{ color: "var(--warn)" }} role="alert">
            将清除这次练习的 {draft.answered_count} 道作答，重新开始后无法恢复。
          </div>
        ) : null}
        <div className="field">
          <label>计时</label>
          <div className="seg" role="group" aria-label="计时">
            {suggested ? (
              <button type="button" data-on={timing === "recommended"} onClick={() => { setTiming("recommended"); setError(""); }}>
                本卷建议 {suggested} 分钟
              </button>
            ) : null}
            <button type="button" data-on={timing === "unlimited"} onClick={() => { setTiming("unlimited"); setError(""); }}>不限时</button>
            <button type="button" data-on={timing === "custom"} onClick={() => { setTiming("custom"); setError(""); }}>自定义</button>
          </div>
        </div>
        {timing === "custom" ? (
          <label className="field">
            <span>分钟</span>
            <input
              className="input"
              inputMode="numeric"
              value={custom}
              onChange={(e) => { setCustom(e.target.value); setError(""); }}
              placeholder="1–1440 的整数"
              aria-label="自定义分钟数"
              aria-invalid={!parsedCustom.ok}
              aria-describedby="start-custom-error"
            />
            {!parsedCustom.ok ? (
              <span id="start-custom-error" className="small" style={{ color: "var(--bad)" }} role="alert">{parsedCustom.message}</span>
            ) : null}
          </label>
        ) : null}
        {error ? <div className="small" style={{ color: "var(--bad)" }} role="alert">{error}</div> : null}
        <div className="form-actions" style={{ justifyContent: "flex-end" }}>
          {startNew ? <Button variant="ghost" onClick={() => setStartNew(false)} disabled={busy}>返回草稿列表</Button> : null}
          <Button onClick={onClose} disabled={busy} data-autofocus>取消</Button>
          <Button variant="primary" onClick={() => void start()} disabled={busy || !valid}>
            <Play size={15} /> {busy ? "正在开始…" : draft ? "清除并重新开始" : "开始练习"}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <Modal open={open} onClose={() => { if (!busy) onClose(); }} title={draft ? titleForRestart() : "开始练习"} width={520}>
      {body}
    </Modal>
  );
}
