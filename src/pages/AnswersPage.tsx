import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  BookmarkPlus,
  Check,
  ChevronDown,
  Columns3,
  Folder as FolderIcon,
  ImagePlus,
  ListFilter,
  Loader2,
  Pencil,
  Play,
  Plus,
  Printer,
  RotateCcw,
  Rows3,
  ScanSearch,
  Sparkles,
  Tag,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { api } from "../lib/api";
import AutoFigures from "../components/AutoFigures";
import { PaperDoc, PaperQuestion, shortNo } from "../components/PaperView";
import type { PaperGroup } from "../components/PaperView";
import StartPracticeDialog from "../components/StartPracticeDialog";
import { TagChips } from "../components/TagChips";
import { Modal } from "../components/ui";
import type { AttemptSummary, Folder, Material, QType, Question, ScorePlanResult, Section, TagInfo } from "../lib/types";
import { QTYPE_LABEL, acceptText, answerText, qtypeLabel } from "../lib/labels";
import { loadPaperStyle, paperCssVars, type PaperStyle } from "../lib/paper";
import { richInlineHtml, richStemHtml, richTextHtml } from "../lib/richText";

const SUBJECTIVE = new Set(["short_answer", "writing", "dictation"]);
const EMPTY_TAGS: string[] = [];
const MODE_KEY = "tokeru.answers.mode";

const SECTION_NAME: Record<string, string> = {
  dictation: "听写",
  talk: "讲座",
  conversation: "会话",
  language: "语言运用",
  cloze: "完形",
  reading: "阅读",
  short_answer: "简答",
  writing: "写作",
};

const KIND_LABEL: Record<string, string> = {
  dictation: "听写",
  listening: "听力",
  choice: "语言运用",
  cloze: "完形",
  reading: "阅读",
  short_answer: "简答",
  writing: "写作",
};

type ViewMode = "detailed" | "brief";
type TagMap = Map<string, TagInfo>;

interface FolderOption {
  id: number;
  name: string;
  depth: number;
  setCount: number;
}

interface AnswerInfo {
  correct: string;
  accept: string;
  referenceExtra: string;
  subjective: boolean;
  label: string;
  keys: Set<string>;
}

function errText(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

/** 把图片压到适合题干显示的尺寸，避免一张原图把 JSON 撑到几 MB。 */
async function imageToDataUrl(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const maxWidth = 1400;
  const scale = Math.min(1, maxWidth / bitmap.width);
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("浏览器不支持图片处理。");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close?.();
  return canvas.toDataURL("image/jpeg", 0.86);
}

function sectionLabel(section: Section) {
  return SECTION_NAME[section.key] ?? KIND_LABEL[section.kind] ?? (section.title.replace(/^PART\s+[IVXLCDM]+/i, "").trim() || section.title);
}

function flattenFolders(list: Folder[], parent: number | null = null, depth = 0, out: FolderOption[] = []): FolderOption[] {
  const children = list
    .filter((folder) => (folder.parent_id ?? null) === parent)
    .sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0) || a.id - b.id);
  for (const folder of children) {
    out.push({ id: folder.id, name: folder.name, depth, setCount: folder.set_count ?? 0 });
    flattenFolders(list, folder.id, depth + 1, out);
  }
  return out;
}

function answerInfo(q: Question): AnswerInfo {
  const correct = answerText(q.answer);
  const accept = acceptText(q.answer);
  const extra = accept && accept !== correct ? accept : "";
  const keys = new Set(
    Array.isArray(q.answer.correct) ? q.answer.correct : q.answer.correct ? [q.answer.correct] : [],
  );
  const hasAccept = Boolean(q.answer.accept?.length || q.answer.accepted?.length);
  const subjective = SUBJECTIVE.has(q.qtype) || (keys.size === 0 && !hasAccept && Boolean(q.answer.reference));
  const referenceExtra = q.answer.reference && !subjective && q.answer.reference !== correct ? q.answer.reference : "";
  return {
    correct,
    accept: extra,
    referenceExtra,
    subjective,
    label: subjective ? "参考文本" : "正确答案",
    keys,
  };
}

