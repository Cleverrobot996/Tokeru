import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useInfiniteQuery, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  Folder,
  Inbox,
  Layers,
  ListChecks,
  Loader2,
  MoreHorizontal,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Search,
  ShoppingBasket,
  Tags,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { api } from "../lib/api";
import { describeAttempt, useNowMs } from "../lib/attemptView";
import { lastAttemptQuestionNumber } from "../lib/attemptPosition";
import { fmtTime, qtypeLabel } from "../lib/labels";
import { syncAttemptQueries } from "../lib/querySync";
import { getSessionState, questionsFromCatalog, sessionActions, useSessionState } from "../lib/session";
import { isValidCustomMinutes, parseCustomMinutes } from "../lib/timer";
import type { AttemptSummary, Folder as FolderItem, Material, Question, SetSummary, TagGroup } from "../lib/types";
import { PaperDoc, PaperQuestion, shortNo, shortSection, type PaperGroup } from "../components/PaperView";
import StartPracticeDialog from "../components/StartPracticeDialog";
import { TagBoard } from "../components/TagBoard";
import { TagChips } from "../components/TagChips";
import { Button, Chip, Modal } from "../components/ui";

/* 题库：标签 / 试卷 / 文件夹筛选 + 固定 368x200 试卷卡 + 按试卷分组的题目卡 + 选题篮。 */

type Display = "both" | "sets" | "questions";
type SortKey = "number_asc" | "number_desc" | "added_asc" | "added_desc";
type FolderSel = "all" | "unfiled" | number;
type Density = "brief" | "detail";
type BankView = {
  query: string;
  display: Display;
  sort: SortKey;
  selTags: string[];
  selQtypes: string[];
  selSets: number[];
  folderSel: FolderSel;
  density: Density;
  /** 选题篮的题目排序方式，跨路由保留。 */
  basketOrder: "set" | "picked";
};

type DetailBundle = {
  set: SetSummary;
  questions: Question[];
  groups: PaperGroup[];
  materials: Map<number, Material>;
  meta: string[];
  eyebrow: string;
  picked: number;
  allOn: boolean;
  loading: boolean;
  error: unknown;
};

const BASKET_KEY = "tokero:bank-basket";
const VIEW_KEY = "tokeru.bank.filters.v1";
const DISPLAYS: Display[] = ["both", "sets", "questions"];
const SORTS: SortKey[] = ["number_asc", "number_desc", "added_asc", "added_desc"];
const DENSITIES: Density[] = ["brief", "detail"];

function defaultBankView(): BankView {
  return { query: "", display: "both", sort: "number_asc", selTags: [], selQtypes: [], selSets: [], folderSel: "all", density: "brief", basketOrder: "set" };
}

/** 返回题库时恢复筛选/显示状态；字段逐项校验，损坏或缺失时回退默认值。 */
function loadBankView(): BankView {
  const fallback = defaultBankView();
  try {
    const raw = sessionStorage.getItem(VIEW_KEY);
    if (!raw) return fallback;
    const data: unknown = JSON.parse(raw);
    if (!data || typeof data !== "object") return fallback;
    const v = data as Record<string, unknown>;
    const strings = (x: unknown) => (Array.isArray(x) ? x.filter((i): i is string => typeof i === "string") : []);
    const numbers = (x: unknown) => (Array.isArray(x) ? x.filter((i): i is number => typeof i === "number" && Number.isFinite(i)) : []);
    const folder = v.folderSel;
    return {
      query: typeof v.query === "string" ? v.query : fallback.query,
      display: DISPLAYS.includes(v.display as Display) ? (v.display as Display) : fallback.display,
      sort: SORTS.includes(v.sort as SortKey) ? (v.sort as SortKey) : fallback.sort,
      selTags: strings(v.selTags),
      selQtypes: strings(v.selQtypes),
      selSets: numbers(v.selSets),
      folderSel: typeof folder === "number" && Number.isFinite(folder) ? folder : folder === "unfiled" ? "unfiled" : "all",
      density: DENSITIES.includes(v.density as Density) ? (v.density as Density) : fallback.density,
      basketOrder: v.basketOrder === "picked" || v.basketOrder === "set" ? v.basketOrder : fallback.basketOrder,
    };
  } catch {
    return fallback;
  }
}

function errorText(e: unknown) {
  if (e instanceof Error) return e.message;
  if (typeof e === "string" && e.trim()) return e;
  return "操作没有完成，请重试。";
}

function shortSource(source: string) {
  const text = (source ?? "").trim();
  const first = text.split("；")[0].trim() || text;
  return first.length > 26 ? first.slice(0, 26) + "…" : first;
}

function clipStem(text: string, max = 160) {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  return clean.length > max ? clean.slice(0, max) + "…" : clean;
}

type BankValidation = { valid: Question[]; missingIds: number[] };
let bankValidationInFlight: { key: string; promise: Promise<BankValidation> } | null = null;

/** 校验已选题目是否仍存在；同一批 ID 的并发请求合并为一次，避免重复读取。 */
function validateBankSelection(ids: number[]): Promise<BankValidation> {
  const key = ids.join(",");
  if (bankValidationInFlight && bankValidationInFlight.key === key) return bankValidationInFlight.promise;
  const entry: { key: string; promise: Promise<BankValidation> } = {
    key,
    promise: Promise.resolve({ valid: [], missingIds: [] }),
  };
  entry.promise = api
    .getQuestions(ids)
    .then((list) => {
      const valid = list.filter((q) => ids.includes(q.id));
      const validSet = new Set(valid.map((q) => q.id));
      return { valid, missingIds: ids.filter((id) => !validSet.has(id)) };
    })
    .finally(() => {
      if (bankValidationInFlight === entry) bankValidationInFlight = null;
    });
  bankValidationInFlight = entry;
  return entry.promise;
}

