import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarDays, CheckSquare, ChevronRight, Clock3, Loader2, Play, RefreshCw, Square, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import { api } from "../lib/api";
import { Button, Chip, Empty, Modal } from "../components/ui";
import { dayTitle, elapsed, fmtDay, fmtTime, modeLabel, recentLocalRange, scoreText } from "../lib/labels";
import { isWrongForMistakes } from "../lib/attemptState";
import type { AttemptSummary } from "../lib/types";
import { describeAttempt, useNowMs } from "../lib/attemptView";
import { clearAttemptLocalState, isSubmitPending, lastAttemptQuestionNumber } from "../lib/attemptPosition";
import { syncAttemptQueries } from "../lib/querySync";

type Preset = "all" | "7" | "30" | "custom";
type StatusFilter = "all" | "in_progress" | "pending" | "done";

const PAGE_SIZE = 50;
const STATUS_TABS: [StatusFilter, string][] = [
  ["all", "全部"],
  ["in_progress", "进行中"],
  ["pending", "待评"],
  ["done", "已完成"],
];

interface DeleteConfirm {
  ids: number[];
  inProgress: number;
  submitted: number;
  /** 打开确认框时的筛选键与选择操作序号；确认前若已变化则取消，避免删到当前范围外的记录。 */
  filterKey: string;
  opSeq: number;
  scope: { from: string; to: string; status: string | undefined };
}

interface DeleteFailure {
  id: number;
  error: string;
}

interface FilterState {
  status: StatusFilter;
  preset: Preset;
  from: string;
  to: string;
}

interface FilterRuntime {
  key: string;
  from: string;
  to: string;
  status: string | undefined;
}

function parseStatus(value: string | null): StatusFilter {
  return STATUS_TABS.some(([k]) => k === value) ? (value as StatusFilter) : "all";
}

function parsePreset(value: string | null): Preset {
  return value === "all" || value === "7" || value === "30" || value === "custom" ? value : "all";
}

function resolveBounds(preset: Preset, from: string, to: string): { from: string; to: string } {
  if (preset === "custom") return { from, to };
  if (preset === "all") return { from: "", to: "" };
  return recentLocalRange(Number(preset));
}

function runtimeFor(filter: FilterState, bounds = resolveBounds(filter.preset, filter.from, filter.to)): FilterRuntime {
  return {
    key: JSON.stringify([filter.status, filter.preset, bounds.from, bounds.to]),
    from: bounds.from,
    to: bounds.to,
    status: filter.status === "all" ? undefined : filter.status,
  };
}

/** 记录页筛选的规范 URL：状态、日期预设与自定义起止日期都可从地址恢复。 */
function filterSearchParams(filter: FilterState): URLSearchParams {
  const params = new URLSearchParams();
  if (filter.status !== "all") params.set("status", filter.status);
  params.set("range", filter.preset);
  if (filter.preset === "custom") {
    if (filter.from) params.set("from", filter.from);
    if (filter.to) params.set("to", filter.to);
  }
  return params;
}

function recordsPath(pathname: string, filter: FilterState): string {
  const qs = filterSearchParams(filter).toString();
  return qs ? `${pathname}?${qs}` : pathname;
}