/** 简要模式的一行题干：去标签、保留空位。 */
function plainStem(html: string) {
  const blanked = (html || "").replace(
    /<span[^>]*class="[^"]*blank[^"]*"[^>]*>[\s\S]*?<\/span>/gi,
    " ______ ",
  );
  return blanked
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function questionElement(id: number, mode: ViewMode): HTMLElement | null {
  if (mode === "brief") return document.getElementById("org-q-" + id);
  return document.getElementById("paper-qa-" + id) ?? document.getElementById("paper-q-" + id);
}

export default function AnswersPage() {
  const { setId } = useParams();
  const nav = useNavigate();
  const loc = useLocation();
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const sid = Number(setId);
  const deepQid = Number(params.get("q") ?? 0) || 0;

  const setQ = useQuery({ queryKey: ["set", sid], queryFn: () => api.getSet(sid), enabled: Number.isFinite(sid) });
  const foldersQ = useQuery({ queryKey: ["folders"], queryFn: () => api.listFolders() });
  const tagsQ = useQuery({ queryKey: ["tags"], queryFn: () => api.listTags() });
  const draftQ = useQuery({
    queryKey: ["records", "draft", "exam", sid],
    queryFn: () => api.listDrafts({ setId: sid, mode: "exam" }),
    enabled: Number.isFinite(sid),
  });

  const [mode, setMode] = useState<ViewMode>(() => {
    try {
      return window.localStorage.getItem(MODE_KEY) === "brief" ? "brief" : "detailed";
    } catch {
      return "detailed";
    }
  });
  const [editing, setEditing] = useState(false);
  const [setTagsOverride, setSetTagsOverride] = useState<string[] | null>(null);
  const [setSaving, setSetSaving] = useState(false);
  const [folderValue, setFolderValue] = useState("");
  const [folderBusy, setFolderBusy] = useState(false);
  const [activeSection, setActiveSection] = useState<number | null>(null);
  const [flashId, setFlashId] = useState<number | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<number>>(() => new Set());
  const [savingMap, setSavingMap] = useState<Record<number, string | undefined>>({});
  const [autoFiguresOpen, setAutoFiguresOpen] = useState(false);
  const [scorePlanOpen, setScorePlanOpen] = useState(false);
  const [startOpen, setStartOpen] = useState(false);
  const [paperStyle, setPaperStyle] = useState<PaperStyle>(() => loadPaperStyle());
  const scrolledRef = useRef("");
  const focusTimer = useRef<number | null>(null);

  const setTags = setTagsOverride ?? setQ.data?.tags ?? EMPTY_TAGS;

  const tagMap = useMemo<TagMap>(() => {
    const map: TagMap = new Map();
    for (const tag of tagsQ.data ?? []) map.set(tag.name, tag);
    return map;
  }, [tagsQ.data]);

  const groups = useMemo(() => {
    const data = setQ.data;
    if (!data) return [];
    const bySection = new Map<number, Question[]>();
    for (const q of data.questions) {
      if (q.archived) continue;
      const list = bySection.get(q.section_id) ?? [];
      list.push(q);
      bySection.set(q.section_id, list);
    }
    return [...data.sections]
      .sort((a, b) => a.position - b.position)
      .map((section) => {
        const questions = (bySection.get(section.id) ?? []).sort((a, b) => a.position - b.position);
        return {
          section,
          questions,
          points: questions.reduce((sum, q) => sum + q.points, 0),
        };
      })
      .filter((group) => group.questions.length > 0);
  }, [setQ.data]);

  const materialMap = useMemo(() => {
    const map = new Map<number, Material>();
    for (const material of setQ.data?.materials ?? []) map.set(material.id, material);
    return map;
  }, [setQ.data]);

  const paperGroups = useMemo<PaperGroup[]>(
    () =>
      groups.map((group) => ({
        id: group.section.id,
        title: group.section.title,
        meta: group.questions.length + " 题 · " + group.points + " 分",
        section: group.section,
        questions: group.questions,
      })),
    [groups],
  );

  const folderList = useMemo(() => flattenFolders(foldersQ.data ?? []), [foldersQ.data]);
  const draft = useMemo(() => {
    let found: AttemptSummary | null = null;
    for (const record of draftQ.data ?? []) {
      if (record.set_id !== sid || record.status !== "in_progress" || record.mode !== "exam") continue;
      if (!found) { found = record; continue; }
      const at = record.last_saved_at ?? record.started_at;
      const prev = found.last_saved_at ?? found.started_at;
      if (at > prev || (at === prev && record.id > found.id)) found = record;
    }
    return found;
  }, [draftQ.data, sid]);
  const practiceSet = useMemo(
    () =>
      setQ.data
        ? {
            id: setQ.data.id,
            title: setQ.data.title,
            duration_minutes: setQ.data.duration_minutes,
            question_count: setQ.data.question_count,
            total_points: setQ.data.total_points,
          }
        : null,
    [setQ.data],
  );
  const focusQuestion = useMemo(
    () => (deepQid && setQ.data ? setQ.data.questions.find((q) => q.id === deepQid) : undefined),
    [deepQid, setQ.data],
  );

  useEffect(() => {
    setSetTagsOverride(null);
    setExpandedIds(new Set());
    setEditing(false);
    setStartOpen(false);
    scrolledRef.current = "";
  }, [sid]);

  useEffect(() => {
    try {
      window.localStorage.setItem(MODE_KEY, mode);
    } catch {
      /* 浏览器禁用 localStorage 时只保留本次会话状态 */
    }
  }, [mode]);

  useEffect(() => {
    const syncPaperStyle = () => setPaperStyle(loadPaperStyle());
    const onVisible = () => {
      if (document.visibilityState === "visible") syncPaperStyle();
    };
    window.addEventListener("storage", syncPaperStyle);
    window.addEventListener("focus", syncPaperStyle);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("storage", syncPaperStyle);
      window.removeEventListener("focus", syncPaperStyle);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  useEffect(() => {
    if (!folderBusy) setFolderValue(setQ.data?.folder_id != null ? String(setQ.data.folder_id) : "");
  }, [setQ.data?.folder_id, folderBusy]);

  useEffect(() => {
    if (!deepQid) {
      scrolledRef.current = "";
      setFlashId(null);
      if (focusTimer.current) {
        window.clearTimeout(focusTimer.current);
        focusTimer.current = null;
      }
      return;
    }
    if (!setQ.data) return;
    if (mode === "brief") {
      setExpandedIds((prev) => {
        if (prev.has(deepQid)) return prev;
        const next = new Set(prev);
        next.add(deepQid);
        return next;
      });
    }
    if (focusQuestion) setActiveSection(focusQuestion.section_id);
    const key = mode + "-" + deepQid;
    if (scrolledRef.current === key) return;
    let cancelled = false;
    let timer = 0;
    const attempt = (tries: number) => {
      if (cancelled) return;
      const element = questionElement(deepQid, mode);
      if (!element) {
        if (tries < 6) timer = window.setTimeout(() => attempt(tries + 1), 60);
        return;
      }
      scrolledRef.current = key;
      setFlashId(deepQid);
      if (focusTimer.current) window.clearTimeout(focusTimer.current);
      focusTimer.current = window.setTimeout(() => setFlashId(null), 1500);
      element.scrollIntoView({ block: "center" });
    };
    timer = window.setTimeout(() => attempt(0), 30);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [deepQid, setQ.data, mode, focusQuestion]);

  useEffect(() => {
    return () => {
      if (focusTimer.current) window.clearTimeout(focusTimer.current);
    };
  }, []);

  useEffect(() => {
    if (!groups.length) return;
    let raf = 0;
    const compute = () => {
      raf = 0;
      let current = groups[0].section.id;
      const nodes =
        mode === "brief"
          ? document.querySelectorAll<HTMLElement>(".org-brief .org-brief-sec")
          : document.querySelectorAll<HTMLElement>(".org-paper .paper-sec");
      groups.forEach((group, index) => {
        const element = nodes[index];
        if (element && element.getBoundingClientRect().top <= 166) current = group.section.id;
      });
      setActiveSection((prev) => (prev === current ? prev : current));
    };
    const onScroll = () => {
      if (!raf) raf = window.requestAnimationFrame(compute);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    compute();
    return () => {
      window.removeEventListener("scroll", onScroll);
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, [groups, mode]);

  function markSaving(qid: number, kind: string | null) {
    setSavingMap((prev) => {
      const next = { ...prev };
      if (kind) next[qid] = kind;
      else delete next[qid];
      return next;
    });
  }

  async function refreshQuestionViews() {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["set", sid] }),
      qc.invalidateQueries({ queryKey: ["bank"] }),
      qc.invalidateQueries({ queryKey: ["sets"] }),
      qc.invalidateQueries({ queryKey: ["tags"] }),
      qc.invalidateQueries({ queryKey: ["folders"] }),
    ]);
  }

  async function handleScoreApplied() {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["set", sid] }),
      qc.invalidateQueries({ queryKey: ["sets"] }),
      qc.invalidateQueries({ queryKey: ["bank"] }),
      qc.invalidateQueries({ queryKey: ["records"] }),
    ]);
  }

  async function saveSetTags(next: string[]) {
    const prevOverride = setTagsOverride;
    setSetTagsOverride(next);
    setSetSaving(true);
    try {
      await api.updateSetTags(sid, next);
      await refreshQuestionViews();
      toast.success("试卷标签已保存");
    } catch (e) {
      setSetTagsOverride(prevOverride);
      toast.error("试卷标签保存失败：" + errText(e));
      throw e;
    } finally {
      setSetSaving(false);
    }
  }

  async function saveFolder(next: string) {
    const prev = folderValue;
    setFolderValue(next);
    setFolderBusy(true);
    try {
      await api.assignFolder({ setId: sid, folderId: next ? Number(next) : null });
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["set", sid] }),
        qc.invalidateQueries({ queryKey: ["sets"] }),
        qc.invalidateQueries({ queryKey: ["folders"] }),
      ]);
      const folder = folderList.find((item) => String(item.id) === next);
      toast.success(folder ? "已归入「" + folder.name + "」" : "已移出文件夹");
    } catch (e) {
      setFolderValue(prev);
      toast.error("文件夹保存失败：" + errText(e));
    } finally {
      setFolderBusy(false);
    }
  }

  async function saveQuestionTags(q: Question, tags: string[]) {
    markSaving(q.id, "tags");
    try {
      await api.updateQuestion(q.id, undefined, tags);
      await refreshQuestionViews();
      toast.success("第 " + shortNo(q) + " 题 · 标签已保存");
    } catch (e) {
      toast.error("标签保存失败：" + errText(e));
      throw e;
    } finally {
      markSaving(q.id, null);
    }
  }

  async function saveQuestionType(q: Question, qtype: QType) {
    markSaving(q.id, "qtype");
    try {
      await api.updateQuestion(q.id, qtype, undefined);
      await refreshQuestionViews();
      toast.success("第 " + shortNo(q) + " 题 · 题型已改为" + qtypeLabel(qtype));
    } catch (e) {
      toast.error("题型保存失败：" + errText(e));
      throw e;
    } finally {
      markSaving(q.id, null);
    }
  }

  async function saveQuestionAnswer(q: Question, answer: Record<string, any>) {
    markSaving(q.id, "answer");
    try {
      await api.updateQuestion(q.id, undefined, undefined, undefined, answer);
      await refreshQuestionViews();
      toast.success("第 " + shortNo(q) + " 题 · 答案已保存");
    } catch (e) {
      toast.error("答案保存失败：" + errText(e));
      throw e;
    } finally {
      markSaving(q.id, null);
    }
  }

  async function saveQuestionStem(q: Question, stem: string) {
    markSaving(q.id, "stem");
    try {
      await api.updateQuestion(q.id, undefined, undefined, stem);
      await refreshQuestionViews();
      toast.success("第 " + shortNo(q) + " 题 · 题图已保存");
    } catch (e) {
      toast.error("题图保存失败：" + errText(e));
      throw e;
    } finally {
      markSaving(q.id, null);
    }
  }

  async function saveQuestionPoints(q: Question, points: number) {
    markSaving(q.id, "points");
    try {
      await api.applyScorePlan(sid, [{ question_id: q.id, number: q.number, points, reason: "" }]);
      await handleScoreApplied();
      toast.success("分值已保存");
    } catch (e) {
      toast.error("分值保存失败：" + errText(e));
      throw e;
    } finally {
      markSaving(q.id, null);
    }
  }

  async function collectQuestion(q: Question) {
    markSaving(q.id, "collect");
    try {
      await api.collectMistakes([q.id], "answers");
      void qc.invalidateQueries({ queryKey: ["mistakes"] });
      void qc.invalidateQueries({ queryKey: ["stats"] });
      toast.success("第 " + shortNo(q) + " 题已加入复练清单");
    } catch (e) {
      toast.error("加入复练清单失败：" + errText(e));
      throw e;
    } finally {
      markSaving(q.id, null);
    }
  }

  function focusQuestionRow(q: Question) {
    const key = mode + "-" + q.id;
    scrolledRef.current = key;
    setActiveSection(q.section_id);
    setFlashId(q.id);
    if (mode === "brief") {
      setExpandedIds((prev) => {
        if (prev.has(q.id)) return prev;
        const next = new Set(prev);
        next.add(q.id);
        return next;
      });
    }
    if (focusTimer.current) window.clearTimeout(focusTimer.current);
    focusTimer.current = window.setTimeout(() => setFlashId(null), 1500);
    const nextParams = new URLSearchParams(params);
    nextParams.set("q", String(q.id));
    setParams(nextParams, { replace: true });
    window.setTimeout(() => {
      const element = questionElement(q.id, mode);
      element?.scrollIntoView({ block: "center", behavior: "smooth" });
    }, 40);
  }

  function jumpToSection(sectionId: number) {
    setActiveSection(sectionId);
    const index = groups.findIndex((group) => group.section.id === sectionId);
    if (index < 0) return;
    const nodes =
      mode === "brief"
        ? document.querySelectorAll<HTMLElement>(".org-brief .org-brief-sec")
        : document.querySelectorAll<HTMLElement>(".org-paper .paper-sec");
    const element = nodes[index];
    if (!element) return;
    const offset = window.innerWidth <= 920 ? 118 : 142;
    window.scrollTo({ top: element.getBoundingClientRect().top + window.scrollY - offset, behavior: "smooth" });
  }

  function clearFocus() {
    scrolledRef.current = "";
    setFlashId(null);
    if (focusTimer.current) {
      window.clearTimeout(focusTimer.current);
      focusTimer.current = null;
    }
    const next = new URLSearchParams(params);
    next.delete("q");
    setParams(next, { replace: true });
  }

  function switchMode(next: ViewMode) {
    if (next === mode) return;
    setMode(next);
    scrolledRef.current = "";
  }

  function goBack() {
    if (loc.key !== "default") nav(-1);
    else nav("/bank");
  }

  if (setQ.isLoading) {
    return (
      <main className="page org-page">
        <div className="empty">正在载入试卷…</div>
      </main>
    );
  }

  if (setQ.isError) {
    return (
      <main className="page org-page">
        <div className="empty">
          <div>试卷载入失败：{errText(setQ.error)}</div>
          <button type="button" className="btn btn-primary btn-sm org-error-act" onClick={goBack}>
            返回
          </button>
        </div>
      </main>
    );
  }

  if (!setQ.data) {
    return (
      <main className="page org-page">
        <div className="empty">
          <div>没有找到这份试卷。</div>
          <button type="button" className="btn btn-primary btn-sm org-error-act" onClick={goBack}>
            返回
          </button>
        </div>
      </main>
    );
  }

  const data = setQ.data;
  const savedFolder = folderList.find((folder) => folder.id === data.folder_id) ?? null;

  return (
    <main className="page org-page">
      <div className="org-crumb no-print">
        <button type="button" className="org-back" onClick={goBack}>
          <ArrowLeft size={14} /> 返回
        </button>
        <span className="org-crumb-sep">/</span>
        <span className="org-crumb-here">试卷详情</span>
        <span className="org-crumb-set" title={data.title}>
          {data.title}
        </span>
      </div>

      <div className="page-head org-page-head">
        <div>
          <h1>试卷详情</h1>
          <div className="sub">
            共 {data.question_count} 题 · {groups.length} 个分区 · {data.total_points} 分
            {data.duration_minutes ? " · 建议 " + data.duration_minutes + " 分钟" : ""}
          </div>
        </div>
        <div className="acts no-print">
          <div className="org-viewtoggle" role="group" aria-label="显示方式">
            <button
              type="button"
              className={"org-viewtoggle-btn" + (mode === "detailed" ? " is-on" : "")}
              aria-pressed={mode === "detailed"}
              onClick={() => switchMode("detailed")}
              title="按原卷排版查看，答案附在每题下方"
            >
              <Columns3 size={14} /> 详细
            </button>
            <button
              type="button"
              className={"org-viewtoggle-btn" + (mode === "brief" ? " is-on" : "")}
              aria-pressed={mode === "brief"}
              onClick={() => switchMode("brief")}
              title="只列题号与题干，点开再看答案"
            >
              <Rows3 size={14} /> 简要
            </button>
          </div>
          {editing ? (
            <>
              <button type="button" className="btn" onClick={() => setAutoFiguresOpen(true)} disabled={!data.questions.length}>
                <ScanSearch size={15} /> 自动分图
              </button>
              <button type="button" className="btn" onClick={() => setScorePlanOpen(true)} aria-haspopup="dialog">
                <Sparkles size={15} /> AI 重新分配分值
              </button>
              <button type="button" className="btn btn-primary" onClick={() => setEditing(false)}>
                <Check size={15} /> 完成编辑
              </button>
            </>
          ) : (
            <>
              <button type="button" className="btn" onClick={() => window.print()}>
                <Printer size={15} /> 打印
              </button>
              {draft ? (
                <>
                  <button type="button" className="btn" onClick={() => setStartOpen(true)}>
                    <RotateCcw size={15} /> 重新开始
                  </button>
                  <button type="button" className="btn btn-primary" onClick={() => nav("/exam/" + draft.id, { state: { from: loc.pathname + loc.search } })}>
                    <Play size={15} /> 继续练习
                  </button>
                </>
              ) : (
                <button type="button" className="btn btn-primary" onClick={() => setStartOpen(true)} disabled={draftQ.isLoading}>
                  <Play size={15} /> 开始整卷
                </button>
              )}
              <button type="button" className="btn" onClick={() => setEditing(true)}>
                <Pencil size={15} /> 编辑试卷
              </button>
            </>
          )}
        </div>
      </div>

      <section className="org-overview panel" aria-labelledby="org-ov-title">
        <div className="org-ov-main">
          <div className="eyebrow">当前试卷</div>
          <h2 className="org-ov-title" id="org-ov-title">
            {data.title}
          </h2>
          {data.subtitle ? <div className="org-ov-sub">{data.subtitle}</div> : null}
          {data.description ? <p className="org-ov-desc">{data.description}</p> : null}
          <div className="org-stats">
            <div className="org-stat">
              <b>{data.question_count}</b>
              <span>题目</span>
            </div>
            <div className="org-stat">
              <b>{groups.length}</b>
              <span>分区</span>
            </div>
            <div className="org-stat">
              <b>{data.total_points}</b>
              <span>满分</span>
            </div>
            <div className="org-stat">
              <b>{data.duration_minutes ?? "—"}</b>
              <span>建议分钟</span>
            </div>
          </div>
        </div>
        <div className="org-ov-side">
          <div className="org-ov-field">
            <div className="org-ov-label">试卷标签</div>
            {editing ? (
              <TagEditor tags={setTags} onSave={saveSetTags} busy={setSaving} large tagMap={tagMap} />
            ) : setTags.length ? (
              <TagChips tags={setTags} tagMap={tagMap} mode="grouped" />
            ) : (
              <span style={{ color: "var(--text-3)", fontSize: 12.5 }}>未添加标签</span>
            )}
          </div>
          <div className="org-ov-field">
            {editing ? (
              <>
                <label className="org-ov-label" htmlFor="org-folder-select">
                  文件夹
                </label>
                <div className="org-folder-wrap">
                  <FolderIcon size={15} className="org-folder-ico" aria-hidden="true" />
                  <select
                    id="org-folder-select"
                    className="org-folder-select"
                    value={folderValue}
                    onChange={(e) => void saveFolder(e.target.value)}
                    disabled={folderBusy || foldersQ.isLoading}
                  >
                    <option value="">未归类</option>
                    {folderList.map((folder) => (
                      <option value={folder.id} key={folder.id}>
                        {"— ".repeat(folder.depth) + folder.name + "（" + folder.setCount + "）"}
                      </option>
                    ))}
                  </select>
                  <ChevronDown size={14} className="org-folder-arrow" aria-hidden="true" />
                </div>
              </>
            ) : (
              <>
                <div className="org-ov-label">文件夹</div>
                <div style={{ display: "inline-flex", alignItems: "center", gap: 7, minHeight: 32, color: "var(--text-2)", fontSize: 13, fontWeight: 600 }}>
                  <FolderIcon size={15} style={{ color: "var(--text-3)" }} aria-hidden="true" />
                  <span>{savedFolder?.name ?? "未归类"}</span>
                </div>
              </>
            )}
          </div>
        </div>
      </section>

      <div className="org-workspace" style={{ gridTemplateColumns: "minmax(0, 1fr)" }}>
        <div className="org-content">
          <nav className="org-index no-print" aria-label="分区速览">
            <div className="org-index-inner">
              <div className="org-index-list">
                {groups.map((group, index) => {
                  const isOn = activeSection === group.section.id;
                  return (
                    <button
                      type="button"
                      className={"org-index-btn" + (isOn ? " is-on" : "")}
                      key={group.section.id}
                      onClick={() => jumpToSection(group.section.id)}
                      aria-current={isOn ? "true" : undefined}
                    >
                      <span className="org-index-no">{String(index + 1).padStart(2, "0")}</span>
                      <span className="org-index-name">{sectionLabel(group.section)}</span>
                      <span className="org-index-count">{group.questions.length}</span>
                    </button>
                  );
                })}
              </div>
              <div className="org-index-side">
                {focusQuestion ? (
                  <>
                    <span className="org-focus-dot" aria-hidden="true" />
                    <span>已定位第 {shortNo(focusQuestion)} 题</span>
                    <button type="button" className="org-link" onClick={clearFocus}>
                      清除
                    </button>
                  </>
                ) : (
                  <span>{mode === "detailed" ? "原卷与答案" : "题目速览"}</span>
                )}
              </div>
            </div>
          </nav>

          {mode === "detailed" ? (
            <section className="org-paper" aria-label="原卷与答案" style={paperCssVars(paperStyle)}>
              <PaperDoc
                groups={paperGroups}
                materials={materialMap}
                showAnswer
                currentId={deepQid || null}
                flashId={flashId}
                renderQuestion={(q) => (
                  <PaperQuestion
                    q={q}
                    current={deepQid === q.id}
                    flash={flashId === q.id}
                    showAnswer
                    answer={<AnswerNote q={q} />}
                    action={
                      editing ? (
                        <div className="org-q-tools no-print" style={{ flexWrap: "wrap", justifyContent: "flex-end" }}>
                          <label className="org-type-wrap" title="修改题型">
                            <ListFilter size={12} className="org-type-ico" aria-hidden="true" />
                            <QTypeSelect
                              q={q}
                              disabled={Boolean(savingMap[q.id])}
                              onSave={(qtype) => saveQuestionType(q, qtype)}
                            />
                            <ChevronDown size={12} className="org-type-arrow" aria-hidden="true" />
                          </label>
                          <EditAnswerButton q={q} disabled={Boolean(savingMap[q.id])} onSave={(answer) => saveQuestionAnswer(q, answer)} />
                          <PointsEditor q={q} disabled={Boolean(savingMap[q.id])} onSave={(points) => saveQuestionPoints(q, points)} />
                        </div>
                      ) : undefined
                    }
                    footer={
                      <QuestionFooter
                        q={q}
                        tagMap={tagMap}
                        editing={editing}
                        saving={savingMap[q.id]}
                        onSaveTags={(tags) => saveQuestionTags(q, tags)}
                        onAddImage={(stem) => saveQuestionStem(q, stem)}
                        onCollect={() => collectQuestion(q)}
                      />
                    }
                  />
                )}
                renderMergedAnswer={(q) => (
                  <MergedAnswer
                    q={q}
                    flash={flashId === q.id}
                    tagMap={tagMap}
                    saving={savingMap[q.id]}
                    editing={editing}
                    onSaveTags={(tags) => saveQuestionTags(q, tags)}
                    onSaveType={(qtype) => saveQuestionType(q, qtype)}
                    onSaveAnswer={(answer) => saveQuestionAnswer(q, answer)}
                    onAddImage={(stem) => saveQuestionStem(q, stem)}
                    onCollect={() => collectQuestion(q)}
                    onSavePoints={(points) => saveQuestionPoints(q, points)}
                  />
                )}
              />
            </section>
          ) : (
            <div className="org-brief">
              {groups.map((group, index) => (
                <section className="org-brief-sec" id={"org-sec-" + group.section.id} key={group.section.id}>
                  <header className="org-brief-head">
                    <span className="org-brief-no">{String(index + 1).padStart(2, "0")}</span>
                    <div className="org-brief-titlewrap">
                      <h2>{group.section.title}</h2>
                      {group.section.instructions ? <p>{group.section.instructions}</p> : null}
                    </div>
                    <div className="org-brief-meta">
                      <span className="pill-count">{group.questions.length} 题</span>
                      <span>{group.points} 分</span>
                      {group.section.duration_minutes ? <span>{group.section.duration_minutes} 分钟</span> : null}
                    </div>
                  </header>
                  <div className="org-brief-list">
                    {group.questions.map((q) => (
                      <BriefRow
                        key={q.id}
                        q={q}
                        tagMap={tagMap}
                        expanded={expandedIds.has(q.id)}
                        flash={flashId === q.id}
                        saving={savingMap[q.id]}
                        editing={editing}
                        onToggleExpand={() => {
                          setExpandedIds((prev) => {
                            const next = new Set(prev);
                            if (next.has(q.id)) next.delete(q.id);
                            else next.add(q.id);
                            return next;
                          });
                        }}
                        onFocus={() => focusQuestionRow(q)}
                        onSaveTags={(tags) => saveQuestionTags(q, tags)}
                        onSaveType={(qtype) => saveQuestionType(q, qtype)}
                        onSaveAnswer={(answer) => saveQuestionAnswer(q, answer)}
                        onAddImage={(stem) => saveQuestionStem(q, stem)}
                        onCollect={() => collectQuestion(q)}
                        onSavePoints={(points) => saveQuestionPoints(q, points)}
                      />
                    ))}
                  </div>
                </section>
              ))}
            </div>
          )}

          <footer className="org-footer">
            <span>{data.title}</span>
            <span>
              共 {data.question_count} 题
              {mode === "detailed" ? " · 原卷模式" : " · 简要模式"}
            </span>
          </footer>
        </div>
      </div>

      <StartPracticeDialog
        open={startOpen}
        set={practiceSet}
        draft={draft}
        onClose={() => setStartOpen(false)}
        onStarted={(attemptId) => {
          setStartOpen(false);
          void qc.invalidateQueries({ queryKey: ["records"] });
          nav("/exam/" + attemptId, { state: { from: loc.pathname + loc.search } });
        }}
      />

      <ScorePlanDialog
        open={scorePlanOpen}
        onClose={() => setScorePlanOpen(false)}
        setId={data.id}
        currentTotal={data.total_points}
        onApplied={handleScoreApplied}
      />

      <AutoFigures
        open={autoFiguresOpen}
        onClose={() => setAutoFiguresOpen(false)}
        questions={data.questions}
        onApplied={refreshQuestionViews}
      />
    </main>
  );
}