export default function BankPage() {
  const nav = useNavigate();
  const location = useLocation();
  const here = location.pathname + location.search;
  const qc = useQueryClient();
  const pageRef = useRef<HTMLDivElement | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const basketRef = useRef<HTMLElement | null>(null);
  const cancelRenameRef = useRef(false);
  const renameBusyRef = useRef(false);

  const [initialView] = useState(loadBankView);
  const [query, setQuery] = useState(initialView.query);
  const [display, setDisplay] = useState<Display>(initialView.display);
  const [sort, setSort] = useState<SortKey>(initialView.sort);
  const [selTags, setSelTags] = useState<string[]>(initialView.selTags);
  const [selQtypes, setSelQtypes] = useState<string[]>(initialView.selQtypes);
  const [tagQuery, setTagQuery] = useState("");
  const [selSets, setSelSets] = useState<number[]>(initialView.selSets);
  const [folderSel, setFolderSel] = useState<FolderSel>(initialView.folderSel);
  const [density, setDensity] = useState<Density>(initialView.density);
  const session = useSessionState();
  const selectedIds = session.bankSelected;
  const bankCatalog = session.bankCatalog;
  const selected = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectedCount = selectedIds.length;
  const [basketOpen, setBasketOpen] = useState(() => {
    try {
      return localStorage.getItem(BASKET_KEY) !== "0";
    } catch {
      return true;
    }
  });
  const [busy, setBusy] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [titleDraft, setTitleDraft] = useState("");
  const [menu, setMenu] = useState<{ setId: number; x: number; y: number } | null>(null);
  const [folderCreating, setFolderCreating] = useState(false);
  const [folderDraft, setFolderDraft] = useState("");
  const [folderRenaming, setFolderRenaming] = useState<number | null>(null);
  const [folderDeleting, setFolderDeleting] = useState<number | null>(null);
  const [tagBoardOpen, setTagBoardOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<SetSummary | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [selectingAll, setSelectingAll] = useState(false);
  const [selectedAllKey, setSelectedAllKey] = useState<string | null>(null);
  const [practiceTarget, setPracticeTarget] = useState<{ setId: number; restart: boolean } | null>(null);
  const [basketOrder, setBasketOrder] = useState<"set" | "picked">(initialView.basketOrder);
  const [timerChoice, setTimerChoice] = useState("unlimited");
  const [customMinutes, setCustomMinutes] = useState("30");
  const [createError, setCreateError] = useState("");
  const [validating, setValidating] = useState(() => getSessionState().bankSelected.length > 0);
  const [validateError, setValidateError] = useState("");
  const [missingNotice, setMissingNotice] = useState<{ labels: string[]; kept: number } | null>(null);
  const validationRef = useRef(false);
  const seenDetailRef = useRef(new WeakSet<object>());
  const PAGE_SIZE = 200;

  const setsQ = useQuery({ queryKey: ["sets"], queryFn: api.listSets });
  const tagsQ = useQuery({ queryKey: ["tags"], queryFn: api.listTags });
  const tagGroupsQ = useQuery({ queryKey: ["tagGroups"], queryFn: api.listTagGroups });
  const qtypesQ = useQuery({ queryKey: ["qtypes"], queryFn: api.listQtypes });
  const draftsQ = useQuery({ queryKey: ["records", "drafts", "exam"], queryFn: () => api.listDrafts({ mode: "exam" }) });
  const foldersQ = useQuery({ queryKey: ["folders"], queryFn: api.listFolders });
  const settingsQ = useQuery({ queryKey: ["settings"], queryFn: api.getSettings });
  const now = useNowMs(10_000);

  // 搜索关键词、标签、试卷、文件夹、排序全部交给后端，在完整筛选结果上分页并返回真实总数。
  const serverFilters = useMemo(
    () => ({
      q: query.trim() || undefined,
      tags: selTags.length ? selTags : undefined,
      qtypes: selQtypes.length ? selQtypes : undefined,
      set_ids: selSets.length ? selSets : undefined,
      folder_id: typeof folderSel === "number" ? folderSel : undefined,
      unfiled: folderSel === "unfiled" ? true : undefined,
      sort,
      archived: "active" as const,
    }),
    [query, selTags, selQtypes, selSets, folderSel, sort],
  );
  const bankKey = useMemo(
    () => JSON.stringify({
      q: serverFilters.q ?? "",
      tags: serverFilters.tags ?? [],
      qtypes: serverFilters.qtypes ?? [],
      sets: serverFilters.set_ids ?? [],
      folder_id: serverFilters.folder_id ?? null,
      unfiled: serverFilters.unfiled ?? false,
      sort: serverFilters.sort,
    }),
    [serverFilters],
  );
  const bankQ = useInfiniteQuery({
    queryKey: ["bank", bankKey],
    queryFn: ({ pageParam }) => api.listBank({ ...serverFilters, limit: PAGE_SIZE, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (last, all) => {
      const loaded = all.reduce((sum, page) => sum + page.questions.length, 0);
      return loaded < last.total ? loaded : null;
    },
  });

  const sets: SetSummary[] = useMemo(() => setsQ.data ?? [], [setsQ.data]);
  const tags = useMemo(() => tagsQ.data ?? [], [tagsQ.data]);
  const tagGroups: TagGroup[] = useMemo(() => tagGroupsQ.data ?? [], [tagGroupsQ.data]);
  const qtypes = useMemo(() => qtypesQ.data ?? [], [qtypesQ.data]);
  const folders: FolderItem[] = useMemo(() => foldersQ.data ?? [], [foldersQ.data]);
  /** 每份试卷最近一次进行中的整卷草稿，用于试卷卡的继续/重新开始入口。 */
  const draftBySet = useMemo(() => {
    const map = new Map<number, AttemptSummary>();
    for (const r of draftsQ.data ?? []) {
      if (r.status !== "in_progress" || r.mode !== "exam" || r.set_id == null) continue;
      const prev = map.get(r.set_id);
      if (!prev) {
        map.set(r.set_id, r);
        continue;
      }
      const at = r.last_saved_at ?? r.started_at;
      const pt = prev.last_saved_at ?? prev.started_at;
      if (at > pt || (at === pt && r.id > prev.id)) map.set(r.set_id, r);
    }
    return map;
  }, [draftsQ.data]);
  const questions: Question[] = useMemo(() => {
    const seen = new Set<number>();
    const out: Question[] = [];
    for (const page of bankQ.data?.pages ?? []) {
      for (const q of page.questions) {
        if (!seen.has(q.id)) { seen.add(q.id); out.push(q); }
      }
    }
    return out;
  }, [bankQ.data]);
  const totalQuestions = bankQ.data?.pages[0]?.total ?? 0;
  const matchedSetIds = useMemo(
    () => new Set(bankQ.data?.pages[0]?.matched_set_ids ?? []),
    [bankQ.data],
  );

  // 读到的题目写入会话目录：选题可能来自已翻走的分页或全选结果，跨路由回来仍能显示题号、分值与所属试卷。
  useEffect(() => {
    if (questions.length) sessionActions.rememberQuestions(questions);
  }, [questions]);

  const loading = setsQ.isPending || bankQ.isPending;
  const loadError = setsQ.error ?? tagsQ.error ?? foldersQ.error ?? bankQ.error;

  const setMap = useMemo(() => new Map(sets.map((s) => [s.id, s] as const)), [sets]);
  const folderMap = useMemo(() => new Map(folders.map((f) => [f.id, f] as const)), [folders]);
  const questionMap = useMemo(() => new Map(questions.map((q) => [q.id, q] as const)), [questions]);
  const tagMap = useMemo(() => new Map(tags.map((t) => [t.name, t] as const)), [tags]);

  const tagSet = useMemo(() => new Set(selTags), [selTags]);
  const qtypeSet = useMemo(() => new Set(selQtypes), [selQtypes]);
  const setSet = useMemo(() => new Set(selSets), [selSets]);
  const needle = query.trim().toLowerCase();

  // 标签被删除后，已选列表里不能留下一个不存在的标签。
  useEffect(() => {
    if (!tagsQ.data) return;
    const known = new Set(tagsQ.data.map((t) => t.name));
    setSelTags((prev) => {
      const next = prev.filter((name) => known.has(name));
      return next.length === prev.length ? prev : next;
    });
  }, [tagsQ.data]);

  // 题型已不存在（例如试卷被删）时，不保留失效的已选题型。
  useEffect(() => {
    if (!qtypesQ.data) return;
    const known = new Set<string>(qtypesQ.data.map((t) => t.qtype));
    setSelQtypes((prev) => {
      const next = prev.filter((name) => known.has(name));
      return next.length === prev.length ? prev : next;
    });
  }, [qtypesQ.data]);

  // 文件夹被删除后，不让已选文件夹停在一个不存在的 id 上。
  useEffect(() => {
    if (!foldersQ.data || typeof folderSel !== "number") return;
    if (!foldersQ.data.some((f) => f.id === folderSel)) setFolderSel("all");
  }, [foldersQ.data, folderSel]);

  const folderSetMatches = useCallback(
    (s: SetSummary) => {
      if (folderSel === "all") return true;
      if (folderSel === "unfiled") return s.folder_id == null;
      return s.folder_id === folderSel;
    },
    [folderSel],
  );

  const folderQuestionMatches = useCallback(
    (q: Question) => {
      if (folderSel === "all") return true;
      const f = setMap.get(q.set_id)?.folder_id ?? null;
      if (folderSel === "unfiled") return f == null;
      return f === folderSel;
    },
    [folderSel, setMap],
  );

  /**
   * 标签筛选按「标签栏」分组：同栏内多个标签 OR，不同栏之间 AND，没选标签的栏不参与限制。
   * 题目标签与所属试卷的标签都算命中（卷级标签如「真题」能覆盖整卷题目）。
   */
  const tagBarOf = useCallback(
    (name: string) => {
      const t = tagMap.get(name);
      if (!t || t.group_id == null) return "ungrouped";
      return "group-" + t.group_id;
    },
    [tagMap],
  );
  const selectedByBar = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const name of selTags) {
      const key = tagBarOf(name);
      const set = map.get(key);
      if (set) set.add(name);
      else map.set(key, new Set([name]));
    }
    return map;
  }, [selTags, tagBarOf]);
  const tagLabel = useCallback(
    (name: string) => {
      const group = tagMap.get(name)?.group_name;
      return group ? group + "：" + name : name;
    },
    [tagMap],
  );
  const matchesTag = useCallback(
    (q: Question, name: string) => q.tags.includes(name) || !!setMap.get(q.set_id)?.tags.includes(name),
    [setMap],
  );
  const matchesTagBars = useCallback(
    (q: Question, exceptBar?: string) => {
      for (const [bar, names] of selectedByBar) {
        if (bar === exceptBar) continue;
        let hit = false;
        for (const name of names) {
          if (matchesTag(q, name)) {
            hit = true;
            break;
          }
        }
        if (!hit) return false;
      }
      return true;
    },
    [selectedByBar, matchesTag],
  );
  /** 搜索、试卷选择、文件夹这些基础条件，和标签栏正交。 */
  const baseQuestionMatches = useCallback(
    (q: Question) => {
      if (setSet.size > 0 && !setSet.has(q.set_id)) return false;
      if (!folderQuestionMatches(q)) return false;
      if (needle) {
        const hay = (q.stem + " " + (q.label ?? "") + " " + q.tags.join(" ")).toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    },
    [setSet, folderQuestionMatches, needle],
  );

  // 后端已经完成筛选与排序，这里不再基于「前 200 条」做本地过滤。
  const visibleQuestions = questions;
  /** 命中的题目所属试卷也要出现在试卷区，否则「筛出 1 份 / 20 道」和空白试卷区会打架。 */
  const visibleQuestionSetIds = matchedSetIds;

  const visibleSets = useMemo(
    () =>
      sets.filter((s) => {
        if (!folderSetMatches(s)) return false;
        if (setSet.size > 0 && !setSet.has(s.id)) return false;
        if ((selTags.length > 0 || selQtypes.length > 0) && !visibleQuestionSetIds.has(s.id)) return false;
        if (needle) {
          const hay = (s.title + " " + s.subtitle + " " + s.source + " " + (s.year ?? "")).toLowerCase();
          if (!hay.includes(needle) && !visibleQuestionSetIds.has(s.id)) return false;
        }
        return true;
      }),
    [sets, folderSetMatches, setSet, selTags.length, selQtypes.length, needle, visibleQuestionSetIds],
  );

  const questionCmp = useCallback(
    (a: Question, b: Question) => {
      if (sort === "added_asc") return a.id - b.id;
      if (sort === "added_desc") return b.id - a.id;
      if (sort === "number_desc") return b.number - a.number;
      return a.number - b.number;
    },
    [sort],
  );
  /** 原卷顺序：分区内保持试卷自己的题序，不跟着工具条排序变。 */
  const paperCmp = useCallback(
    (a: Question, b: Question) => a.position - b.position || a.number - b.number || a.id - b.id,
    [],
  );

  const groups = useMemo(() => {
    const bySet = new Map<number, Question[]>();
    for (const q of visibleQuestions) {
      const list = bySet.get(q.set_id);
      if (list) list.push(q);
      else bySet.set(q.set_id, [q]);
    }
    const order: number[] = [];
    for (const s of sets) if (bySet.has(s.id)) order.push(s.id);
    for (const id of bySet.keys()) if (!order.includes(id)) order.push(id);
    return order.map((id) => {
      const list = (bySet.get(id) ?? []).slice().sort(questionCmp);
      return {
        id,
        title: setMap.get(id)?.title ?? "试卷 " + id,
        questions: list,
      };
    });
  }, [visibleQuestions, sets, setMap, questionCmp]);

  const needDetail = display !== "sets" && density === "detail";
  /** 原卷要跟着题目筛选走：即使标题搜索没命中试卷，只要有题命中，也铺开它所属的试卷。 */
  const detailCandidates = useMemo(() => {
    const withQuestion = new Set(visibleQuestions.map((q) => q.set_id));
    return sets.filter((s) => withQuestion.has(s.id));
  }, [sets, visibleQuestions]);
  const detailSets = useMemo(() => detailCandidates.slice(0, 6), [detailCandidates]);
  const detailQueries = useQueries({
    queries: detailSets.map((s) => ({
      queryKey: ["set", s.id],
      queryFn: () => api.getSet(s.id),
      enabled: needDetail,
    })),
  });

  // 详细模式展开原卷时，把整卷题目也记入会话目录，便于跨筛选保留选择。
  useEffect(() => {
    const fresh: Question[] = [];
    for (const q of detailQueries) {
      if (q.data && !seenDetailRef.current.has(q.data)) {
        seenDetailRef.current.add(q.data);
        fresh.push(...q.data.questions);
      }
    }
    if (fresh.length) sessionActions.rememberQuestions(fresh);
  });

  const detailBundles = useMemo<DetailBundle[]>(() => {
    return detailSets.map((s, index) => {
      const query = detailQueries[index];
      const setQuestions = visibleQuestions
        .filter((q) => q.set_id === s.id)
        .slice()
        .sort(paperCmp);
      const picked = setQuestions.filter((q) => selected.has(q.id)).length;
      const meta = [
        s.question_count + " 题",
        s.section_count + " 分区",
        s.total_points + " 分",
        s.duration_minutes ? s.duration_minutes + " 分钟" : "",
        picked > 0 ? "已选 " + picked : "",
      ].filter(Boolean);
      const eyebrow = ["原卷", s.year == null ? "" : String(s.year), s.source ? shortSource(s.source) : ""]
        .filter(Boolean)
        .join(" · ");
      const base: DetailBundle = {
        set: s,
        questions: setQuestions,
        groups: [],
        materials: new Map<number, Material>(),
        meta,
        eyebrow,
        picked,
        allOn: setQuestions.length > 0 && picked === setQuestions.length,
        loading: !query?.data && !query?.error,
        error: query?.error ?? null,
      };
      if (!query?.data) return base;

      const detail = query.data;
      const sections = detail.sections.slice().sort((a, b) => a.position - b.position || a.id - b.id);
      const bySection = new Map<number, Question[]>();
      for (const q of setQuestions) {
        const list = bySection.get(q.section_id);
        if (list) list.push(q);
        else bySection.set(q.section_id, [q]);
      }
      const groups: PaperGroup[] = [];
      for (const section of sections) {
        const list = bySection.get(section.id) ?? [];
        if (list.length === 0) continue;
        const points = list.reduce((sum, q) => sum + q.points, 0);
        groups.push({
          id: section.id,
          title: section.title,
          meta: list.length + " 题 · " + points + " 分",
          section,
          questions: list,
        });
      }
      const known = new Set(sections.map((section) => section.id));
      const rest = setQuestions.filter((q) => !known.has(q.section_id));
      if (rest.length > 0) {
        const points = rest.reduce((sum, q) => sum + q.points, 0);
        groups.push({
          id: "other-" + s.id,
          title: "其他题目",
          meta: rest.length + " 题 · " + points + " 分",
          questions: rest,
          supplementary: true,
        });
      }

      return {
        ...base,
        groups,
        materials: new Map(detail.materials.map((m) => [m.id, m] as const)),
      };
    });
  }, [detailSets, detailQueries, visibleQuestions, selected, paperCmp]);

  const selectedQuestions = useMemo(
    () => questionsFromCatalog(bankCatalog, selectedIds),
    [bankCatalog, selectedIds],
  );

  const selectedPoints = useMemo(
    () => selectedQuestions.reduce((sum, q) => sum + q.points, 0),
    [selectedQuestions],
  );

  /** 挂载时校验一次已选题目是否仍存在；失效项立即从会话选题中剔除，并列出原题号供核对。 */
  const validateSelection = useCallback(async () => {
    if (validationRef.current) return;
    const ids = getSessionState().bankSelected.slice();
    if (ids.length === 0) {
      setValidating(false);
      setValidateError("");
      return;
    }
    validationRef.current = true;
    setValidating(true);
    setValidateError("");
    try {
      const { valid, missingIds } = await validateBankSelection(ids);
      sessionActions.rememberQuestions(valid);
      const current = getSessionState();
      const requested = new Set(ids);
      const validSet = new Set(valid.map((q) => q.id));
      // 校验期间用户新加的题不在本次请求里，保留它们，只剔除本次确认缺失的旧选择。
      const extra = current.bankSelected.filter((id) => !requested.has(id));
      const missingNow = missingIds.filter((id) => current.bankSelected.includes(id));
      const labels = missingNow.map((id) => {
        const q = current.bankCatalog[id];
        return q ? "第 " + shortNo(q) + " 题（ID " + id + "）" : "ID " + id;
      });
      sessionActions.pruneBank([...validSet, ...extra]);
      if (missingNow.length > 0) {
        setMissingNotice({ labels, kept: getSessionState().bankSelected.length });
      }
    } catch (e) {
      setValidateError(errorText(e));
    } finally {
      validationRef.current = false;
      setValidating(false);
    }
  }, []);

  useEffect(() => {
    void validateSelection();
  }, [validateSelection]);

  useEffect(() => {
    if (selectedCount === 0 && validateError) setValidateError("");
  }, [selectedCount, validateError]);

  useEffect(() => {
    setCreateError("");
  }, [selectedIds, timerChoice, customMinutes]);

  const timerPresets = useMemo(() => {
    const raw = settingsQ.data?.timer_presets;
    const seen = new Set<number>();
    const out: number[] = [];
    if (Array.isArray(raw)) {
      for (const n of raw) {
        if (typeof n !== "number" || !isValidCustomMinutes(n) || seen.has(n)) continue;
        seen.add(n);
        out.push(n);
      }
    }
    out.sort((a, b) => a - b);
    return out.length > 0 ? out : [30, 60, 90];
  }, [settingsQ.data]);
  const currentPreset = timerChoice.startsWith("p:") ? Number(timerChoice.slice(2)) : null;
  const presetOptions =
    currentPreset != null && isValidCustomMinutes(currentPreset) && !timerPresets.includes(currentPreset)
      ? [...timerPresets, currentPreset].sort((a, b) => a - b)
      : timerPresets;
  const parsedCustom = parseCustomMinutes(customMinutes);
  const timerValid = timerChoice !== "custom" || parsedCustom.ok;
  let timerMinutes = 0;
  if (timerChoice === "custom") timerMinutes = parsedCustom.ok ? parsedCustom.minutes : 0;
  else if (currentPreset != null && isValidCustomMinutes(currentPreset)) timerMinutes = currentPreset;
  const timerSummary =
    timerChoice === "unlimited"
      ? "不限时"
      : timerChoice === "custom"
        ? parsedCustom.ok
          ? parsedCustom.minutes + " 分钟"
          : "计时待修正"
        : timerMinutes + " 分钟";
  const timerError = timerChoice === "custom" && !parsedCustom.ok ? parsedCustom.message : "";
  const canStart = selectedCount > 0 && !busy && timerValid && !validating && !validateError;
  const barError = validateError ? "校验已选题目失败：" + validateError : createError || timerError;
  const barHint = validating && selectedCount > 0 ? "正在校验已选题目…" : "";

  const basketGroups = useMemo(() => {
    const bySet = new Map<number, Question[]>();
    for (const q of selectedQuestions) {
      const list = bySet.get(q.set_id);
      if (list) list.push(q);
      else bySet.set(q.set_id, [q]);
    }
    const rank = new Map(sets.map((s, i) => [s.id, i] as const));
    return Array.from(bySet.entries())
      .sort((a, b) => (rank.get(a[0]) ?? 9999) - (rank.get(b[0]) ?? 9999) || a[0] - b[0])
      .map(([setId, qs]) => ({
        id: setId,
        title: setMap.get(setId)?.title ?? "试卷 " + setId,
        questions: qs.slice().sort((a, b) => a.number - b.number),
      }));
  }, [selectedQuestions, sets, setMap]);

  const shownTags = useMemo(() => {
    const n = tagQuery.trim().toLowerCase();
    if (!n) return tags;
    return tags.filter((t) => t.name.toLowerCase().includes(n));
  }, [tags, tagQuery]);

  const tagBars = useMemo(() => {
    const ordered = tagGroups.slice().sort((a, b) => a.position - b.position || a.id - b.id);
    // 固定先展示学科/难度两栏；题型改由结构化面板筛选，名为「题型」的旧标签组退回未归类。
    const fixed = [
      { name: "学科", color: "violet" },
      { name: "难度", color: "amber" },
    ];
    const visibleGroups = ordered.filter((group) => group.name !== "题型");
    if (visibleGroups.length === 0) {
      const bars = fixed.map((slot) => ({
        key: "fixed-" + slot.name,
        name: slot.name,
        color: slot.color,
        tags: [] as typeof shownTags,
      }));
      if (shownTags.length > 0) {
        bars.push({ key: "ungrouped", name: "未归类", color: "slate", tags: shownTags });
      }
      return bars;
    }
    const byName = new Map(visibleGroups.map((group) => [group.name, group] as const));
    const bars = fixed.map((slot) => {
      const group = byName.get(slot.name);
      return {
        key: group ? "group-" + group.id : "fixed-" + slot.name,
        name: slot.name,
        color: group?.color ?? slot.color,
        tags: group ? shownTags.filter((t) => t.group_id === group.id) : [],
      };
    });
    const fixedNames = new Set(fixed.map((slot) => slot.name));
    for (const group of visibleGroups) {
      if (fixedNames.has(group.name)) continue;
      bars.push({
        key: "group-" + group.id,
        name: group.name,
        color: group.color,
        tags: shownTags.filter((t) => t.group_id === group.id),
      });
    }
    // 跳过组的标签（group_id 不在 known 里）与未分组标签一起展示，仍可点击筛选。
    const known = new Set(visibleGroups.map((group) => group.id));
    const ungrouped = shownTags.filter((t) => t.group_id == null || !known.has(t.group_id));
    if (ungrouped.length > 0) {
      bars.push({ key: "ungrouped", name: "未归类", color: "slate", tags: ungrouped });
    }
    return bars;
  }, [tagGroups, shownTags]);

  // 标签计数取全局使用量，不再基于已加载的一页题目推算，避免分页后数量忽大忽小或误置灰。
  const tagFacet = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of tags) counts.set(t.name, t.question_count);
    return counts;
  }, [tags]);

  const folderSets = useMemo(() => sets.filter(folderSetMatches), [sets, folderSetMatches]);
  const unfiledCount = useMemo(() => sets.filter((s) => s.folder_id == null).length, [sets]);
  const activeFolderName =
    folderSel === "all"
      ? "全部试卷"
      : folderSel === "unfiled"
        ? "未归类"
        : folderMap.get(folderSel)?.name ?? "文件夹";

  const filtersActive =
    query.trim().length > 0 || selTags.length > 0 || selQtypes.length > 0 || selSets.length > 0 || folderSel !== "all";
  const showSets = display !== "questions" && visibleSets.length > 0;
  const showQuestions = display !== "sets" && visibleQuestions.length > 0;
  const bankEmpty = sets.length === 0 && totalQuestions === 0;
  const allFilteredSelected = totalQuestions > 0 && selectedAllKey === bankKey && selected.size === totalQuestions;

  const folderNameFor = (id: number | null) =>
    id == null ? "未归类" : folderMap.get(id)?.name ?? "未归类";

  const toggleTag = useCallback((name: string) => {
    setSelTags((prev) => (prev.includes(name) ? prev.filter((t) => t !== name) : [...prev, name]));
  }, []);

  const toggleQtype = useCallback((name: string) => {
    setSelQtypes((prev) => (prev.includes(name) ? prev.filter((t) => t !== name) : [...prev, name]));
  }, []);

  const toggleSet = useCallback((id: number) => {
    setSelSets((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }, []);

  const toggleQuestion = useCallback((id: number) => {
    const q = questionMap.get(id) ?? getSessionState().bankCatalog[id];
    if (q) sessionActions.rememberQuestions([q]);
    sessionActions.toggleBank(id);
  }, [questionMap]);

  const toggleGroup = useCallback((list: Question[]) => {
    if (list.length === 0) return;
    sessionActions.rememberQuestions(list);
    const ids = list.map((q) => q.id);
    const idSet = new Set(ids);
    const current = getSessionState().bankSelected;
    const allOn = ids.every((id) => current.includes(id));
    if (allOn) sessionActions.replaceBank(current.filter((id) => !idSet.has(id)));
    else sessionActions.addBank(ids);
  }, []);

  const addGroup = useCallback((list: Question[]) => {
    if (list.length === 0) return;
    sessionActions.rememberQuestions(list);
    sessionActions.addBank(list.map((q) => q.id));
  }, []);

  const clearFilters = useCallback(() => {
    setQuery("");
    setSelTags([]);
    setSelQtypes([]);
    setSelSets([]);
    setFolderSel("all");
  }, []);

  /* 全选范围是当前筛选命中的全部题目（跨所有分页），而不只是已加载的 200 条。 */
  const selectAllFiltered = useCallback(async () => {
    if (selectingAll || totalQuestions === 0) return;
    if (allFilteredSelected) {
      sessionActions.clearBank();
      setSelectedAllKey(null);
      return;
    }
    setSelectingAll(true);
    try {
      const ids = await api.listBankIds({ ...serverFilters });
      const fetched: Question[] = [];
      for (let i = 0; i < ids.length; i += 200) {
        const chunk = ids.slice(i, i + 200);
        const list = await api.getQuestions(chunk);
        fetched.push(...list);
      }
      sessionActions.rememberQuestions(fetched);
      sessionActions.replaceBank(fetched.map((q) => q.id));
      setSelectedAllKey(fetched.length === ids.length ? bankKey : null);
    } catch (e) {
      toast.error("读取筛选结果失败：" + errorText(e));
    } finally {
      setSelectingAll(false);
    }
  }, [selectingAll, totalQuestions, allFilteredSelected, serverFilters, bankKey]);

  const onTagsChanged = useCallback(() => {
    void qc.invalidateQueries({ queryKey: ["tags"] });
    void qc.invalidateQueries({ queryKey: ["tagGroups"] });
    void qc.invalidateQueries({ queryKey: ["sets"] });
    void qc.invalidateQueries({ queryKey: ["bank"] });
  }, [qc]);

  const chooseFolder = useCallback(
    (next: FolderSel) => {
      setFolderSel(next);
      setFolderDeleting(null);
      setFolderRenaming(null);
      setFolderCreating(false);
      setFolderDraft("");
      if (next === "all") return;
      setSelSets((prev) =>
        prev.filter((id) => {
          const s = setMap.get(id);
          if (!s) return false;
          if (next === "unfiled") return s.folder_id == null;
          return s.folder_id === next;
        }),
      );
    },
    [setMap],
  );

  const startPractice = useCallback(async () => {
    if (busy || !timerValid || validating || validateError) return;
    const ids = selectedQuestions.map((q) => q.id);
    if (ids.length === 0) return;
    setBusy(true);
    setCreateError("");
    try {
      const attemptId = await api.createAttempt({
        questionIds: ids,
        mode: "custom",
        title: "自选练习 · " + ids.length + " 题",
        timeLimit: timerMinutes,
      });
      sessionActions.clearBank();
      try {
        await syncAttemptQueries(qc);
      } catch {
        /* 练习已创建成功；缓存刷新失败不阻断进入，后续页面会重新读取记录。 */
      }
      nav("/exam/" + attemptId, { state: { from: here } });
    } catch (e) {
      const message = "创建练习失败：" + errorText(e);
      setCreateError(message);
      toast.error(message);
    } finally {
      setBusy(false);
    }
  }, [busy, timerValid, validating, validateError, selectedQuestions, timerMinutes, qc, nav, here]);

  const confirmDeleteSet = useCallback(async () => {
    const target = deleteTarget;
    if (!target || deleteBusy) return;
    setDeleteBusy(true);
    try {
      await api.deleteSet(target.id);
      qc.removeQueries({ queryKey: ["set", target.id] });
      sessionActions.dropSetFromBank(target.id);
      setSelSets((prev) => prev.filter((id) => id !== target.id));
      setDeleteTarget(null);
      toast.success("已删除试卷");
      void qc.invalidateQueries({ queryKey: ["sets"] });
      void qc.invalidateQueries({ queryKey: ["bank"] });
      void qc.invalidateQueries({ queryKey: ["tags"] });
      void qc.invalidateQueries({ queryKey: ["tagGroups"] });
      void qc.invalidateQueries({ queryKey: ["qtypes"] });
      void qc.invalidateQueries({ queryKey: ["folders"] });
      void qc.invalidateQueries({ queryKey: ["records"] });
      void qc.invalidateQueries({ queryKey: ["mistakes"] });
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setDeleteBusy(false);
    }
  }, [deleteTarget, deleteBusy, qc]);

  const beginRename = useCallback((s: SetSummary) => {
    cancelRenameRef.current = false;
    setEditingId(s.id);
    setTitleDraft(s.title);
  }, []);

  const saveRename = useCallback(
    async (setId: number) => {
      const title = titleDraft.trim();
      setEditingId(null);
      if (!title || renameBusyRef.current) return;
      const current = setMap.get(setId)?.title;
      if (current === title) return;
      renameBusyRef.current = true;
      try {
        await api.renameSet(setId, title);
        await qc.invalidateQueries({ queryKey: ["sets"] });
        await qc.invalidateQueries({ queryKey: ["folders"] });
        toast.success("试卷名已更新");
      } catch (e) {
        toast.error(errorText(e));
      } finally {
        renameBusyRef.current = false;
      }
    },
    [titleDraft, setMap, qc],
  );

  const openSetMenu = (event: ReactMouseEvent<HTMLButtonElement>, s: SetSummary) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const width = 226;
    const height = Math.min(460, 190 + folders.length * 32);
    const x = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
    const y = Math.max(12, Math.min(rect.bottom + 6, window.innerHeight - height - 12));
    setMenu((prev) => (prev?.setId === s.id ? null : { setId: s.id, x, y }));
  };

  const moveSet = useCallback(
    async (setId: number, folderId: number | null) => {
      try {
        await api.assignFolder({ setId, folderId });
        setMenu(null);
        await qc.invalidateQueries({ queryKey: ["folders"] });
        await qc.invalidateQueries({ queryKey: ["sets"] });
        toast.success(
          folderId == null ? "已移到未归类" : "已移到「" + folderNameFor(folderId) + "」",
        );
      } catch (e) {
        toast.error(errorText(e));
      }
    },
    [qc, folderNameFor],
  );

  const createFolderNow = useCallback(async () => {
    const name = folderDraft.trim();
    if (!name) {
      setFolderCreating(false);
      return;
    }
    try {
      await api.createFolder(name);
      setFolderCreating(false);
      setFolderDraft("");
      await qc.invalidateQueries({ queryKey: ["folders"] });
      toast.success("文件夹已新建");
    } catch (e) {
      toast.error(errorText(e));
    }
  }, [folderDraft, qc]);

  const saveFolderRename = useCallback(
    async (folderId: number) => {
      const name = folderDraft.trim();
      setFolderRenaming(null);
      if (!name) return;
      try {
        await api.renameFolder(folderId, name);
        await qc.invalidateQueries({ queryKey: ["folders"] });
        await qc.invalidateQueries({ queryKey: ["sets"] });
        toast.success("文件夹已改名");
      } catch (e) {
        toast.error(errorText(e));
      }
    },
    [folderDraft, qc],
  );

  const removeFolder = useCallback(
    async (folder: FolderItem) => {
      try {
        await api.deleteFolder(folder.id);
        setFolderDeleting(null);
        if (folderSel === folder.id) setFolderSel("all");
        await qc.invalidateQueries({ queryKey: ["folders"] });
        await qc.invalidateQueries({ queryKey: ["sets"] });
        toast.success("已删除「" + folder.name + "」");
      } catch (e) {
        toast.error(errorText(e));
      }
    },
    [folderSel, qc],
  );

  // 顶栏 + 工具条的实际高度决定吸顶偏移；工具条折行时跟着变。
  useEffect(() => {
    const page = pageRef.current;
    const bar = toolbarRef.current;
    if (!page || !bar) return;
    const topbar = document.querySelector<HTMLElement>(".topbar");
    const sync = () => {
      const top = topbar?.offsetHeight ?? 71;
      page.style.setProperty("--bk-top", top + "px");
      page.style.setProperty("--bk-stick", top + bar.offsetHeight + 12 + "px");
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(bar);
    if (topbar) ro.observe(topbar);
    window.addEventListener("resize", sync);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", sync);
    };
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(BASKET_KEY, basketOpen ? "1" : "0");
    } catch {
      /* 隐私模式下只在本页生效 */
    }
  }, [basketOpen]);

  /** 底栏「查看」：展开选题篮；窄屏时滚动到选题篮位置，避免展开后还在页面顶部看不到。 */
  const showBasket = useCallback(() => {
    setBasketOpen(true);
    if (typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(max-width: 1180px)").matches) {
      window.setTimeout(() => basketRef.current?.scrollIntoView?.({ behavior: "smooth", block: "end" }), 80);
    }
  }, []);

  // 返回题库（例如从「查看试卷」或练习页回来）时保留上次的筛选、显示状态与选题篮排序。
  useEffect(() => {
    try {
      const view: BankView = { query, display, sort, selTags, selQtypes, selSets, folderSel, density, basketOrder };
      sessionStorage.setItem(VIEW_KEY, JSON.stringify(view));
    } catch {
      /* 隐私模式下只在本页生效 */
    }
  }, [query, display, sort, selTags, selQtypes, selSets, folderSel, density, basketOrder]);

  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenu(null);
    };
    const onScroll = () => setMenu(null);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
    };
  }, [menu]);

  const reloadAll = () => {
    void setsQ.refetch();
    void tagsQ.refetch();
    void tagGroupsQ.refetch();
    void qtypesQ.refetch();
    void foldersQ.refetch();
    void draftsQ.refetch();
    void bankQ.refetch();
  };

  const onQuestionKey = (e: ReactKeyboardEvent<HTMLDivElement>, id: number) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      toggleQuestion(id);
    }
  };

  /** PaperView 的题号只是 span；在容器捕获点击，去查看试卷定位这道题。 */
  const onPaperClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (!target.closest(".paper-q-no")) return;
    const article = target.closest<HTMLElement>(".paper-q");
    const id = article?.dataset.paperQ;
    if (!id) return;
    const q = questionMap.get(Number(id));
    if (!q) return;
    e.preventDefault();
    e.stopPropagation();
    nav("/sets/" + q.set_id + "/answers?q=" + q.id);
  };

  const renderPaperQuestion = (q: Question) => {
    const on = selected.has(q.id);
    return (
      <PaperQuestion
        key={q.id}
        q={q}
        selected={on}
        onToggle={() => toggleQuestion(q.id)}
        action={
          <span className="bk-pick" data-on={on} aria-hidden="true">
            {on ? <Check size={12} strokeWidth={3} /> : null}
          </span>
        }
        footer={q.tags.length > 0 ? <TagChips tags={q.tags} tagMap={tagMap} mode="grouped" max={5} /> : null}
      />
    );
  };

  const renderSetCard = (s: SetSummary) => {
    const editing = editingId === s.id;
    const folderName = folderNameFor(s.folder_id);
    const draft = draftBySet.get(s.id);
    const savedAt = draft ? fmtTime(draft.last_saved_at ?? draft.started_at) : "";
    const lastNo = draft ? lastAttemptQuestionNumber(draft) : null;
    const draftView = draft ? describeAttempt(draft, { now, lastNumber: lastNo }) : null;
    const continueLabel = lastNo ? "继续第 " + lastNo + " 题" : "继续练习";
    return (
      <article className="bk-set-card" key={s.id} aria-label={s.title} data-draft={draft ? "true" : "false"}>
        <div className="bk-set-top">
          <span className="bk-year" title="年份">{s.year ?? "未标"}</span>
          <span className="bk-source" title={s.source || "来源未标注"}>{shortSource(s.source) || "来源未标注"}</span>
          <span className="bk-folder-badge bk-folder-static" title={"所在文件夹：" + folderName}>
            <Folder size={11} aria-hidden="true" />
            <span>{folderName}</span>
          </span>
          <button
            type="button"
            className="bk-more"
            onClick={(e) => openSetMenu(e, s)}
            aria-haspopup="menu"
            aria-expanded={menu?.setId === s.id}
            aria-label={"更多操作 " + s.title}
            title="更多操作：重命名、移动到文件夹、重新开始、删除试卷"
          >
            <MoreHorizontal size={15} aria-hidden="true" />
          </button>
        </div>

        <div className="bk-set-title-row">
          {editing ? (
            <input
              className="bk-title-input"
              autoFocus
              value={titleDraft}
              maxLength={120}
              aria-label="试卷标题"
              onChange={(e) => setTitleDraft(e.target.value)}
              onFocus={(e) => e.currentTarget.select()}
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void saveRename(s.id);
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  cancelRenameRef.current = true;
                  setEditingId(null);
                }
              }}
              onBlur={() => {
                if (cancelRenameRef.current) {
                  cancelRenameRef.current = false;
                  setEditingId(null);
                  return;
                }
                void saveRename(s.id);
              }}
            />
          ) : (
            <h3 className="bk-set-title" onDoubleClick={() => beginRename(s)} title="双击可直接改名">
              {s.title}
            </h3>
          )}
        </div>

        <div className="bk-set-sub" title={s.subtitle || "没有副标题"}>{s.subtitle || "没有副标题"}</div>

        <div className="bk-set-meta">
          <span><b>{s.question_count}</b> 题</span>
          <span className="bk-sep" aria-hidden="true" />
          <span><b>{s.section_count}</b> 分区</span>
          <span className="bk-sep" aria-hidden="true" />
          <span><b>{s.total_points}</b> 分</span>
          {s.duration_minutes ? (
            <>
              <span className="bk-sep" aria-hidden="true" />
              <span><b>{s.duration_minutes}</b> 分钟</span>
            </>
          ) : null}
        </div>

        <div className="bk-set-tags">
          {s.tags.slice(0, 4).map((t) => (
            <span className="bk-tag-mini" key={t}>{t}</span>
          ))}
          {s.tags.length > 4 ? <span className="bk-tag-more">+{s.tags.length - 4}</span> : null}
          {s.tags.length === 0 ? <span className="bk-tag-more">还没有标签</span> : null}
        </div>

        <div className="bk-set-foot">
          {draft && draftView ? (
            <div className="bk-draft-info" title={draftView.summary + " · 上次保存 " + savedAt}>
              <span>{draftView.summary} · 保存 {savedAt}</span>
            </div>
          ) : null}
          {draft ? (
            <>
              <Button size="sm" variant="primary" onClick={() => nav("/exam/" + draft.id, { state: { from: here } })}>
                <Play size={13} aria-hidden="true" />
                {continueLabel}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => nav("/sets/" + s.id + "/answers", { state: { from: here } })}>
                <ListChecks size={13} aria-hidden="true" />
                查看试卷
              </Button>
            </>
          ) : (
            <>
              <Button size="sm" variant="primary" onClick={() => setPracticeTarget({ setId: s.id, restart: false })}>
                <Play size={13} aria-hidden="true" />
                开始练习
              </Button>
              <Button size="sm" onClick={() => nav("/sets/" + s.id + "/answers", { state: { from: here } })}>
                <ListChecks size={13} aria-hidden="true" />
                查看试卷
              </Button>
            </>
          )}
        </div>
      </article>
    );
  };

  const currentMenuSet = menu ? setMap.get(menu.setId) : undefined;

  return (
    <div
      className="page-fluid bank-page"
      ref={pageRef}
      data-basket={basketOpen ? "open" : "closed"}
      data-has-selection={selectedCount > 0 ? "true" : "false"}
    >
      <header className="page-head">
        <div>
          <h1>题库</h1>
          <div className="sub">
            {loading
              ? "正在读取题库…"
              : sets.length + " 份试卷 · " + (filtersActive ? "筛出 " + visibleSets.length + " 份 / " + totalQuestions + " 道题" : totalQuestions + " 道题") + (visibleQuestions.length < totalQuestions ? " · 已加载 " + visibleQuestions.length : "")}
          </div>
        </div>
        <div className="acts">
          <Button variant="soft" size="sm" onClick={() => nav("/import")}>
            <Upload size={14} aria-hidden="true" />
            导入题目
          </Button>
        </div>
      </header>

      <div className="toolbar bk-toolbar" ref={toolbarRef}>
        <label className="bk-search">
          <Search size={15} aria-hidden="true" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索题干或试卷标题"
            aria-label="搜索题干或试卷标题"
          />
          {query ? (
            <button type="button" className="bk-search-clear" onClick={() => setQuery("")} aria-label="清除搜索">
              <X size={13} aria-hidden="true" />
            </button>
          ) : null}
        </label>

        <div className="seg" role="group" aria-label="显示模式">
          <button type="button" data-on={display === "both"} onClick={() => setDisplay("both")}>试卷+题目</button>
          <button type="button" data-on={display === "sets"} onClick={() => setDisplay("sets")}>仅试卷</button>
          <button type="button" data-on={display === "questions"} onClick={() => setDisplay("questions")}>仅题目</button>
        </div>

        <select
          className="select bk-sort"
          value={sort}
          onChange={(e) => setSort(e.target.value as SortKey)}
          aria-label="题目排序"
        >
          <option value="number_asc">题号升序</option>
          <option value="number_desc">题号降序</option>
          <option value="added_desc">添加时间 新→旧</option>
          <option value="added_asc">添加时间 旧→新</option>
        </select>
      </div>

      {filtersActive ? (
        <div className="bk-active">
          <span className="bk-active-label">筛选</span>
          {folderSel !== "all" ? (
            <button type="button" className="bk-fchip" onClick={() => chooseFolder("all")} title="取消文件夹筛选">
              文件夹 · {activeFolderName}
              <X size={11} aria-hidden="true" />
            </button>
          ) : null}
          {selSets.map((id) => (
            <button type="button" className="bk-fchip" key={id} onClick={() => toggleSet(id)} title={setMap.get(id)?.title}>
              试卷 · {setMap.get(id)?.title ?? id}
              <X size={11} aria-hidden="true" />
            </button>
          ))}
          {selTags.map((t) => (
            <button type="button" className="bk-fchip" key={t} onClick={() => toggleTag(t)} title={"取消标签 " + tagLabel(t)}>
              {tagLabel(t)}
              <X size={11} aria-hidden="true" />
            </button>
          ))}
          {selQtypes.map((t) => (
            <button type="button" className="bk-fchip" key={"qtype-" + t} onClick={() => toggleQtype(t)} title={"取消题型 " + qtypeLabel(t)}>
              题型 · {qtypeLabel(t)}
              <X size={11} aria-hidden="true" />
            </button>
          ))}
          {query.trim() ? (
            <button type="button" className="bk-fchip" onClick={() => setQuery("")} title="清除搜索">
              搜索 · {query.trim()}
              <X size={11} aria-hidden="true" />
            </button>
          ) : null}
          <button type="button" className="bk-link bk-active-clear" onClick={clearFilters}>清空筛选</button>
        </div>
      ) : null}

      {loadError ? (
        <div className="bk-error">
          <div>
            <b>题库读取失败</b>
            <div className="small muted">{errorText(loadError)}</div>
          </div>
          <Button size="sm" onClick={reloadAll}>重新加载</Button>
        </div>
      ) : null}

      <div className="bk-layout" data-basket={basketOpen ? "open" : "closed"}>
        <aside className="bk-side" aria-label="题库筛选">
          <section className="panel bk-filter">
            <div className="bk-filter-head">
              <h3>
                题型
                <span className="bk-filter-n">{selQtypes.length > 0 ? selQtypes.length + " 已选" : qtypes.length}</span>
              </h3>
              {selQtypes.length > 0 ? (
                <div className="bk-head-acts">
                  <button type="button" className="bk-link" onClick={() => setSelQtypes([])}>清除</button>
                </div>
              ) : null}
            </div>
            <div className="bk-tags" style={{ marginTop: 8 }}>
              {qtypesQ.isPending ? <div className="bk-tag-empty">正在读取…</div> : null}
              {qtypesQ.isError ? <div className="bk-tag-empty">题型读取失败</div> : null}
              {qtypesQ.isSuccess && qtypes.length === 0 ? <div className="bk-tag-empty">暂无题型</div> : null}
              {qtypes.map((t) => {
                const on = qtypeSet.has(t.qtype);
                return (
                  <button
                    type="button"
                    key={t.qtype}
                    className="bk-tag"
                    data-on={on}
                    aria-pressed={on}
                    onClick={() => toggleQtype(t.qtype)}
                  >
                    <span className="bk-tag-name">{qtypeLabel(t.qtype)}</span>
                    <span className="bk-tag-n">{t.count}</span>
                  </button>
                );
              })}
            </div>
          </section>

          <section className="panel bk-filter">
            <div className="bk-filter-head">
              <h3>
                标签
                <span className="bk-filter-n">{selTags.length > 0 ? selTags.length + " 已选" : tags.length}</span>
              </h3>
              <div className="bk-head-acts">
                <button type="button" className="bk-link" onClick={() => setTagBoardOpen(true)}>
                  <Tags size={12} aria-hidden="true" />
                  管理标签
                </button>
                {selTags.length > 0 ? <button type="button" className="bk-link" onClick={() => setSelTags([])}>清除</button> : null}
              </div>
            </div>
            <input
              className="input bk-mini"
              value={tagQuery}
              onChange={(e) => setTagQuery(e.target.value)}
              placeholder="筛选标签"
              aria-label="筛选标签"
            />
            <div className="bk-tag-bars">
              {tagBars.map((bar) => (
                <div className="bk-tag-bar" key={bar.key}>
                  <div className="bk-tag-bar-head">
                    <span className="bk-tag-dot" data-color={bar.color} aria-hidden="true" />
                    <span className="bk-tag-bar-name">{bar.name}</span>
                    <span className="bk-tag-bar-n">{bar.tags.length}</span>
                  </div>
                  <div className="bk-tags">
                    {bar.tags.length === 0 ? <div className="bk-tag-empty">暂无标签</div> : null}
                    {bar.tags.map((t) => {
                      const on = tagSet.has(t.name);
                      const count = tagFacet.get(t.name) ?? 0;
                      const dim = !on && count === 0;
                      return (
                        <button
                          type="button"
                          key={t.name}
                          className="bk-tag"
                          data-on={on}
                          aria-pressed={on}
                          aria-disabled={dim || undefined}
                          onClick={() => {
                            if (!dim) toggleTag(t.name);
                          }}
                          title={
                            dim
                              ? "与当前其他栏的筛选没有共同题目"
                              : t.set_count + " 份试卷 · " + t.question_count + " 道题"
                          }
                          style={dim ? { opacity: 0.45, cursor: "not-allowed" } : undefined}
                        >
                          <span className="bk-tag-name">{t.name}</span>
                          <span className="bk-tag-n">{count}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
              {shownTags.length === 0 ? <div className="bk-mini-empty">没有匹配的标签</div> : null}
            </div>
          </section>

          <section className="panel bk-filter">
            <div className="bk-filter-head">
              <h3>
                试卷
                <span className="bk-filter-n">{sets.length}</span>
              </h3>
              <div className="bk-head-acts">
                <button
                  type="button"
                  className="bk-link"
                  onClick={() => setSelSets(folderSets.map((s) => s.id))}
                  disabled={folderSets.length === 0}
                >
                  全部
                </button>
                <button type="button" className="bk-link" onClick={() => setSelSets([])} disabled={selSets.length === 0}>清空</button>
              </div>
            </div>
            <div className="bk-set-rows">
              {folderSets.map((s) => {
                const on = setSet.has(s.id);
                return (
                  <button
                    type="button"
                    key={s.id}
                    className="bk-set-row"
                    data-on={on}
                    aria-pressed={on}
                    onClick={() => toggleSet(s.id)}
                  >
                    <span className="bk-check" aria-hidden="true">{on ? <Check size={10} strokeWidth={3} /> : null}</span>
                    <span className="bk-set-row-main">
                      <span className="bk-set-row-title">{s.title}</span>
                      <span className="bk-set-row-meta">{s.question_count} 题</span>
                    </span>
                    <span className="bk-dots" aria-hidden="true">
                      {s.tags.slice(0, 3).map((t, i) => <span className="bk-dot" key={t + i} />)}
                    </span>
                  </button>
                );
              })}
              {folderSets.length === 0 ? <div className="bk-mini-empty">这个文件夹还没有试卷</div> : null}
            </div>
          </section>

          <section className="panel bk-filter">
            <div className="bk-filter-head">
              <h3>
                文件夹
                <span className="bk-filter-n">{folders.length}</span>
              </h3>
              <button
                type="button"
                className="bk-link"
                onClick={() => {
                  setFolderCreating(true);
                  setFolderRenaming(null);
                  setFolderDeleting(null);
                  setFolderDraft("");
                }}
                disabled={folderCreating}
              >
                <Plus size={12} aria-hidden="true" />
                新建
              </button>
            </div>

            <div className="bk-folders">
              <div className="bk-folder-row" data-on={folderSel === "all"}>
                <button type="button" className="bk-folder-main" onClick={() => chooseFolder("all")}>
                  <Layers size={13} aria-hidden="true" />
                  <span className="truncate">全部试卷</span>
                  <span className="bk-count">{sets.length}</span>
                </button>
              </div>
              <div className="bk-folder-row" data-on={folderSel === "unfiled"}>
                <button type="button" className="bk-folder-main" onClick={() => chooseFolder("unfiled")}>
                  <Inbox size={13} aria-hidden="true" />
                  <span className="truncate">未归类</span>
                  <span className="bk-count">{unfiledCount}</span>
                </button>
              </div>
              <div className="bk-hr" aria-hidden="true" />

              {folders.map((f) => {
                if (folderDeleting === f.id) {
                  return (
                    <div className="bk-folder-confirm" key={f.id}>
                      <div>删除「{f.name}」？里面的试卷会移到未归类。</div>
                      <div className="bk-folder-confirm-acts">
                        <Button size="sm" variant="danger" onClick={() => void removeFolder(f)}>删除</Button>
                        <Button size="sm" variant="ghost" onClick={() => setFolderDeleting(null)}>取消</Button>
                      </div>
                    </div>
                  );
                }
                if (folderRenaming === f.id) {
                  return (
                    <div className="bk-folder-edit" key={f.id}>
                      <input
                        className="input bk-mini"
                        autoFocus
                        value={folderDraft}
                        aria-label="文件夹名称"
                        onChange={(e) => setFolderDraft(e.target.value)}
                        onFocus={(e) => e.currentTarget.select()}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void saveFolderRename(f.id);
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            setFolderRenaming(null);
                          }
                        }}
                        onBlur={() => {
                          if (folderRenaming === f.id) setFolderRenaming(null);
                        }}
                      />
                    </div>
                  );
                }
                return (
                  <div className="bk-folder-row" key={f.id} data-on={folderSel === f.id}>
                    <button type="button" className="bk-folder-main" onClick={() => chooseFolder(f.id)}>
                      <Folder size={13} aria-hidden="true" />
                      <span className="truncate">{f.name}</span>
                      <span className="bk-count">{f.set_count}</span>
                    </button>
                    <span className="bk-folder-acts">
                      <button
                        type="button"
                        title="重命名文件夹"
                        aria-label={"重命名 " + f.name}
                        onClick={() => {
                          setFolderRenaming(f.id);
                          setFolderDraft(f.name);
                          setFolderDeleting(null);
                        }}
                      >
                        <Pencil size={11} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        title="删除文件夹"
                        aria-label={"删除 " + f.name}
                        onClick={() => {
                          setFolderDeleting(f.id);
                          setFolderRenaming(null);
                        }}
                      >
                        <Trash2 size={11} aria-hidden="true" />
                      </button>
                    </span>
                  </div>
                );
              })}

              {folderCreating ? (
                <div className="bk-folder-edit">
                  <input
                    className="input bk-mini"
                    autoFocus
                    value={folderDraft}
                    placeholder="文件夹名，回车创建"
                    aria-label="新文件夹名称"
                    onChange={(e) => setFolderDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void createFolderNow();
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        setFolderCreating(false);
                        setFolderDraft("");
                      }
                    }}
                    onBlur={() => {
                      if (folderCreating) {
                        setFolderCreating(false);
                        setFolderDraft("");
                      }
                    }}
                  />
                </div>
              ) : null}

              {folders.length === 0 && !folderCreating ? (
                <div className="bk-mini-empty">还没有文件夹，点「新建」开始。</div>
              ) : null}
            </div>
          </section>
        </aside>

        <main className="bk-main">
          {loading ? (
            <div className="bk-loading">
              <Loader2 size={16} className="bk-spin" aria-hidden="true" />
              正在读取题库…
            </div>
          ) : loadError ? null : !showSets && !showQuestions ? (
            <div className="empty bk-empty">
              <div className="bk-empty-icon" aria-hidden="true"><BookOpen size={22} /></div>
              <h3>{bankEmpty ? "题库还是空的" : "没有符合条件的结果"}</h3>
              <p className="small muted">{bankEmpty ? "从导入开始，把第一份试卷放进来。" : "换个标签或题型、清空试卷选择，或者取消文件夹筛选。"}</p>
              <div className="bk-empty-acts">
                {!bankEmpty ? <Button size="sm" onClick={clearFilters}>清空筛选</Button> : null}
                <Button size="sm" variant={bankEmpty ? "primary" : "soft"} onClick={() => nav("/import")}>
                  <Upload size={14} aria-hidden="true" />
                  去导入
                </Button>
              </div>
            </div>
          ) : (
            <>
              {showSets ? (
                <section className="bk-section" aria-label="试卷">
                  <div className="bk-sec-head">
                    <div className="bk-sec-title">
                      <h2>试卷</h2>
                      <span className="bk-sec-count">{visibleSets.length} 份</span>
                    </div>
                    {selSets.length > 0 ? (
                      <div className="bk-sec-acts">
                        <Chip tone="accent">已选 {selSets.length} 份</Chip>
                        <button type="button" className="bk-link" onClick={() => setSelSets([])}>清空</button>
                      </div>
                    ) : null}
                  </div>
                  <div className="bk-sets-grid">{visibleSets.map(renderSetCard)}</div>
                </section>
              ) : null}

              {showQuestions ? (
                <section className="bk-section" aria-label="题目">
                  <div className="bk-sec-head">
                    <div className="bk-sec-title">
                      <h2>题目</h2>
                      <span className="bk-sec-count">{totalQuestions} 道 · {selectedCount} 已选{visibleQuestions.length < totalQuestions ? " · 已加载 " + visibleQuestions.length : ""}</span>
                    </div>
                    <div className="bk-sec-acts">
                      <button
                        type="button"
                        className="bk-link"
                        onClick={() => void selectAllFiltered()}
                        disabled={selectingAll || totalQuestions === 0}
                      >
                        {selectingAll ? "正在读取筛选结果…" : allFilteredSelected ? "取消全选筛选结果" : `全选筛选结果（${totalQuestions}）`}
                      </button>
                      <div className="seg bk-density" role="group" aria-label="题干显示方式">
                        <button type="button" data-on={density === "brief"} onClick={() => setDensity("brief")}>简要</button>
                        <button type="button" data-on={density === "detail"} onClick={() => setDensity("detail")}>详细</button>
                      </div>
                    </div>
                  </div>

                  {density === "detail" ? (
                    <div className="bk-papers">
                      {detailBundles.map((b) => {
                        const sections = b.groups.filter((g) => !g.supplementary);
                        return (
                          <div className="bk-paper-block" key={b.set.id}>
                            {b.loading ? (
                              <div className="bk-paper-loading">
                                <Loader2 size={15} className="bk-spin" aria-hidden="true" />
                                正在展开「{b.set.title}」原卷…
                              </div>
                            ) : b.error ? (
                              <div className="bk-paper-error">
                                <AlertTriangle size={15} aria-hidden="true" />
                                原卷读取失败：{errorText(b.error)}
                              </div>
                            ) : b.groups.length === 0 ? (
                              <div className="bk-paper-loading">该卷没有符合当前筛选的题目。</div>
                            ) : (
                              <div className="bk-paper" onClickCapture={onPaperClick}>
                                <PaperDoc
                                  title={b.set.title}
                                  eyebrow={b.eyebrow}
                                  meta={b.meta}
                                  groups={b.groups}
                                  materials={b.materials}
                                  renderQuestion={renderPaperQuestion}
                                  headerExtra={
                                    <div className="bk-paper-acts" onClick={(e) => e.stopPropagation()}>
                                      <Button size="sm" variant="soft" onClick={() => toggleGroup(b.questions)}>
                                        {b.allOn ? "取消全选本卷" : "全选本卷"}
                                      </Button>
                                      {sections.length > 1 ? (
                                        <label className="bk-paper-secsel">
                                          <span>分区全选</span>
                                          <select
                                            className="input bk-paper-select"
                                            defaultValue=""
                                            onChange={(e) => {
                                              const id = Number(e.target.value);
                                              const group = sections.find((g) => Number(g.id) === id);
                                              e.currentTarget.value = "";
                                              if (group) addGroup(group.questions);
                                            }}
                                          >
                                            <option value="">选择分区…</option>
                                            {sections.map((g) => (
                                              <option key={g.id} value={String(g.id)}>
                                                {shortSection(g.title)} · {g.questions.length} 题
                                              </option>
                                            ))}
                                          </select>
                                        </label>
                                      ) : null}
                                      <button
                                        type="button"
                                        className="bk-link"
                                        onClick={() => nav("/sets/" + b.set.id + "/answers")}
                                      >
                                        查看试卷
                                      </button>
                                    </div>
                                  }
                                />
                              </div>
                            )}
                          </div>
                        );
                      })}
                      {detailCandidates.length > detailSets.length ? (
                        <div className="bk-detail-note">
                          当前筛选命中 {detailCandidates.length} 份试卷，原卷最多铺 {detailSets.length} 份；用左侧或上方筛选缩小范围。
                        </div>
                      ) : null}
                    </div>
                  ) : (
                    groups.map((g) => {
                      const ids = g.questions.map((q) => q.id);
                      const allOn = ids.length > 0 && ids.every((id) => selected.has(id));
                      const picked = ids.filter((id) => selected.has(id)).length;
                      return (
                        <div className="bk-qset" key={g.id}>
                          <div className="bk-qset-head">
                            <div className="bk-qset-title">
                              <BookOpen size={14} aria-hidden="true" />
                              <h3 title={g.title}>{g.title}</h3>
                              <span className="bk-sec-count">{g.questions.length} 题</span>
                              {picked > 0 ? <span className="chip chip-accent">{picked} 已选</span> : null}
                            </div>
                            <div className="bk-qset-acts">
                              <button type="button" className="bk-link" onClick={() => nav("/sets/" + g.id + "/answers")}>查看试卷</button>
                              <button type="button" className="bk-link" onClick={() => toggleGroup(g.questions)}>{allOn ? "取消全选" : "全选"}</button>
                            </div>
                          </div>

                          <div className="bk-brief-list">
                            {g.questions.map((q) => {
                              const on = selected.has(q.id);
                              return (
                                <div
                                  key={q.id}
                                  className="bk-brow"
                                  data-on={on}
                                  role="checkbox"
                                  aria-checked={on}
                                  tabIndex={0}
                                  onClick={() => toggleQuestion(q.id)}
                                  onKeyDown={(e) => onQuestionKey(e, q.id)}
                                >
                                  <button
                                    type="button"
                                    className="bk-brow-no"
                                    title="查看试卷中的这道题"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      nav("/sets/" + q.set_id + "/answers?q=" + q.id);
                                    }}
                                  >
                                    {shortNo(q)}
                                  </button>
                                  <Chip tone="accent">{qtypeLabel(q.qtype)}</Chip>
                                  <div className="bk-brow-main">
                                    <div className="bk-brow-stem" title={q.stem}>{clipStem(q.stem)}</div>
                                    <TagChips tags={q.tags} tagMap={tagMap} mode="plain" max={4} className="bk-brow-tags" />
                                  </div>
                                  <span className="bk-brow-points">{q.points} 分</span>
                                  <span className="bk-brow-check" aria-hidden="true">{on ? <Check size={12} strokeWidth={3} /> : null}</span>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })
                  )}
                  {bankQ.hasNextPage ? (
                    <div style={{ display: "flex", justifyContent: "center", padding: "16px 0" }}>
                      <Button
                        size="sm"
                        variant="soft"
                        onClick={() => void bankQ.fetchNextPage()}
                        disabled={bankQ.isFetchingNextPage}
                      >
                        {bankQ.isFetchingNextPage ? <Loader2 size={14} className="bk-spin" aria-hidden="true" /> : null}
                        {bankQ.isFetchingNextPage ? "加载中…" : `加载更多（已加载 ${visibleQuestions.length} / ${totalQuestions}）`}
                      </Button>
                    </div>
                  ) : null}
                </section>
              ) : null}
            </>
          )}
        </main>

        {basketOpen ? (
          <aside className="bk-basket" aria-label="选题篮" ref={basketRef}>
            <div className="bk-basket-head">
              <ShoppingBasket size={15} aria-hidden="true" />
              <span className="bk-basket-title">选题篮</span>
              <span className="pill-count">{selectedCount}</span>
              <button type="button" className="bk-basket-toggle" onClick={() => setBasketOpen(false)} title="收起选题篮" aria-label="收起选题篮">
                <ChevronRight size={15} aria-hidden="true" />
              </button>
            </div>
            <div className="bk-basket-stats">
              <span><b>{selectedCount}</b> 题</span>
              <span><b>{selectedPoints}</b> 分</span>
            </div>
            {selectedQuestions.length > 0 ? (
              <div className="bk-basket-order" role="group" aria-label="选题篮排序">
                <button type="button" data-on={basketOrder === "set"} onClick={() => setBasketOrder("set")}>按试卷</button>
                <button type="button" data-on={basketOrder === "picked"} onClick={() => setBasketOrder("picked")}>按选择顺序</button>
              </div>
            ) : null}

            {selectedQuestions.length === 0 ? (
              <div className="bk-basket-empty">
                <Inbox size={22} aria-hidden="true" />
                <div>还没有选题</div>
                <div className="small">点题目卡上的圆圈即可加入。</div>
              </div>
            ) : (
              <div className="bk-basket-body">
                {basketOrder === "picked" ? (
                  <div className="bk-basket-group">
                    <div className="bk-basket-set">
                      <span className="truncate">按选择顺序</span>
                      <span className="bk-basket-n">{selectedQuestions.length}</span>
                    </div>
                    <div className="bk-basket-chips">
                      {selectedQuestions.map((q) => (
                        <button
                          type="button"
                          className="bk-bchip"
                          key={q.id}
                          onClick={() => sessionActions.removeBank(q.id)}
                          title={"移除第 " + shortNo(q) + " 题 · " + (setMap.get(q.set_id)?.title ?? "试卷 " + q.set_id)}
                        >
                          {shortNo(q)}
                          <X size={10} aria-hidden="true" />
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  basketGroups.map((g) => (
                    <div className="bk-basket-group" key={g.id}>
                      <div className="bk-basket-set">
                        <span className="truncate" title={g.title}>{g.title}</span>
                        <span className="bk-basket-n">{g.questions.length}</span>
                      </div>
                      <div className="bk-basket-chips">
                        {g.questions.map((q) => (
                          <button
                            type="button"
                            className="bk-bchip"
                            key={q.id}
                            onClick={() => sessionActions.removeBank(q.id)}
                            title={"移除第 " + shortNo(q) + " 题"}
                          >
                            {shortNo(q)}
                            <X size={10} aria-hidden="true" />
                          </button>
                        ))}
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}

            <div className="bk-basket-foot">
              <div className="bk-timing">
                <label className="bk-timer">
                  <span>计时</span>
                  <select
                    className="select bk-timer-select"
                    aria-label="计时"
                    value={timerChoice}
                    onChange={(e) => setTimerChoice(e.target.value)}
                  >
                    <option value="unlimited">不限时</option>
                    {presetOptions.map((n) => (
                      <option key={n} value={`p:${n}`}>{n} 分钟</option>
                    ))}
                    <option value="custom">自定义</option>
                  </select>
                </label>
                {timerChoice === "custom" ? (
                  <input
                    className="input bk-timer-custom"
                    value={customMinutes}
                    onChange={(e) => setCustomMinutes(e.target.value)}
                    placeholder="分钟数"
                    inputMode="numeric"
                    aria-label="自定义分钟数"
                    aria-invalid={!parsedCustom.ok}
                    aria-describedby={timerError ? "bk-timer-error" : undefined}
                  />
                ) : null}
                {timerError ? (
                  <span id="bk-timer-error" className="bk-timer-error" role="alert">{timerError}</span>
                ) : null}
              </div>
              {selectedCount > 0 && validating ? (
                <div className="bk-start-hint" role="status">正在校验已选题目…</div>
              ) : null}
              {selectedCount > 0 && validateError ? (
                <div className="bk-start-error" role="alert">
                  校验已选题目失败：{validateError}
                  <button type="button" className="bk-link" onClick={() => void validateSelection()}>重试</button>
                </div>
              ) : null}
              {createError ? <div className="bk-start-error" role="alert">{createError}</div> : null}
              <Button variant="primary" onClick={() => void startPractice()} disabled={!canStart} aria-busy={busy || undefined}>
                {busy ? <Loader2 size={15} className="bk-spin" aria-hidden="true" /> : <Play size={15} aria-hidden="true" />}
                {busy ? "正在创建…" : "开始练习（" + selectedCount + " 题）"}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => sessionActions.clearBank()} disabled={selectedCount === 0 || busy}>清空</Button>
            </div>
          </aside>
        ) : (
          <aside className="bk-basket bk-basket-mini" aria-label="选题篮（已收起）" ref={basketRef}>
            <button type="button" className="bk-basket-toggle" onClick={() => setBasketOpen(true)} title="展开选题篮" aria-label="展开选题篮">
              <ChevronLeft size={14} aria-hidden="true" />
            </button>
            <ShoppingBasket size={18} aria-hidden="true" />
            <span className="pill-count">{selectedCount}</span>
          </aside>
        )}
      </div>

      {selectedCount > 0 ? (
        <div className="bk-bottombar" role="region" aria-label="已选题目与开练">
          <div className="bk-bottombar-info">
            <b>已选 {selectedCount} 题</b>
            <span>{selectedPoints} 分 · 计时：{timerSummary}</span>
          </div>
          <div className="bk-bottombar-acts">
            <Button size="sm" variant="soft" onClick={showBasket}>查看</Button>
            <Button size="sm" variant="primary" onClick={() => void startPractice()} disabled={!canStart} aria-busy={busy || undefined}>
              {busy ? <Loader2 size={14} className="bk-spin" aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
              {busy ? "正在创建…" : "开练"}
            </Button>
          </div>
          {barError ? (
            <div className="bk-bottombar-error" role="alert">
              {barError}
              {validateError ? (
                <button type="button" className="bk-link" onClick={() => void validateSelection()}>重试</button>
              ) : null}
            </div>
          ) : null}
          {barHint ? <div className="bk-bottombar-hint" role="status">{barHint}</div> : null}
        </div>
      ) : null}

      {menu && currentMenuSet ? (
        <div
          className="bk-menu panel"
          ref={menuRef}
          role="menu"
          aria-label="试卷操作"
          style={{ top: menu.y, left: menu.x }}
        >
          <div className="bk-menu-label">试卷操作</div>
          <button
            type="button"
            className="bk-menu-item"
            role="menuitem"
            onClick={() => {
              beginRename(currentMenuSet);
              setMenu(null);
            }}
          >
            <Pencil size={14} aria-hidden="true" />
            <span>重命名</span>
          </button>
          <div className="bk-menu-sep" role="separator" />
          <div className="bk-menu-label">移动到文件夹</div>
          <button type="button" className="bk-menu-item" role="menuitem" onClick={() => void moveSet(menu.setId, null)}>
            <Inbox size={14} aria-hidden="true" />
            <span>未归类</span>
            {currentMenuSet.folder_id == null ? <Check size={13} className="bk-menu-check" aria-label="当前文件夹" /> : null}
          </button>
          {folders.map((f) => (
            <button
              type="button"
              className="bk-menu-item"
              role="menuitem"
              key={f.id}
              onClick={() => void moveSet(menu.setId, f.id)}
            >
              <Folder size={14} aria-hidden="true" />
              <span className="truncate">{f.name}</span>
              {currentMenuSet.folder_id === f.id ? <Check size={13} className="bk-menu-check" aria-label="当前文件夹" /> : null}
            </button>
          ))}
          {folders.length === 0 ? <div className="bk-menu-empty">还没有自定义文件夹</div> : null}
          <div className="bk-menu-sep" role="separator" />
          {draftBySet.get(menu.setId) ? (
            <button
              type="button"
              className="bk-menu-item"
              role="menuitem"
              onClick={() => {
                setPracticeTarget({ setId: menu.setId, restart: true });
                setMenu(null);
              }}
            >
              <RotateCcw size={14} aria-hidden="true" />
              <span>重新开始</span>
            </button>
          ) : null}
          <button
            type="button"
            className="bk-menu-item bk-menu-danger"
            role="menuitem"
            onClick={() => {
              setDeleteTarget(currentMenuSet);
              setMenu(null);
            }}
          >
            <Trash2 size={14} aria-hidden="true" />
            <span>删除试卷</span>
          </button>
        </div>
      ) : null}

      <Modal
        open={deleteTarget !== null}
        onClose={() => {
          if (!deleteBusy) setDeleteTarget(null);
        }}
        title="删除试卷"
        width={440}
      >
        {deleteTarget ? (
          <div className="bk-del">
            <div className="bk-del-warn">
              <AlertTriangle size={18} aria-hidden="true" />
              <div>
                <b>确定删除「{deleteTarget.title}」？</b>
                <p className="small muted">
                  会删除该卷的 {deleteTarget.section_count} 个分区、{deleteTarget.question_count} 道题目、材料与错题关联；练习记录会保留为快照存档，仍可查看结果与解析。删题不可恢复。
                </p>
              </div>
            </div>
            <div className="bk-del-acts">
              <Button size="sm" variant="ghost" onClick={() => setDeleteTarget(null)} disabled={deleteBusy}>取消</Button>
              <Button size="sm" variant="danger" onClick={() => void confirmDeleteSet()} disabled={deleteBusy}>
                {deleteBusy ? <Loader2 size={14} className="bk-spin" aria-hidden="true" /> : <Trash2 size={14} aria-hidden="true" />}
                删除试卷
              </Button>
            </div>
          </div>
        ) : null}
      </Modal>

      <Modal
        open={missingNotice !== null}
        onClose={() => setMissingNotice(null)}
        title="部分已选题目已不存在"
        width={460}
      >
        {missingNotice ? (
          <div className="bk-missing">
            <div className="bk-del-warn">
              <AlertTriangle size={18} aria-hidden="true" />
              <div>
                <b>有 {missingNotice.labels.length} 道已选题目已不存在</b>
                <p className="small muted">
                  可能已被删除。已自动从选题篮移除{missingNotice.kept > 0 ? "，其余 " + missingNotice.kept + " 道题保留" : "，选题篮已清空"}。
                </p>
              </div>
            </div>
            <ul className="bk-missing-list">
              {missingNotice.labels.map((label, index) => (
                <li key={index}>{label}</li>
              ))}
            </ul>
            <div className="bk-del-acts">
              <Button size="sm" variant="primary" onClick={() => setMissingNotice(null)}>知道了</Button>
            </div>
          </div>
        ) : null}
      </Modal>

      <Modal
        open={tagBoardOpen}
        onClose={() => setTagBoardOpen(false)}
        title="管理标签"
        width={920}
      >
        <div className="bk-tagmodal">
          <TagBoard tags={tags} groups={tagGroups} selected={selTags} onToggle={toggleTag} onChanged={onTagsChanged} compact />
        </div>
      </Modal>

      <StartPracticeDialog
        open={practiceTarget !== null}
        set={practiceTarget ? setMap.get(practiceTarget.setId) ?? null : null}
        draft={practiceTarget?.restart ? draftBySet.get(practiceTarget.setId) ?? null : null}
        onClose={() => setPracticeTarget(null)}
        onStarted={(attemptId) => {
          setPracticeTarget(null);
          void qc.invalidateQueries({ queryKey: ["records"] });
          nav("/exam/" + attemptId, { state: { from: here } });
        }}
      />
    </div>
  );
}
