import { useSyncExternalStore } from "react";
import type { Question } from "./types";
import { emptyImportDraft, type ImportDraft } from "./importSession";

/**
 * 跨路由保留的界面会话状态：题库选题（含顺序与题目目录）、复练选择、导入草稿。
 * 仅存在内存中；刷新或重启后回到初始状态，不替代任何持久化业务数据。
 */
interface AppSessionState {
  bankSelected: number[];
  bankCatalog: Record<number, Question>;
  /** 复练选择按题目 ID 保存，跨筛选保留，创建前再用有效题目去重。 */
  reviewSelected: number[];
  importDraft: ImportDraft;
}

function initialState(): AppSessionState {
  return { bankSelected: [], bankCatalog: {}, reviewSelected: [], importDraft: emptyImportDraft() };
}

let state: AppSessionState = initialState();
const listeners = new Set<() => void>();

function commit(next: AppSessionState): void {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useSessionState(): AppSessionState {
  return useSyncExternalStore(subscribe, () => state, () => state);
}

export function getSessionState(): AppSessionState {
  return state;
}

function uniqueIds(ids: number[]): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const id of ids) {
    if (!Number.isFinite(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export const sessionActions = {
  toggleBank(id: number): void {
    const exists = state.bankSelected.includes(id);
    commit({
      ...state,
      bankSelected: exists ? state.bankSelected.filter((x) => x !== id) : [...state.bankSelected, id],
    });
  },
  addBank(ids: number[]): void {
    const next = uniqueIds([...state.bankSelected, ...ids]);
    if (next.length === state.bankSelected.length) return;
    commit({ ...state, bankSelected: next });
  },
  removeBank(id: number): void {
    if (!state.bankSelected.includes(id)) return;
    commit({ ...state, bankSelected: state.bankSelected.filter((x) => x !== id) });
  },
  replaceBank(ids: number[]): void {
    commit({ ...state, bankSelected: uniqueIds(ids) });
  },
  clearBank(): void {
    if (!state.bankSelected.length) return;
    commit({ ...state, bankSelected: [] });
  },
  rememberQuestions(questions: Question[]): void {
    if (!questions.length) return;
    const next = { ...state.bankCatalog };
    let changed = false;
    for (const q of questions) {
      const old = next[q.id];
      if (!old || old.points !== q.points || old.archived !== q.archived || old.number !== q.number || old.set_id !== q.set_id) {
        next[q.id] = q;
        changed = true;
      }
    }
    if (changed) commit({ ...state, bankCatalog: next });
  },
  /** 返回题库或创建练习前校验题目仍存在；移除失效引用，返回缺失 ID。 */
  pruneBank(validIds: number[]): number[] {
    const valid = new Set(validIds);
    const missing = state.bankSelected.filter((id) => !valid.has(id));
    if (missing.length) {
      const keep = new Set(state.bankSelected.filter((id) => valid.has(id)));
      const nextCatalog = { ...state.bankCatalog };
      for (const id of missing) delete nextCatalog[id];
      commit({ ...state, bankSelected: Array.from(keep), bankCatalog: nextCatalog });
    }
    return missing;
  },
  dropSetFromBank(setId: number): void {
    const nextCatalog = { ...state.bankCatalog };
    const removed = new Set<number>();
    for (const [key, q] of Object.entries(nextCatalog)) {
      if (q.set_id === setId) {
        removed.add(Number(key));
        delete nextCatalog[Number(key)];
      }
    }
    commit({
      ...state,
      bankCatalog: nextCatalog,
      bankSelected: state.bankSelected.filter((id) => !removed.has(id)),
    });
  },
  toggleReview(questionId: number): void {
    const exists = state.reviewSelected.includes(questionId);
    commit({
      ...state,
      reviewSelected: exists
        ? state.reviewSelected.filter((x) => x !== questionId)
        : [...state.reviewSelected, questionId],
    });
  },
  removeReview(questionId: number): void {
    if (!state.reviewSelected.includes(questionId)) return;
    commit({ ...state, reviewSelected: state.reviewSelected.filter((x) => x !== questionId) });
  },
  /** 列表现有题目变化时移除已不存在的选择；已掌握但仍在清单中的题允许保留。 */
  pruneReview(validQuestionIds: number[]): void {
    const valid = new Set(validQuestionIds);
    const next = state.reviewSelected.filter((id) => valid.has(id));
    if (next.length === state.reviewSelected.length) return;
    commit({ ...state, reviewSelected: next });
  },
  clearReview(): void {
    if (!state.reviewSelected.length) return;
    commit({ ...state, reviewSelected: [] });
  },
  patchImport(patch: Partial<ImportDraft>): void {
    commit({ ...state, importDraft: { ...state.importDraft, ...patch } });
  },
  updateImport(updater: (draft: ImportDraft) => Partial<ImportDraft>): void {
    commit({ ...state, importDraft: { ...state.importDraft, ...updater(state.importDraft) } });
  },
  resetImport(): void {
    commit({ ...state, importDraft: emptyImportDraft() });
  },
  /** 仅测试使用：清空所有会话草稿。 */
  resetAll(): void {
    commit(initialState());
  },
};

/** 供首次挂载的页面写入目录时去重、限制循环更新。 */
export function questionsFromCatalog(catalog: Record<number, Question>, ids: number[]): Question[] {
  const out: Question[] = [];
  for (const id of ids) {
    const q = catalog[id];
    if (q) out.push(q);
  }
  return out;
}