function QTypeSelect({ q, disabled, onSave }: { q: Question; disabled: boolean; onSave: (qtype: QType) => Promise<void> }) {
  const [value, setValue] = useState<QType>(q.qtype);

  useEffect(() => {
    setValue(q.qtype);
  }, [q.qtype]);

  async function change(next: QType) {
    const prev = value;
    setValue(next);
    try {
      await onSave(next);
    } catch {
      setValue(prev);
    }
  }

  return (
    <select
      className="org-type-select"
      value={value}
      disabled={disabled}
      onChange={(e) => void change(e.target.value as QType)}
      aria-label="修改题型"
    >
      {(Object.keys(QTYPE_LABEL) as QType[]).map((qtype) => (
        <option value={qtype} key={qtype}>
          {QTYPE_LABEL[qtype]}
        </option>
      ))}
    </select>
  );
}

function EditAnswerButton({
  q,
  disabled,
  onSave,
}: {
  q: Question;
  disabled: boolean;
  onSave: (answer: Record<string, any>) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("{}");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  function start() {
    setDraft(JSON.stringify(q.answer ?? {}, null, 2));
    setErr("");
    setOpen(true);
  }

  async function submit() {
    try {
      const parsed = JSON.parse(draft);
      if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") {
        throw new Error("答案需要是 JSON 对象，例如 {\"kind\":\"choice\",\"correct\":[\"A\"]}");
      }
      setBusy(true);
      await onSave(parsed);
      setOpen(false);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className="btn no-print"
        style={{ padding: "4px 8px", fontSize: 12 }}
        onClick={(e) => {
          e.stopPropagation();
          start();
        }}
        disabled={disabled}
        title="编辑这道题的参考答案（JSON）"
      >
        编辑答案
      </button>
      <Modal
        open={open}
        onClose={() => {
          if (!busy) setOpen(false);
        }}
        title={"编辑第 " + shortNo(q) + " 题的答案"}
        width={540}
      >
        <div className="small muted" style={{ marginBottom: 8, lineHeight: 1.7 }}>
          当前题型：{QTYPE_LABEL[q.qtype] ?? q.qtype}。按导入规范填写答案 JSON；改题型有歧义时，先在这里确认新答案再改题型。
        </div>
        <textarea
          className="input"
          style={{ width: "100%", minHeight: 190, fontFamily: "ui-monospace, monospace", whiteSpace: "pre" }}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          spellCheck={false}
          aria-label="答案 JSON"
        />
        {err ? <div className="small" style={{ color: "var(--bad)", marginTop: 8 }}>{err}</div> : null}
        <div className="form-actions" style={{ marginTop: 14 }}>
          <button type="button" className="btn" onClick={() => setOpen(false)} disabled={busy}>取消</button>
          <button type="button" className="btn btn-primary" onClick={() => void submit()} disabled={busy}>
            {busy ? "保存中…" : "保存答案"}
          </button>
        </div>
      </Modal>
    </>
  );
}

function ImageButton({
  stem,
  disabled,
  onAdd,
}: {
  stem: string;
  disabled: boolean;
  onAdd: (stem: string) => Promise<void>;
}) {
  const fileRef = useRef<HTMLInputElement | null>(null);
  return (
    <>
      <button
        type="button"
        className="org-q-image"
        onClick={() => fileRef.current?.click()}
        disabled={disabled}
        aria-label="添加题图"
        title="添加题图（截图或图片会压到合适尺寸后存进本题）"
      >
        <ImagePlus size={15} />
      </button>
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        className="org-q-file"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (!file) return;
          void (async () => {
            try {
              const dataUrl = await imageToDataUrl(file);
              const figure = '<figure class="q-figure"><img src="' + dataUrl + '" alt="题图" /></figure>';
              const base = stem.trimEnd();
              await onAdd(base + (base ? "\n" : "") + figure);
            } catch (e) {
              toast.error("题图处理失败：" + errText(e));
            }
          })();
        }}
      />
    </>
  );
}

