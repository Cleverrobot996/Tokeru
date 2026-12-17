import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Play } from "lucide-react";
import { toast } from "sonner";
import { api } from "../lib/api";
import { isValidCustomMinutes, MAX_TIMER_MINUTES } from "../lib/timer";
import type { AttemptSummary, SetSummary } from "../lib/types";
import { Button, Modal } from "./ui";

type Timing = "recommended" | "unlimited" | "custom";

export default function StartPracticeDialog({
  open,
  set,
  draft,
  onClose,
  onStarted,
}: {
  open: boolean;
  set: Pick<SetSummary, "id" | "title" | "duration_minutes" | "question_count" | "total_points"> | null;
  draft?: AttemptSummary | null;
  onClose: () => void;
  onStarted: (attemptId: number) => void;
}) {
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ["settings"], queryFn: api.getSettings, enabled: open });
  const [timing, setTiming] = useState<Timing>("recommended");
  const [custom, setCustom] = useState("30");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open || !set) return;
    setBusy(false);
    setCustom(String(settings.data?.default_timer || 30));
    setTiming(set.duration_minutes && set.duration_minutes > 0 ? "recommended" : "unlimited");
  }, [open, set, settings.data?.default_timer]);

  if (!set) return null;
  const suggested = set.duration_minutes && set.duration_minutes > 0 ? Math.min(Math.round(set.duration_minutes), MAX_TIMER_MINUTES) : 0;
  const minutes = timing === "recommended" ? suggested : timing === "custom" ? Math.round(Number(custom)) : 0;
  const valid = timing !== "custom" || isValidCustomMinutes(minutes);

  async function start() {
    if (!set || busy) return;
    if (!valid) {
      toast.error("请输入 1–1440 分钟");
      return;
    }
    setBusy(true);
    try {
      const next = draft
        ? await api.restartAttempt({ attemptId: draft.id, setId: set.id, title: set.title, timeLimit: minutes })
        : await api.createAttempt({ setId: set.id, mode: "exam", title: set.title, timeLimit: minutes });
      void qc.invalidateQueries({ queryKey: ["records"] });
      onStarted(next);
    } catch (e) {
      toast.error("开始失败：" + (e instanceof Error ? e.message : String(e)));
      setBusy(false);
    }
  }

  return (
    <Modal open={open} onClose={() => { if (!busy) onClose(); }} title={draft ? "重新开始练习" : "开始练习"} width={520}>
      <div style={{ display: "grid", gap: 14 }}>
        <div>
          <div style={{ fontWeight: 650 }}>{set.title}</div>
          <div className="small muted">{set.question_count} 题 · {set.total_points} 分 · 整卷练习</div>
        </div>
        {draft ? (
          <div className="small" style={{ color: "var(--warn)" }}>
            上次已答 {draft.answered_count}/{draft.question_count}，重新开始会清除上次作答。
          </div>
        ) : null}
        <div className="field">
          <label>计时</label>
          <div className="seg" role="group" aria-label="计时">
            {suggested ? (
              <button type="button" data-on={timing === "recommended"} onClick={() => setTiming("recommended")}>
                本卷建议 {suggested} 分钟
              </button>
            ) : null}
            <button type="button" data-on={timing === "unlimited"} onClick={() => setTiming("unlimited")}>不限时</button>
            <button type="button" data-on={timing === "custom"} onClick={() => setTiming("custom")}>自定义</button>
          </div>
        </div>
        {timing === "custom" ? (
          <label className="field">
            <span>分钟</span>
            <input
              className="input"
              inputMode="numeric"
              value={custom}
              onChange={(e) => setCustom(e.target.value.replace(/[^0-9]/g, ""))}
              placeholder="分钟数"
              aria-label="自定义分钟数"
            />
          </label>
        ) : null}
        <div className="form-actions" style={{ justifyContent: "flex-end" }}>
          <Button onClick={onClose} disabled={busy}>取消</Button>
          <Button variant="primary" onClick={() => void start()} disabled={busy || !valid}>
            <Play size={15} /> {busy ? "正在开始…" : draft ? "清除并重新开始" : "开始练习"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