export default function RecordsPage() {
  const nav = useNavigate();
  const qc = useQueryClient();
  const location = useLocation();
  const now = useNowMs(10_000);
  const [searchParams, setSearchParams] = useSearchParams();
  // 初始化从 URL 恢复筛选；Home 只带 status 而没有 range 时日期默认全部。
  const initialStatus = parseStatus(searchParams.get("status"));
  const initialPreset = parsePreset(searchParams.get("range"));
  const initialFrom = initialPreset === "custom" ? searchParams.get("from") ?? "" : "";
  const initialTo = initialPreset === "custom" ? searchParams.get("to") ?? "" : "";
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(initialStatus);
  const [preset, setPreset] = useState<Preset>(initialPreset);
  const [from, setFrom] = useState(initialFrom);
  const [to, setTo] = useState(initialTo);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState<DeleteConfirm | null>(null);
  const [preparingDelete, setPreparingDelete] = useState(false);
  const [deleteFailures, setDeleteFailures] = useState<DeleteFailure[]>([]);

  // 近 7 天 / 近 30 天按本地日历日生成边界，并直接交给后端筛选；自定义日期原样使用。
  const bounds = useMemo(() => resolveBounds(preset, from, to), [preset, from, to]);

  const statusParam = statusFilter === "all" ? undefined : statusFilter;
  const currentFilter: FilterState = { status: statusFilter, preset, from, to };
  const currentFilterKey = runtimeFor(currentFilter, bounds).key;
  const backFrom = recordsPath(location.pathname, currentFilter);

  // 异步操作（全选、准备/确认删除）用 ref 读取“此刻”的筛选条件，避免闭包里的旧值漏判。
  const filterRef = useRef<FilterRuntime | null>(null);
  if (filterRef.current === null) {
    filterRef.current = runtimeFor(currentFilter, bounds);
  }
  useEffect(() => {
    filterRef.current = runtimeFor(currentFilter, bounds);
  }, [currentFilterKey, bounds.from, bounds.to, statusParam]);

  // 选择操作序号：筛选变化、手动勾选/取消或重新全选都会递增，使在途全选请求失效。
  const selectionOpsRef = useRef(0);
  const selectingRef = useRef(false);
  const selectionFilterKeyRef = useRef<string | null>(null);
  const preparingDeleteRef = useRef(false);

  const q = useInfiniteQuery({
    queryKey: ["records", "list", bounds.from, bounds.to, statusFilter],
    queryFn: ({ pageParam }) =>
      api.listRecords({
        from: bounds.from || undefined,
        to: bounds.to || undefined,
        status: statusParam,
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
      const d = fmtDay(r.status === "submitted" ? r.finished_at ?? r.started_at : r.last_saved_at ?? r.started_at);
      const arr = m.get(d) ?? [];
      arr.push(r);
      m.set(d, arr);
    }
    return Array.from(m.entries());
  }, [rows]);

  /** 让在途全选请求失效并复位“读取中”；返回新的操作序号。 */
  function invalidateSelectAll(): number {
    selectionOpsRef.current += 1;
    selectingRef.current = false;
    setSelecting(false);
    return selectionOpsRef.current;
  }

  function changeFilter(next: FilterState, message: string) {
    if (next.status === statusFilter && next.preset === preset && next.from === from && next.to === to) return;
    filterRef.current = runtimeFor(next);
    invalidateSelectAll();
    selectionFilterKeyRef.current = null;
    if (picked.size > 0) toast.message(message);
    setPicked(new Set());
    setStatusFilter(next.status);
    setPreset(next.preset);
    setFrom(next.from);
    setTo(next.to);
    setSearchParams(filterSearchParams(next), { replace: true });
  }

  function changeStatus(next: StatusFilter) {
    changeFilter({ status: next, preset, from, to }, "筛选已变化，已清空所选记录");
  }

  function changePreset(next: Preset) {
    changeFilter({ status: statusFilter, preset: next, from, to }, "日期范围已变化，已清空所选记录");
  }

  function changeFrom(next: string) {
    changeFilter({ status: statusFilter, preset, from: next, to }, "日期范围已变化，已清空所选记录");
  }

  function changeTo(next: string) {
    changeFilter({ status: statusFilter, preset, from, to: next }, "日期范围已变化，已清空所选记录");
  }

  function toggle(id: number) {
    // 手动逐条勾选/取消后，旧的全选响应不能覆盖用户的新选择。
    invalidateSelectAll();
    selectionFilterKeyRef.current = filterRef.current?.key ?? currentFilterKey;
    setPicked((prev) => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  }

  function cancelSelection() {
    invalidateSelectAll();
    selectionFilterKeyRef.current = null;
    setPicked(new Set());
  }

  async function toggleAll() {
    // 重新全选也开启新一轮操作序号，之前的在途请求全部作废。
    const requestSeq = invalidateSelectAll();
    if (picked.size === total && total > 0) {
      selectionFilterKeyRef.current = null;
      setPicked(new Set());
      return;
    }
    const requestFilter = filterRef.current as FilterRuntime;
    selectingRef.current = true;
    setSelecting(true);
    try {
      // 全选范围是当前日期与状态筛选条件下的全部记录，而不只是已经加载的这一页。
      const ids = await api.listRecordIds(
        requestFilter.from || undefined,
        requestFilter.to || undefined,
        requestFilter.status,
      );
      if (selectionOpsRef.current !== requestSeq || filterRef.current?.key !== requestFilter.key) return;
      selectionFilterKeyRef.current = requestFilter.key;
      setPicked(new Set(ids));
    } catch (e) {
      if (selectionOpsRef.current !== requestSeq || filterRef.current?.key !== requestFilter.key) return;
      toast.error(`读取筛选结果失败：${e}`);
    } finally {
      if (selectionOpsRef.current === requestSeq) {
        selectingRef.current = false;
        setSelecting(false);
      }
    }
  }

  function askRemoveOne(row: AttemptSummary) {
    const opSeq = invalidateSelectAll();
    const runtime = filterRef.current as FilterRuntime;
    setDeleteConfirm({
      ids: [row.id],
      inProgress: row.status === "in_progress" ? 1 : 0,
      submitted: row.status === "submitted" ? 1 : 0,
      filterKey: runtime.key,
      opSeq,
      scope: { from: runtime.from, to: runtime.to, status: runtime.status },
    });
  }

  function cancelScopeChanged(prepFilterKey: string, opSeq: number): boolean {
    if (filterRef.current?.key !== prepFilterKey) {
      toast.message("筛选已变化，已取消本次删除");
      return true;
    }
    if (selectionOpsRef.current !== opSeq) {
      toast.message("所选记录已变化，请重新操作");
      return true;
    }
    return false;
  }

  async function askRemovePicked() {
    const ids = Array.from(picked);
    if (!ids.length || preparingDeleteRef.current) return;
    const prepFilter = filterRef.current as FilterRuntime;
    const opSeq = invalidateSelectAll();
    if (selectionFilterKeyRef.current !== prepFilter.key) {
      selectionFilterKeyRef.current = null;
      setPicked(new Set());
      toast.message("筛选已变化，已取消本次删除");
      return;
    }
    preparingDeleteRef.current = true;
    setPreparingDelete(true);
    try {
      let inProgress = 0;
      let submitted = 0;
      const resolved: number[] = [];
      for (const id of ids) {
        if (cancelScopeChanged(prepFilter.key, opSeq)) return;
        const cached = rows.find((r) => r.id === id);
        let status = cached?.status;
        if (!status) {
          try {
            const detail = await api.getAttempt(id);
            status = detail.status;
          } catch {
            continue;
          }
        }
        if (status === "in_progress") inProgress += 1;
        else if (status === "submitted") submitted += 1;
        resolved.push(id);
      }
      if (cancelScopeChanged(prepFilter.key, opSeq)) return;
      const count = inProgress + submitted;
      if (count === 0) {
        toast.message("所选记录已经不存在");
        selectionFilterKeyRef.current = null;
        setPicked(new Set());
        await syncAttemptQueries(qc);
        return;
      }
      setDeleteConfirm({
        ids: resolved,
        inProgress,
        submitted,
        filterKey: prepFilter.key,
        opSeq,
        scope: { from: prepFilter.from, to: prepFilter.to, status: prepFilter.status },
      });
    } finally {
      preparingDeleteRef.current = false;
      setPreparingDelete(false);
    }
  }

  async function confirmRemove() {
    if (!deleteConfirm || busy) return;
    const confirm = deleteConfirm;
    const filterNow = filterRef.current as FilterRuntime;
    if (filterNow.key !== confirm.filterKey) {
      setDeleteConfirm(null);
      toast.message("筛选范围已变化，已取消本次删除");
      return;
    }
    if (selectionOpsRef.current !== confirm.opSeq) {
      setDeleteConfirm(null);
      toast.message("所选记录已变化，已取消本次删除");
      return;
    }
    setBusy(true);
    try {
      // 确认前按“当前筛选条件”再向后端核对一次完整范围（跨页），范围变化则一条都不删。
      let currentIds: unknown;
      try {
        currentIds = await api.listRecordIds(
          filterNow.from || undefined,
          filterNow.to || undefined,
          filterNow.status,
        );
      } catch (e) {
        const message = `核对当前筛选范围失败，未删除任何记录：${e}`;
        setDeleteConfirm(null);
        setDeleteFailures((prev) => {
          const next = [...prev];
          for (const id of confirm.ids) {
            const item = { id, error: message };
            const idx = next.findIndex((f) => f.id === id);
            if (idx >= 0) next[idx] = item;
            else next.push(item);
          }
          return next;
        });
        toast.error(message);
        return;
      }
      if (filterRef.current?.key !== confirm.filterKey) {
        setDeleteConfirm(null);
        toast.message("筛选范围已变化，已取消本次删除");
        return;
      }
      if (selectionOpsRef.current !== confirm.opSeq) {
        setDeleteConfirm(null);
        toast.message("所选记录已变化，已取消本次删除");
        return;
      }
      const currentSet = new Set(Array.isArray(currentIds) ? (currentIds as number[]) : []);
      const missing = confirm.ids.filter((id) => !currentSet.has(id));
      if (missing.length > 0) {
        const missingSet = new Set(missing);
        setPicked((prev) => {
          const next = new Set<number>();
          for (const id of prev) {
            if (!missingSet.has(id)) next.add(id);
          }
          return next;
        });
        setDeleteConfirm(null);
        toast.message("当前筛选范围已变化，已取消本次删除");
        return;
      }

      const succeeded: number[] = [];
      const failed: DeleteFailure[] = [];
      for (const id of confirm.ids) {
        try {
          await api.deleteAttempt(id);
          clearAttemptLocalState(id);
          succeeded.push(id);
        } catch (e) {
          // 单条失败不阻断其余删除；逐条记录成功与失败，失败项留待重试。
          failed.push({ id, error: String(e) });
        }
      }
      const succeededSet = new Set(succeeded);
      const filterStillSame = filterRef.current?.key === confirm.filterKey;
      setPicked((prev) => {
        const next = new Set(prev);
        for (const id of succeededSet) next.delete(id);
        if (filterStillSame) {
          for (const f of failed) next.add(f.id);
        }
        return next;
      });
      if (filterStillSame && failed.length > 0) {
        selectionFilterKeyRef.current = confirm.filterKey;
      }
      setDeleteFailures((prev) => {
        const next = prev.filter((f) => !succeededSet.has(f.id));
        for (const f of failed) {
          const idx = next.findIndex((old) => old.id === f.id);
          if (idx >= 0) next[idx] = f;
          else next.push(f);
        }
        return next;
      });
      setDeleteConfirm(null);
      if (succeeded.length > 0) {
        toast.success(confirm.ids.length === 1 ? "记录已删除" : `已删除 ${succeeded.length} 条记录`);
      }
      if (failed.length > 0) {
        toast.error(`有 ${failed.length} 条记录未删除`);
      }
      if (succeeded.length > 0) {
        await syncAttemptQueries(qc);
      }
    } finally {
      setBusy(false);
    }
  }

  async function collectWrong() {
    const ids = Array.from(picked);
    if (!ids.length) return;
    invalidateSelectAll();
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
      selectionFilterKeyRef.current = null;
      setPicked(new Set());
      await qc.invalidateQueries({ queryKey: ["mistakes"] });
      await qc.invalidateQueries({ queryKey: ["attempt"], refetchType: "none" });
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
            {q.data ? `${total} 次练习${rows.length < total ? ` · 已加载 ${rows.length} 条` : ""}` : "正在读取…"}
          </div>
        </div>
        <div className="acts">
          <Button onClick={() => nav("/bank")}>去选题</Button>
        </div>
      </div>

      <div className="toolbar records-toolbar" style={{ marginBottom: 16 }}>
        <div className="seg" role="group" aria-label="练习状态">
          {STATUS_TABS.map(([k, label]) => (
            <button key={k} type="button" data-on={statusFilter === k} aria-pressed={statusFilter === k} onClick={() => changeStatus(k)}>
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="toolbar records-toolbar" style={{ marginBottom: 20 }}>
        <CalendarDays size={16} className="muted" />
        {([["all", "全部日期"], ["7", "近 7 天"], ["30", "近 30 天"], ["custom", "自定"]] as [Preset, string][]).map(([k, label]) => (
          <Button key={k} size="sm" variant={preset === k ? "soft" : "ghost"} onClick={() => changePreset(k)}>{label}</Button>
        ))}
        {preset === "custom" ? (
          <>
            <input
              type="date"
              className="input"
              style={{ width: 160 }}
              value={from}
              aria-label="起始日期"
              onChange={(e) => changeFrom(e.target.value)}
            />
            <span className="muted small">至</span>
            <input
              type="date"
              className="input"
              style={{ width: 160 }}
              value={to}
              aria-label="结束日期"
              onChange={(e) => changeTo(e.target.value)}
            />
          </>
        ) : null}
        <div className="spacer" />
        <Button size="sm" variant="ghost" onClick={() => void toggleAll()} disabled={total === 0 || selecting || q.isPending}>
          {allOn ? <X size={14} /> : <CheckSquare size={14} />}
          {selecting ? "读取中…" : allOn ? "取消全选" : `全选筛选结果 ${total}`}
        </Button>
      </div>

      {deleteFailures.length > 0 ? (
        <div
          role="alert"
          className="records-delete-error"
          style={{
            display: "flex",
            alignItems: "flex-start",
            gap: 10,
            marginBottom: 16,
            padding: "10px 12px",
            border: "1px solid var(--bad)",
            background: "var(--bad-soft)",
            color: "var(--bad)",
            borderRadius: 10,
          }}
        >
          <div className="grow" style={{ minWidth: 0 }}>
            <b>有 {deleteFailures.length} 条未删除</b>
            <div className="small" style={{ marginTop: 2, wordBreak: "break-word" }}>
              {deleteFailures.map((f) => `记录 ${f.id}：${f.error}`).join("；")}
            </div>
            <div className="small" style={{ marginTop: 2, opacity: 0.85 }}>
              未删除的记录已保留在选择中，可重试删除。
            </div>
          </div>
          <Button size="sm" variant="ghost" onClick={() => setDeleteFailures([])}>知道了</Button>
        </div>
      ) : null}

      {q.isPending ? (
        <Empty><Loader2 size={18} className="spin" /> 正在读取练习记录…</Empty>
      ) : q.isError ? (
        <Empty>
          <div>练习记录载入失败，请稍后重试。</div>
          <div style={{ marginTop: 12 }}>
            <Button size="sm" onClick={() => void q.refetch()}><RefreshCw size={14} /> 重试</Button>
          </div>
        </Empty>
      ) : rows.length === 0 ? (
        <Empty>
          {statusFilter === "all" && preset === "all" ? "还没有练习记录。" : "当前筛选下没有练习记录。"}
          <div style={{ marginTop: 12 }}><Link to="/bank" style={{ color: "var(--accent)" }}>去题库开始一次练习</Link></div>
        </Empty>
      ) : (
        groups.map(([day, list]) => (
          <section className="date-group" key={day}>
            <h3>{dayTitle(day)} · {list.length} 次</h3>
            <div className="list">
              {list.map((r) => {
                const on = picked.has(r.id);
                const view = describeAttempt(r, {
                  now,
                  lastNumber: lastAttemptQuestionNumber(r),
                  submitPending: isSubmitPending(r.id),
                });
                const tracking = r.status === "in_progress";
                const pending = r.status === "submitted" && r.pending_count > 0;
                return (
                  <div
                    key={r.id}
                    className="list-row"
                    style={on ? { borderColor: "var(--accent)", background: "color-mix(in srgb, var(--accent-soft) 46%, var(--surface))" } : undefined}
                  >
                    <button
                      type="button"
                      className="records-pick"
                      aria-label={on ? "取消选择" : "选择"}
                      aria-pressed={on}
                      onClick={() => toggle(r.id)}
                    >
                      {on ? <CheckSquare size={18} /> : <Square size={18} />}
                    </button>
                    <div className="grow" style={{ minWidth: 0 }}>
                      <div className="hstack" style={{ flexWrap: "wrap", gap: 8 }}>
                        <b style={{ fontWeight: 650 }}>{r.title}</b>
                        <Chip tone="accent">{modeLabel(r.mode)}</Chip>
                        <Chip tone={view.tone === "default" ? undefined : view.tone}>{view.phaseLabel}</Chip>
                      </div>
                      <div className="small muted records-row-sub" style={{ marginTop: 3 }}>
                        {tracking
                          ? `${view.summary} · 最近保存 ${fmtTime(r.last_saved_at ?? r.started_at)}`
                          : `${view.summary} · 交卷 ${fmtTime(r.finished_at ?? r.started_at)} · 用时 ${elapsed(r.started_at, r.finished_at)}`}
                      </div>
                    </div>
                    {!tracking ? (
                      <div style={{ textAlign: "right", minWidth: 96, whiteSpace: "nowrap" }}>
                        {pending ? (
                          <span className="small" style={{ color: "var(--warn)", fontWeight: 650 }}>待评 {r.pending_count}</span>
                        ) : (
                          <>
                            <span className="score-big" style={{ fontSize: 24 }}>{scoreText(r.total_score, r.max_score)}</span>
                            <span className="small muted" style={{ marginLeft: 3 }}>分</span>
                          </>
                        )}
                      </div>
                    ) : null}
                    {tracking ? (
                      <Button size="sm" variant={view.phase === "overdue" ? "soft" : "primary"} onClick={() => nav(`/exam/${r.id}`, { state: { from: backFrom } })}>
                        {view.phase === "overdue" ? null : <Play size={14} />} {view.actionLabel}
                      </Button>
                    ) : pending ? (
                      <Button size="sm" variant="primary" onClick={() => nav(`/attempts/${r.id}?filter=pending`, { state: { from: backFrom } })}>
                        去评分 <ChevronRight size={14} />
                      </Button>
                    ) : (
                      <Button size="sm" onClick={() => nav(`/attempts/${r.id}`, { state: { from: backFrom } })}>
                        看结果 <ChevronRight size={14} />
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" aria-label="删除记录" title="删除记录" onClick={() => askRemoveOne(r)}><Trash2 size={14} /></Button>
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
          <Button size="sm" variant="ghost" onClick={cancelSelection}>取消</Button>
          <Button size="sm" onClick={() => void collectWrong()} disabled={busy}>收录错题</Button>
          <Button size="sm" variant="danger" onClick={() => void askRemovePicked()} disabled={busy || preparingDelete}>
            {preparingDelete ? <Loader2 size={14} className="spin" /> : <Trash2 size={14} />} 删除所选
          </Button>
        </div>
      ) : null}

      <Modal
        open={deleteConfirm !== null}
        onClose={() => { if (!busy) setDeleteConfirm(null); }}
        title="删除练习记录"
        width={460}
      >
        {deleteConfirm ? (
          <div className="records-delete-confirm">
            {deleteConfirm.ids.length === 1 ? (
              <p>
                {deleteConfirm.inProgress > 0
                  ? "确定删除这 1 份进行中草稿？其中已作答的内容会一起清除。"
                  : "确定删除这 1 份已交卷记录？其中的答案与评分会一起清除。"}
              </p>
            ) : (
              <p>
                确定删除选中的 {deleteConfirm.ids.length} 条练习记录？其中包含 <b>{deleteConfirm.inProgress} 份进行中草稿</b> 和 <b>{deleteConfirm.submitted} 份已交卷记录</b>。
              </p>
            )}
            <p className="small muted">题目、试卷和复练清单不受影响。删除后无法恢复。</p>
            <div className="form-actions" style={{ justifyContent: "flex-end" }}>
              <Button onClick={() => setDeleteConfirm(null)} disabled={busy} data-autofocus>取消</Button>
              <Button variant="danger" onClick={() => void confirmRemove()} disabled={busy}>
                {busy ? <Loader2 size={14} className="spin" /> : <Trash2 size={14} />} 删除 {deleteConfirm.ids.length} 条
              </Button>
            </div>
          </div>
        ) : null}
      </Modal>
    </main>
  );
}