function CollectButton({ disabled, onCollect }: { disabled: boolean; onCollect: () => Promise<void> }) {
  const [collected, setCollected] = useState(false);
  return (
    <button
      type="button"
      className={"org-q-collect" + (collected ? " is-on" : "")}
      onClick={() => {
        void (async () => {
          try {
            await onCollect();
            setCollected(true);
          } catch {
            /* 错误提示已在上层处理 */
          }
        })();
      }}
      disabled={disabled}
      aria-pressed={collected}
      aria-label={collected ? "已加入复练" : "加入复练"}
      title={collected ? "已加入复练" : "加入复练"}
      style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 5, width: "auto", height: 30, padding: "0 10px", borderRadius: 999, fontSize: 11.5, fontWeight: 650, whiteSpace: "nowrap" }}
    >
      {collected ? <Check size={14} /> : <BookmarkPlus size={14} />}
      <span>{collected ? "已加入复练" : "加入复练"}</span>
    </button>
  );
}

function TagEditor({
  tags,
  onSave,
  busy,
  compact,
  large,
  tagMap,
  autoClose = true,
}: {
  tags: string[];
  onSave: (next: string[]) => Promise<void>;
  busy?: boolean;
  compact?: boolean;
  large?: boolean;
  tagMap?: TagMap;
  autoClose?: boolean;
}) {
  const [draft, setDraft] = useState<string[]>(tags);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setDraft(tags);
  }, [tags]);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  const disabled = Boolean(busy) || saving;

  async function persist(next: string[]): Promise<boolean> {
    const prev = draft;
    setDraft(next);
    setSaving(true);
    try {
      await onSave(next);
      return true;
    } catch {
      setDraft(prev);
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function addTag() {
    const value = text.trim().replace(/\s+/g, " ");
    if (!value) {
      setOpen(false);
      return;
    }
    if (value.length > 24) {
      toast.error("标签最多 24 个字符");
      return;
    }
    if (draft.includes(value)) {
      toast.message("这个标签已经存在");
      setText("");
      return;
    }
    if (await persist([...draft, value])) {
      setText("");
      if (autoClose) setOpen(false);
    }
  }

  function removeTag(tag: string) {
    if (disabled) return;
    void persist(draft.filter((item) => item !== tag));
  }

  return (
    <span className={"org-tags" + (compact ? " is-compact" : "") + (large ? " is-large" : "")}>
      {draft.map((tag) => (
        <span className="org-tag" key={tag} data-color={tagMap?.get(tag)?.group_color || undefined}>
          <span className="org-tag-text">{tag}</span>
          <button
            type="button"
            className="org-tag-x no-print"
            onClick={() => removeTag(tag)}
            disabled={disabled}
            aria-label={"删除标签 " + tag}
            title={"删除标签 " + tag}
          >
            <X size={10} />
          </button>
        </span>
      ))}
      {open ? (
        <span className="org-tag-editor">
          <input
            ref={inputRef}
            className="org-tag-input"
            value={text}
            maxLength={24}
            placeholder={compact ? "新标签" : "输入标签，回车添加"}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void addTag();
              } else if (e.key === "Escape") {
                setOpen(false);
                setText("");
              }
            }}
            aria-label="新标签名称"
          />
          <button type="button" className="org-tag-confirm" onClick={() => void addTag()} disabled={disabled} aria-label="确认添加标签">
            <Check size={12} />
          </button>
        </span>
      ) : (
        <button
          type="button"
          className="org-tag-add no-print"
          onClick={() => setOpen(true)}
          disabled={disabled}
          aria-label="添加标签"
        >
          <Plus size={11} />
          <span>{large ? "添加标签" : "标签"}</span>
        </button>
      )}
      {saving || busy ? (
        <span className="org-tag-state" role="status">
          保存中…
        </span>
      ) : null}
    </span>
  );
}

