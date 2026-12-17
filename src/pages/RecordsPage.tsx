import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarDays, CheckSquare, ChevronRight, Clock3, Loader2, Play, Square, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import { api } from "../lib/api";
import { Button, Chip, Empty } from "../components/ui";
import { dayTitle, elapsed, fmtDay, fmtTime, modeLabel, recentLocalRange, scoreText } from "../lib/labels";
import { isWrongForMistakes } from "../lib/attemptState";
import type { AttemptSummary } from "../lib/types";

type Preset = "all" | "7" | "30" | "custom";

const PAGE_SIZE = 50;

export default function RecordsPage() {
  const nav = useNavigate();
  const qc = useQueryClient();
  const [preset, setPreset] = useState<Preset>("all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [selecting, setSelecting] = useState(false);

  // 近 7 天 / 近 30 天按本地日历日生成边界，并直接交给后端筛选；自定义日期原样使用。
  const bounds = useMemo(() => {
    if (preset === "custom") return { from, to };
    if (preset === "all") return { from: "", to: "" };
    return recentLocalRange(Number(preset));
  }, [preset, from, to]);

  useEffect(() => {
    setPicked(new Set());
  }, [bounds.from, bounds.to]);

  const q = useInfiniteQuery({
    queryKey: ["records", bounds.from, bounds.to],
    queryFn: ({ pageParam }) =>
      api.listRecords({
        from: bounds.from || undefined,
        to: bounds.to || undefined,
        limit: PAGE_SIZE,
        offset: pageParam,
      }),
    initialPageParam: 0,
    getNextPageParam: (last, all) => {
      const loaded = all.reduce((sum, page) => sum + page.records.length, 0);
      return loaded < last.total ? loaded : undefined;
    },
  });

  const rows: AttemptSummary[] = useMemo(() => q.data?.pages.flatMap((p) => p.records) ?? [], [q.data]);
  const total = q.data?.pages[0]?.total ?? 0;

  const groups = useMemo(() => {
    const m = new Map<string, AttemptSummary[]>();
    for (const r of rows) {
      const d = fmtDay(r.finished_at ?? r.started_at);
      const arr = m.get(d) ?? [];
      arr.push(r);
      m.set(d, arr);
    }
    return Array.from(m.entries());
  }, [rows]);

  function toggle(id: number) {
    setPicked((prev) => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  }

  async function toggleAll() {
    if (selecting) return;
    if (picked.size === total && total > 0) {
      setPicked(new Set());
      return;
    }
    setSelecting(true);
    try {
      // 全选范围是当前筛选条件下的全部记录，而不只是已经加载的这一页。
      const ids = await api.listRecordIds(bounds.from || undefined, bounds.to || undefined);
      setPicked(new Set(ids));
    } catch (e) {
      toast.error(`读取筛选结果失败：${e}`);
    } finally {
      setSelecting(false);
    }
  }

  async function removeOne(id: number) {
    if (!window.confirm("删除这条练习记录？题目和复练清单不受影响。")) return;
    await api.deleteAttempt(id);
    toast.success("记录已删除");
    setPicked((p) => { const n = new Set(p); n.delete(id); return n; });
    await qc.invalidateQueries({ queryKey: ["records"] });
  }

  async function removePicked() {
    const ids = Array.from(picked);
    if (!ids.length) return;
    if (!window.confirm(`删除选中的 ${ids.length} 条练习记录？题目和复练清单不受影响。`)) return;
    setBusy(true);
    try {
      for (const id of ids) await api.deleteAttempt(id);
      toast.success(`已删除 ${ids.length} 条记录`);
      setPicked(new Set());
      await qc.invalidateQueries({ queryKey: ["records"] });
    } catch (e) {
      toast.error(`删除失败：${e}`);
    } finally {
      setBusy(false);
    }
  }

  async function collectWrong() {
    const ids = Array.from(picked);
    if (!ids.length) return;
    setBusy(true);
    try {
      // 只有已作答且已判为 0 分的题算错题；待评、部分得分和未答不自动收录。
      // 以练习记录为幂等键：同一条记录重复收录不增加错误次数，不同练习再次做错才累加。
      const touched = new Set<number>();
      for (const id of ids) {
        const d = await api.getAttempt(id);
        const wrong = Array.from(new Set(d.questions.filter(isWrongForMistakes).map((qq) => qq.id)));
        if (wrong.length) {
          await api.collectMistakes(wrong, "records", id);
          for (const qid of wrong) touched.add(qid);
        }
      }
      if (!touched.size) {
        toast.message("选中的记录里没有已评零分的错题");
      } else {
        toast.success(`已收录错题：${touched.size} 题`);
      }
      setPicked(new Set());
      await qc.invalidateQueries({ queryKey: ["mistakes"] });
    } catch (e) {
      toast.error(`收录失败：${e}`);
    } finally {
      setBusy(false);
    }
  }

  const allOn = total > 0 && picked.size === total;

  return (
    <main className="page">
      <div className="page-head">
        <div>
          <h1>练习记录</h1>
          <div className="sub">
            {total} 次练习{rows.length < total ? ` · 已加载 ${rows.length} 条` : ""}
          </div>
        </div>
        <div className="acts">
          <Button onClick={() => nav("/bank")}>去选题</Button>
        </div>
      </div>

      <div className="toolbar" style={{ marginBottom: 20 }}>
        <CalendarDays size={16} className="muted" />
        {([["all", "全部"], ["7", "近 7 天"], ["30", "近 30 天"], ["custom", "自定"]] as [Preset, string][]).map(([k, label]) => (
          <Button key={k} size="sm" variant={preset === k ? "soft" : "ghost"} onClick={() => setPreset(k)}>{label}</Button>
        ))}
        {preset === "custom" ? (
          <>
            <input type="date" className="input" style={{ width: 160 }} value={from} onChange={(e) => setFrom(e.target.value)} />
            <span className="muted small">至</span>
            <input type="date" className="input" style={{ width: 160 }} value={to} onChange={(e) => setTo(e.target.value)} />
          </>
        ) : null}
        <div className="spacer" />
        <Button size="sm" variant="ghost" onClick={() => void toggleAll()} disabled={total === 0 || selecting}>
          {allOn ? <X size={14} /> : <CheckSquare size={14} />}
          {selecting ? "读取中…" : allOn ? "取消全选" : `全选筛选结果 ${total}`}
        </Button>
      </div>

      {q.isPending ? (
        <Empty><Loader2 size={18} className="spin" /> 正在读取练习记录…</Empty>
      ) : q.isError ? (
        <Empty>练习记录载入失败，请稍后重试。</Empty>
      ) : rows.length === 0 ? (
        <Empty>
          这段时间还没有练习记录。
          <div style={{ marginTop: 12 }}><Link to="/bank" style={{ color: "var(--accent)" }}>去题库开始一次练习</Link></div>
        </Empty>
      ) : (
        groups.map(([day, list]) => (
          <section className="date-group" key={day}>
            <h3>{dayTitle(day)} · {list.length} 次</h3>
            <div className="list">
              {list.map((r) => {
                const done = r.status === "submitted";
                const on = picked.has(r.id);
                return (
                  <div
                    key={r.id}
                    className="list-row"
                    style={on ? { borderColor: "var(--accent)", background: "color-mix(in srgb, var(--accent-soft) 46%, var(--surface))" } : undefined}
                  >
                    <button
                      type="button"
                      aria-label={on ? "取消选择" : "选择"}
                      onClick={() => toggle(r.id)}
                      style={{ border: 0, background: "transparent", padding: 0, color: on ? "var(--accent-strong)" : "var(--text-3)", display: "grid", placeItems: "center" }}
                    >
                      {on ? <CheckSquare size={18} /> : <Square size={18} />}
                    </button>
                    <div className="grow" style={{ minWidth: 0 }}>
                      <div className="hstack" style={{ flexWrap: "wrap", gap: 8 }}>
                        <b style={{ fontWeight: 650 }}>{r.title}</b>
                        <Chip tone="accent">{modeLabel(r.mode)}</Chip>
                        {done ? null : <Chip tone="warn">进行中</Chip>}
                      </div>
                      <div className="small muted" style={{ marginTop: 3 }}>
                        {done
                          ? `${fmtTime(r.finished_at ?? r.started_at)} · 已答 ${r.answered_count}/${r.question_count} · 用时 ${elapsed(r.started_at, r.finished_at)}`
                          : `${modeLabel(r.mode)} · 已答 ${r.answered_count}/${r.question_count} · 最近保存 ${fmtTime(r.last_saved_at ?? r.started_at)}`}
                      </div>
                    </div>
                    {done ? (
                      <div style={{ textAlign: "right", minWidth: 96, whiteSpace: "nowrap" }}>
                        <span className="score-big" style={{ fontSize: 24 }}>{scoreText(r.total_score, r.max_score)}</span>
                        <span className="small muted" style={{ marginLeft: 3 }}>分</span>
                      </div>
                    ) : null}
                    {done ? (
                      <Button size="sm" onClick={() => nav(`/attempts/${r.id}`)}>看结果 <ChevronRight size={14} /></Button>
                    ) : (
                      <Button size="sm" variant="primary" onClick={() => nav(`/exam/${r.id}`)}><Play size={14} /> 继续</Button>
                    )}
                    <Button size="sm" variant="ghost" aria-label="删除记录" title="删除记录" onClick={() => removeOne(r.id)}><Trash2 size={14} /></Button>
                  </div>
                );
              })}
            </div>
          </section>
        ))
      )}

      {q.hasNextPage ? (
        <div style={{ display: "flex", justifyContent: "center", marginTop: 18 }}>
          <Button onClick={() => void q.fetchNextPage()} disabled={q.isFetchingNextPage}>
            {q.isFetchingNextPage ? <Loader2 size={14} className="spin" /> : <Clock3 size={14} />}
            {q.isFetchingNextPage ? "加载中…" : `加载更多（已加载 ${rows.length} / ${total}）`}
          </Button>
        </div>
      ) : null}

      {picked.size > 0 ? (
        <div className="sticky-actions">
          <Clock3 size={16} className="muted" />
          <span className="small">已选 <b>{picked.size}</b> 条</span>
          <div className="spacer" />
          <Button size="sm" variant="ghost" onClick={() => setPicked(new Set())}>取消</Button>
          <Button size="sm" onClick={collectWrong} disabled={busy}>收录错题</Button>
          <Button size="sm" variant="danger" onClick={removePicked} disabled={busy}><Trash2 size={14} /> 删除所选</Button>
        </div>
      ) : null}
    </main>
  );
}
