import type { ImportPreview, ImportedBatch } from "./types";

/** 导入页离开后仍保留的会话草稿（仅在本次应用运行期间有效，不落盘）。 */
export interface ImportDraft {
  step: number;
  reached: number;
  /** 原始材料（文件/粘贴/手打），与转换回贴稿、校验通过版本分开保存。 */
  text: string;
  /** 最近一次校验通过并可用于确认导入的版本。 */
  importText: string;
  fileName: string;
  title: string;
  extra: string;
  pasteBack: string;
  aiOpen: boolean;
  preview: ImportPreview | null;
  reviewTab: "table" | "paper";
  batchId: number | null;
  batchInfo: ImportedBatch | null;
  imported: number;
  fileInfo: string;
}

export function emptyImportDraft(): ImportDraft {
  return {
    step: 0,
    reached: 0,
    text: "",
    importText: "",
    fileName: "",
    title: "",
    extra: "",
    pasteBack: "",
    aiOpen: false,
    preview: null,
    reviewTab: "table",
    batchId: null,
    batchInfo: null,
    imported: 0,
    fileInfo: "",
  };
}