function TagStrip({
  q,
  tagMap,
  saving,
  onSaveTags,
  compact,
  editable = true,
}: {
  q: Question;
  tagMap: TagMap;
  saving?: string;
  onSaveTags: (tags: string[]) => Promise<void>;
  compact?: boolean;
  editable?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const busy = saving === "tags";

  useEffect(() => {
    if (!editable) setEditing(false);
  }, [editable]);

  return (
    <div className={"org-tagstrip" + (compact ? " is-compact" : "")}>
      {!editable ? (
        <TagChips tags={q.tags} tagMap={tagMap} mode={compact ? "plain" : "grouped"} max={compact ? 2 : 6} />
      ) : editing ? (
        <div className="org-tagstrip-edit">
          <TagEditor tags={q.tags} onSave={onSaveTags} busy={busy} compact tagMap={tagMap} autoClose={false} />
          <button type="button" className="org-tagstrip-done no-print" onClick={() => setEditing(false)}>
            完成
          </button>
        </div>
      ) : (
        <>
          <TagChips tags={q.tags} tagMap={tagMap} mode={compact ? "plain" : "grouped"} max={compact ? 2 : 6} />
          <button
            type="button"
            className="org-tagstrip-editbtn no-print"
            onClick={() => setEditing(true)}
            aria-label="编辑题目标签"
            title="编辑题目标签"
          >
            <Tag size={11} />
            <span>标签</span>
          </button>
        </>
      )}
      {busy ? (
        <span className="org-tag-state" role="status">
          保存中…
        </span>
      ) : null}
    </div>
  );
}

function QuestionFooter({
  q,
  tagMap,
  editing,
  saving,
  onSaveTags,
  onAddImage,
  onCollect,
}: {
  q: Question;
  tagMap: TagMap;
  editing: boolean;
  saving?: string;
  onSaveTags: (tags: string[]) => Promise<void>;
  onAddImage: (stem: string) => Promise<void>;
  onCollect: () => Promise<void>;
}) {
  return (
    <>
      <TagStrip q={q} tagMap={tagMap} saving={saving} onSaveTags={onSaveTags} editable={editing} />
      <span className="org-q-foot-actions no-print">
        {editing ? (
          <ImageButton stem={q.stem} disabled={Boolean(saving)} onAdd={onAddImage} />
        ) : (
          <CollectButton disabled={Boolean(saving)} onCollect={onCollect} />
        )}
      </span>
    </>
  );
}

function PointsEditor({ q, disabled, onSave }: { q: Question; disabled: boolean; onSave: (points: number) => Promise<void> }) {
  const [value, setValue] = useState(String(q.points));
  const [busy, setBusy] = useState(false);
  const savingRef = useRef(false);
  const locked = busy || disabled;

  useEffect(() => {
    setValue(String(q.points));
  }, [q.points]);

  async function commit() {
    if (savingRef.current || disabled) return;
    const next = Number(value.trim());
    if (!Number.isInteger(next) || next < 1 || next > 10000) {
      toast.error("分值需要是 1–10000 之间的整数");
      setValue(String(q.points));
      return;
    }
    if (next === q.points) {
      setValue(String(q.points));
      return;
    }
    savingRef.current = true;
    setBusy(true);
    try {
      await onSave(next);
    } catch {
      setValue(String(q.points));
    } finally {
      savingRef.current = false;
      setBusy(false);
    }
  }

  return (
    <label className="org-type-wrap" title="修改分值" style={{ gap: 3, padding: "0 8px 0 6px" }}>
      <input
        className="org-type-select"
        type="number"
        min={1}
        max={10000}
        step={1}
        value={value}
        disabled={locked}
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => void commit()}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void commit();
          }
        }}
        aria-label={"第 " + shortNo(q) + " 题分值"}
        style={{ width: 44, padding: 0, textAlign: "right", cursor: "text", fontVariantNumeric: "tabular-nums" }}
      />
      <span style={{ fontSize: 11.5, fontWeight: 650, color: "var(--text-3)" }}>分</span>
    </label>
  );
}

function AnswerNote({ q }: { q: Question }) {
  const info = answerInfo(q);
  const longRef = info.subjective && info.correct.length > 260;
  return (
    <div className="org-ansnote">
      <div className="org-ansnote-head">
        <span>{info.label}</span>
        <span className="org-ansnote-type">{qtypeLabel(q.qtype)}</span>
      </div>
      {longRef ? (
        <details className="org-ansnote-ref">
          <summary>展开参考文本</summary>
          <div className="org-ansnote-value" dangerouslySetInnerHTML={{ __html: richTextHtml(info.correct, true) }} />
        </details>
      ) : (
        <div className={info.subjective ? "org-ansnote-value is-ref" : "org-ansnote-value"} dangerouslySetInnerHTML={{ __html: richTextHtml(info.correct, true) }} />
      )}
      {info.accept ? (
        <div className="org-ansnote-accept">
          <span>也可接受</span>
          <span dangerouslySetInnerHTML={{ __html: richTextHtml(info.accept, true) }} />
        </div>
      ) : null}
      {info.referenceExtra ? (
        <details className="org-ansnote-ref">
          <summary>参考文本</summary>
          <div className="org-ansnote-value" dangerouslySetInnerHTML={{ __html: richTextHtml(info.referenceExtra, true) }} />
        </details>
      ) : null}
      {q.explanation ? (
        <div className="org-ansnote-explain">
          <span className="org-ansnote-explain-label">解析</span>
          <span dangerouslySetInnerHTML={{ __html: richTextHtml(q.explanation, true) }} />
        </div>
      ) : null}
    </div>
  );
}

function ScorePlanDialog({
  open,
  onClose,
  setId,
  currentTotal,
  onApplied,
}: {
  open: boolean;
  onClose: () => void;
  setId: number;
  currentTotal: number;
  onApplied: () => Promise<void>;
}) {
  const [total, setTotal] = useState(String(currentTotal > 0 ? currentTotal : 100));
  const [instructions, setInstructions] = useState("");
  const [plan, setPlan] = useState<ScorePlanResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setTotal(String(currentTotal > 0 ? currentTotal : 100));
    setInstructions("");
    setPlan(null);
    setBusy(false);
    setApplying(false);
    setError("");
  }, [open, currentTotal]);

  const locked = busy || applying;

  function changeTotal(value: string) {
    setTotal(value);
    setPlan(null);
    setError("");
  }

  function changeInstructions(value: string) {
    setInstructions(value);
    setPlan(null);
    setError("");
  }

  async function generate() {
    if (!total.trim()) {
      setError("请填写目标总分。");
      return;
    }
    const target = Number(total);
    if (!Number.isInteger(target) || target < 1 || target > 10000) {
      setError("目标总分需要是 1 到 10000 之间的整数。");
      return;
    }
    setBusy(true);
    setError("");
    setPlan(null);
    try {
      const result = await api.aiPlanScores(setId, target, instructions.trim() || undefined);
      setPlan(result);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  async function apply() {
    if (!plan) return;
    setApplying(true);
    setError("");
    try {
      const summary = await api.applyScorePlan(setId, plan.items);
      await onApplied();
      toast.success("分值已更新，共 " + summary.total_points + " 分");
      onClose();
    } catch (e) {
      setError(errText(e));
    } finally {
      setApplying(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!locked) onClose();
      }}
      title="AI 重新分配分值"
      width={720}
    >
      <div style={{ display: "grid", gap: 14 }}>
        <div className="field">
          <label htmlFor="org-score-total">目标总分</label>
          <input
            id="org-score-total"
            className="input"
            type="number"
            min={1}
            max={10000}
            step={1}
            value={total}
            disabled={locked}
            onChange={(e) => changeTotal(e.target.value)}
          />
        </div>

        <div className="field">
          <label htmlFor="org-score-instr">分配要求（可选）</label>
          <textarea
            id="org-score-instr"
            className="textarea"
            rows={3}
            style={{ minHeight: 78 }}
            placeholder="例如：选择题每题 5 分，解答题按步骤给分。"
            value={instructions}
            disabled={locked}
            onChange={(e) => changeInstructions(e.target.value)}
          />
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <button type="button" className="btn btn-primary" onClick={() => void generate()} disabled={locked}>
            {busy ? <Loader2 size={15} className="spin" /> : <Sparkles size={15} />}
            {busy ? "分配中…" : "AI 分配"}
          </button>
          <button type="button" className="btn" onClick={onClose} disabled={locked}>
            取消
          </button>
          {plan ? (
            <span className="small muted">
              目标 {plan.total} 分 · 已分配 {plan.allocated} 分 · 模型 {plan.model || "—"}
            </span>
          ) : null}
        </div>

        {error ? (
          <div
            role="alert"
            style={{
              border: "1px solid color-mix(in srgb, var(--bad) 30%, var(--line))",
              background: "color-mix(in srgb, var(--bad) 8%, var(--surface))",
              color: "var(--bad)",
              borderRadius: 10,
              padding: "9px 12px",
              fontSize: 12.5,
              lineHeight: 1.7,
              whiteSpace: "pre-wrap",
            }}
          >
            {error}
          </div>
        ) : null}

        {plan ? (
          <div>
            {plan.note ? (
              <div className="small muted" style={{ lineHeight: 1.7 }}>
                {plan.note}
              </div>
            ) : null}
            <div
              style={{
                maxHeight: 280,
                overflow: "auto",
                border: "1px solid var(--line)",
                borderRadius: 10,
                marginTop: 8,
              }}
            >
              {plan.items.map((item) => (
                <div
                  key={item.number}
                  style={{
                    display: "grid",
                    gridTemplateColumns: "58px 64px minmax(0, 1fr)",
                    gap: 10,
                    alignItems: "baseline",
                    padding: "8px 12px",
                    borderBottom: "1px solid var(--line)",
                  }}
                >
                  <span className="small muted">第 {item.number} 题</span>
                  <b style={{ fontVariantNumeric: "tabular-nums" }}>{item.points} 分</b>
                  <span className="small muted">{item.reason || "—"}</span>
                </div>
              ))}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginTop: 12 }}>
              <button type="button" className="btn btn-primary" onClick={() => void apply()} disabled={locked}>
                {applying ? <Loader2 size={15} className="spin" /> : <Check size={15} />}
                {applying ? "应用中…" : "应用分值"}
              </button>
              <span className="small muted">进行中的练习会按新分值重算。</span>
            </div>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

function AnswerPanel({ q }: { q: Question }) {
  const info = answerInfo(q);
  return (
    <div className={"org-qa" + (!q.explanation ? " is-solo" : "")}>
      <section className={"org-answer" + (info.subjective ? " is-ref" : "")} aria-label={info.label}>
        <div className="org-ans-head">
          <span className="org-ans-label">{info.label}</span>
          {!info.subjective ? <span className="org-ans-hint">{qtypeLabel(q.qtype)}</span> : null}
        </div>
        <div className={info.subjective ? "org-ref" : "org-ans-value"} dangerouslySetInnerHTML={{ __html: richTextHtml(info.correct, true) }} />
        {info.accept ? (
          <div className="org-accept">
            <span className="org-accept-k">也可接受</span>
            <span className="org-accept-v" dangerouslySetInnerHTML={{ __html: richTextHtml(info.accept, true) }} />
          </div>
        ) : null}
        {info.referenceExtra ? (
          <details className="org-ref-extra">
            <summary>参考文本</summary>
            <div dangerouslySetInnerHTML={{ __html: richTextHtml(info.referenceExtra, true) }} />
          </details>
        ) : null}
      </section>
      {q.explanation ? (
        <section className="org-explain" aria-label="解析">
          <div className="org-ans-head">
            <span className="org-ans-label">解析</span>
          </div>
          <div className="org-explain-body" dangerouslySetInnerHTML={{ __html: richTextHtml(q.explanation, true) }} />
        </section>
      ) : null}
    </div>
  );
}

function MergedAnswer({
  q,
  flash,
  tagMap,
  saving,
  editing,
  onSaveTags,
  onSaveType,
  onSaveAnswer,
  onAddImage,
  onCollect,
  onSavePoints,
}: {
  q: Question;
  flash: boolean;
  tagMap: TagMap;
  saving?: string;
  editing: boolean;
  onSaveTags: (tags: string[]) => Promise<void>;
  onSaveType: (qtype: QType) => Promise<void>;
  onSaveAnswer: (answer: Record<string, any>) => Promise<void>;
  onAddImage: (stem: string) => Promise<void>;
  onCollect: () => Promise<void>;
  onSavePoints: (points: number) => Promise<void>;
}) {
  const info = answerInfo(q);
  const longRef = info.subjective && info.correct.length > 260;
  return (
    <div className={"org-merged" + (flash ? " focus-flash" : "")} id={"paper-qa-" + q.id}>
      <div className="org-merged-answer">
        <span className="org-merged-label">{info.label}</span>
        {longRef ? (
          <details className="org-merged-ref">
            <summary>展开{info.label}</summary>
            <div className="org-merged-value is-ref" dangerouslySetInnerHTML={{ __html: richTextHtml(info.correct, true) }} />
          </details>
        ) : (
          <span className={info.subjective ? "org-merged-value is-ref" : "org-merged-value"} dangerouslySetInnerHTML={{ __html: richTextHtml(info.correct, true) }} />
        )}
        {info.accept ? (
          <span className="org-merged-accept">
            <span>也可接受</span>
            <span dangerouslySetInnerHTML={{ __html: richTextHtml(info.accept, true) }} />
          </span>
        ) : null}
        {info.referenceExtra ? (
          <details className="org-merged-ref">
            <summary>参考文本</summary>
            <div className="org-merged-value" dangerouslySetInnerHTML={{ __html: richTextHtml(info.referenceExtra, true) }} />
          </details>
        ) : null}
        {q.explanation ? (
          <div className="org-merged-explain">
            <span>解析</span>
            <span dangerouslySetInnerHTML={{ __html: richTextHtml(q.explanation, true) }} />
          </div>
        ) : null}
      </div>
      <div className="org-merged-tools no-print">
        {editing ? (
          <>
            <label className="org-type-wrap" title="修改题型">
              <ListFilter size={12} className="org-type-ico" aria-hidden="true" />
              <QTypeSelect q={q} disabled={Boolean(saving)} onSave={onSaveType} />
              <ChevronDown size={12} className="org-type-arrow" aria-hidden="true" />
            </label>
            <EditAnswerButton q={q} disabled={Boolean(saving)} onSave={onSaveAnswer} />
            <PointsEditor q={q} disabled={Boolean(saving)} onSave={onSavePoints} />
            <TagStrip q={q} tagMap={tagMap} saving={saving} onSaveTags={onSaveTags} compact />
            <ImageButton stem={q.stem} disabled={Boolean(saving)} onAdd={onAddImage} />
          </>
        ) : (
          <>
            {q.tags.length ? (
              <TagStrip q={q} tagMap={tagMap} saving={saving} onSaveTags={onSaveTags} compact editable={false} />
            ) : null}
            <CollectButton disabled={Boolean(saving)} onCollect={onCollect} />
          </>
        )}
      </div>
    </div>
  );
}

function BriefRow({
  q,
  tagMap,
  expanded,
  flash,
  saving,
  editing,
  onToggleExpand,
  onFocus,
  onSaveTags,
  onSaveType,
  onSaveAnswer,
  onAddImage,
  onCollect,
  onSavePoints,
}: {
  q: Question;
  tagMap: TagMap;
  expanded: boolean;
  flash: boolean;
  saving?: string;
  editing: boolean;
  onToggleExpand: () => void;
  onFocus: () => void;
  onSaveTags: (tags: string[]) => Promise<void>;
  onSaveType: (qtype: QType) => Promise<void>;
  onSaveAnswer: (answer: Record<string, any>) => Promise<void>;
  onAddImage: (stem: string) => Promise<void>;
  onCollect: () => Promise<void>;
  onSavePoints: (points: number) => Promise<void>;
}) {
  const info = answerInfo(q);
  const showOptions = q.options.length > 0 && q.qtype !== "cloze";
  const stemLine = plainStem(q.stem) || "（查看材料与完整题干）";
  return (
    <article
      className={"org-brow" + (expanded ? " is-open" : "") + (flash ? " focus-flash" : "")}
      id={"org-q-" + q.id}
    >
      <div className="org-brow-main" onClick={onToggleExpand}>
        <button
          type="button"
          className="org-brow-no"
          onClick={(e) => {
            e.stopPropagation();
            onFocus();
          }}
          title="定位并高亮本题"
          aria-label={"定位第 " + shortNo(q) + " 题"}
        >
          {shortNo(q)}
        </button>
        <span className="org-brow-kind">{qtypeLabel(q.qtype)}</span>
        <span className="org-brow-stem" title={stemLine}>
          {stemLine}
        </span>
        <span className="org-brow-tags">
          <TagChips tags={q.tags} tagMap={tagMap} mode="plain" max={3} />
        </span>
        <span className="org-brow-points">{q.points} 分</span>
        <button
          type="button"
          className="org-brow-chev"
          onClick={(e) => {
            e.stopPropagation();
            onToggleExpand();
          }}
          aria-expanded={expanded}
          aria-label={expanded ? "收起本题" : "展开本题"}
        >
          <ChevronDown size={15} />
        </button>
      </div>
      {expanded ? (
        <div className="org-brow-detail">
          <div className="org-brow-fullstem" dangerouslySetInnerHTML={{ __html: richStemHtml(q.stem) }} />
          {showOptions ? (
            <div className="org-opts">
              {q.options.map((option) => {
                const isCorrect = info.keys.has(option.key);
                return (
                  <div className={"org-opt" + (isCorrect ? " is-correct" : "")} key={option.key}>
                    <span className="org-opt-k">{option.key}</span>
                    <span className="org-opt-t" dangerouslySetInnerHTML={{ __html: richInlineHtml(option.text) }} />
                    {isCorrect ? <Check size={14} className="org-opt-check" aria-hidden="true" /> : null}
                  </div>
                );
              })}
            </div>
          ) : null}
          <AnswerPanel q={q} />
          {editing ? (
            <>
              <div className="org-brow-tools no-print">
                <label className="org-type-wrap" title="修改题型">
                  <ListFilter size={12} className="org-type-ico" aria-hidden="true" />
                  <QTypeSelect q={q} disabled={Boolean(saving)} onSave={onSaveType} />
                  <ChevronDown size={12} className="org-type-arrow" aria-hidden="true" />
                </label>
                <EditAnswerButton q={q} disabled={Boolean(saving)} onSave={onSaveAnswer} />
                <PointsEditor q={q} disabled={Boolean(saving)} onSave={onSavePoints} />
                <ImageButton stem={q.stem} disabled={Boolean(saving)} onAdd={onAddImage} />
              </div>
              <TagStrip q={q} tagMap={tagMap} saving={saving} onSaveTags={onSaveTags} />
            </>
          ) : (
            <div className="org-brow-tools no-print">
              <TagStrip q={q} tagMap={tagMap} saving={saving} onSaveTags={onSaveTags} editable={false} />
              <CollectButton disabled={Boolean(saving)} onCollect={onCollect} />
            </div>
          )}
        </div>
      ) : null}
    </article>
  );
}
