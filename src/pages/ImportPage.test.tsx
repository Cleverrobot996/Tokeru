// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import ImportPage from "./ImportPage";
import { api } from "../lib/api";
import { getSessionState, sessionActions } from "../lib/session";
import type { ImportPreview } from "../lib/types";

vi.mock("../lib/api", () => ({
  api: {
    previewImport: vi.fn(),
    confirmImport: vi.fn(),
    getImportBatch: vi.fn(),
    undoImport: vi.fn(),
  },
}));

const MATERIAL_PLACEHOLDER = "粘贴试卷原文或已清洗的 JSON，也可以把文件拖进来…";
const PASTE_PLACEHOLDER = "把 AI 返回的 JSON 粘贴到这里…";

const preview: ImportPreview = {
  title: "转换卷",
  set_tags: [],
  folder: null,
  question_count: 1,
  warnings: [],
  materials: [],
  sections: [{ id: 1, set_id: 0, key: "s1", title: "第一部分", subtitle: "", kind: "choice", position: 0, material_id: null }],
  questions: [{
    id: 1, set_id: 0, section_id: 1, material_id: null, number: 1, label: "1", qtype: "fill_blank",
    stem: "转换题", options: [], answer: { kind: "text", accept: ["1"] }, explanation: "",
    points: 2, position: 0, source: "import", tags: [], archived: false,
  }],
};

function TestNav() {
  const nav = useNavigate();
  return (
    <div>
      <button type="button" onClick={() => nav("/settings")}>测试：去设置</button>
      <button type="button" onClick={() => nav("/import")}>测试：去导入</button>
    </div>
  );
}

function SettingsProbe() {
  return <div>设置页占位</div>;
}

function renderPage(initialPath = "/import") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[initialPath]}>
        <TestNav />
        <Routes>
          <Route path="/import" element={<ImportPage />} />
          <Route path="/settings" element={<SettingsProbe />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("导入外部 AI 转换", () => {
  let writeText: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.resetAllMocks();
    sessionActions.resetAll();
    window.scrollTo = vi.fn();
    writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  });
  afterEach(cleanup);

  it("校验失败保留原材料与回贴草稿，通过后才用转换结果保存", async () => {
    const material = "阅读下面短文，选择正确答案。原文标记-ORIGINAL。";
    const broken = '{"set":{"title":"坏"}';
    const converted = '{"set":{"title":"转换卷"},"questions":[{"number":1,"qtype":"fill_blank","stem":"转换题","answer":{"kind":"text","accept":["1"]}}]}';
    vi.mocked(api.previewImport).mockRejectedValueOnce(new Error("JSON 不完整")).mockResolvedValueOnce(preview);
    vi.mocked(api.confirmImport).mockResolvedValue(7);
    vi.mocked(api.getImportBatch).mockResolvedValue({ batch_id: 7, set_id: 42, title: "转换卷" });
    renderPage();

    const materialBox = screen.getByPlaceholderText(MATERIAL_PLACEHOLDER);
    fireEvent.change(materialBox, { target: { value: material } });
    fireEvent.click(screen.getByRole("button", { name: /用外部 AI 转换/ }));
    const pasteBox = await screen.findByPlaceholderText(PASTE_PLACEHOLDER);
    fireEvent.change(pasteBox, { target: { value: broken } });
    fireEvent.click(screen.getByRole("button", { name: /校验并继续/ }));

    await waitFor(() => expect(api.previewImport).toHaveBeenCalledTimes(1));
    expect((materialBox as HTMLTextAreaElement).value).toBe(material);
    expect((pasteBox as HTMLTextAreaElement).value).toBe(broken);
    fireEvent.click(screen.getByRole("button", { name: /复制提示词/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    expect(writeText.mock.calls[0][0]).toContain(material);
    expect(writeText.mock.calls[0][0]).not.toContain(broken);

    fireEvent.change(pasteBox, { target: { value: converted } });
    fireEvent.click(screen.getByRole("button", { name: /校验并继续/ }));
    await waitFor(() => expect(api.previewImport).toHaveBeenCalledTimes(2));
    expect(api.previewImport).toHaveBeenLastCalledWith({ text: converted, title: undefined, kind: "json" });
    await screen.findByText("校验结果");
    fireEvent.click(screen.getByRole("button", { name: /确认导入 1 题/ }));
    await waitFor(() => expect(api.confirmImport).toHaveBeenCalledWith({ text: converted, title: "转换卷" }));
    await waitFor(() => expect(api.getImportBatch).toHaveBeenCalledWith(7));
  });

  it("校验通过后回退到材料仍保留可编辑的回贴稿，修改作废旧预览，重新校验后可导入", async () => {
    const material = "阅读下面短文，选择正确答案。原文标记-ORIGINAL-KEEP。";
    const converted = '{"set":{"title":"转换卷"},"questions":[{"number":1,"qtype":"fill_blank","stem":"转换题","answer":{"kind":"text","accept":["1"]}}]}';
    const edited = '{"set":{"title":"转换卷"},"questions":[{"number":1,"qtype":"fill_blank","stem":"修改后的转换题","answer":{"kind":"text","accept":["2"]}}]}';
    vi.mocked(api.previewImport).mockResolvedValueOnce(preview).mockResolvedValueOnce(preview);
    vi.mocked(api.confirmImport).mockResolvedValue(12);
    vi.mocked(api.getImportBatch).mockResolvedValue({ batch_id: 12, set_id: 66, title: "转换卷" });
    renderPage();

    fireEvent.change(screen.getByPlaceholderText(MATERIAL_PLACEHOLDER), { target: { value: material } });
    fireEvent.click(screen.getByRole("button", { name: /用外部 AI 转换/ }));
    const pasteBox = await screen.findByPlaceholderText(PASTE_PLACEHOLDER);
    fireEvent.change(pasteBox, { target: { value: converted } });
    fireEvent.click(screen.getByRole("button", { name: /校验并继续/ }));
    await screen.findByText("校验结果");
    expect(api.previewImport).toHaveBeenLastCalledWith({ text: converted, title: undefined, kind: "json" });
    expect((screen.getByRole("button", { name: /确认导入 1 题/ }) as HTMLButtonElement).disabled).toBe(false);

    // 上一步回到材料：仍显示刚刚通过校验的转换稿，原文也还在。
    fireEvent.click(screen.getByRole("button", { name: /上一步/ }));
    const backPaste = await screen.findByPlaceholderText(PASTE_PLACEHOLDER);
    expect((backPaste as HTMLTextAreaElement).value).toBe(converted);
    expect((screen.getByPlaceholderText(MATERIAL_PLACEHOLDER) as HTMLTextAreaElement).value).toBe(material);

    // 离开页面再回来，回贴稿依旧在。
    fireEvent.click(screen.getByRole("button", { name: "测试：去设置" }));
    await screen.findByText("设置页占位");
    fireEvent.click(screen.getByRole("button", { name: "测试：去导入" }));
    const restoredPaste = await screen.findByPlaceholderText(PASTE_PLACEHOLDER);
    expect((restoredPaste as HTMLTextAreaElement).value).toBe(converted);

    // 就地修改：旧 preview / importText 立即作废，不能用旧结果确认导入。
    fireEvent.change(restoredPaste, { target: { value: edited } });
    expect(getSessionState().importDraft.preview).toBeNull();
    expect(getSessionState().importDraft.importText).toBe("");
    fireEvent.click(screen.getByRole("tab", { name: /核对/ }));
    await screen.findByText("还没有预览。返回上一步放入材料。");
    const staleConfirm = screen.getByRole("button", { name: /确认导入/ }) as HTMLButtonElement;
    expect(staleConfirm.disabled).toBe(true);
    expect(api.confirmImport).not.toHaveBeenCalled();

    // 回到材料重新校验修改后的转换稿，可用新内容确认导入。
    fireEvent.click(screen.getByRole("tab", { name: /材料/ }));
    const editablePaste = await screen.findByPlaceholderText(PASTE_PLACEHOLDER);
    expect((editablePaste as HTMLTextAreaElement).value).toBe(edited);
    fireEvent.click(screen.getByRole("button", { name: /校验并继续/ }));
    await screen.findByText("校验结果");
    expect(api.previewImport).toHaveBeenLastCalledWith({ text: edited, title: undefined, kind: "json" });
    const confirmButton = screen.getByRole("button", { name: /确认导入 1 题/ }) as HTMLButtonElement;
    expect(confirmButton.disabled).toBe(false);
    fireEvent.click(confirmButton);
    await waitFor(() => expect(api.confirmImport).toHaveBeenCalledWith({ text: edited, title: "转换卷" }));
    expect(api.confirmImport).toHaveBeenCalledTimes(1);
  });

  it("离开页面去设置再回来，保留原始材料、回贴草稿、标题和步骤", async () => {
    renderPage();
    const material = "原始材料：阅读下面短文。-KEEP-RAW";
    const paste = 'AI 回贴草稿：{"questions":';
    fireEvent.change(screen.getByPlaceholderText(MATERIAL_PLACEHOLDER), { target: { value: material } });
    fireEvent.change(screen.getByPlaceholderText("例如：2024 年秋季期末试卷"), { target: { value: "保留标题" } });
    fireEvent.change(screen.getByPlaceholderText("例如：听力原文放进 answer.reference；每题 2 分"), { target: { value: "保留额外要求" } });
    fireEvent.click(screen.getByRole("button", { name: /用外部 AI 转换/ }));
    const pasteBox = await screen.findByPlaceholderText(PASTE_PLACEHOLDER);
    fireEvent.change(pasteBox, { target: { value: paste } });

    fireEvent.click(screen.getByRole("button", { name: "测试：去设置" }));
    await screen.findByText("设置页占位");
    expect(screen.queryByPlaceholderText(MATERIAL_PLACEHOLDER)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "测试：去导入" }));

    const restoredMaterial = await screen.findByPlaceholderText(MATERIAL_PLACEHOLDER);
    expect((restoredMaterial as HTMLTextAreaElement).value).toBe(material);
    expect((screen.getByPlaceholderText("例如：2024 年秋季期末试卷") as HTMLInputElement).value).toBe("保留标题");
    expect((screen.getByPlaceholderText("例如：听力原文放进 answer.reference；每题 2 分") as HTMLInputElement).value).toBe("保留额外要求");
    expect((await screen.findByPlaceholderText(PASTE_PLACEHOLDER) as HTMLTextAreaElement).value).toBe(paste);
    expect(screen.getByRole("tab", { name: /材料/ }).getAttribute("aria-selected")).toBe("true");
  });

  it("清空材料保留标题与额外要求，并关闭回贴区", async () => {
    renderPage();
    fireEvent.change(screen.getByPlaceholderText(MATERIAL_PLACEHOLDER), { target: { value: "原始材料-清空前" } });
    fireEvent.change(screen.getByPlaceholderText("例如：2024 年秋季期末试卷"), { target: { value: "保留的标题" } });
    fireEvent.change(screen.getByPlaceholderText("例如：听力原文放进 answer.reference；每题 2 分"), { target: { value: "保留的要求" } });
    fireEvent.click(screen.getByRole("button", { name: /用外部 AI 转换/ }));
    const pasteBox = await screen.findByPlaceholderText(PASTE_PLACEHOLDER);
    fireEvent.change(pasteBox, { target: { value: "回贴草稿" } });

    fireEvent.click(screen.getByRole("button", { name: "清空" }));

    expect((screen.getByPlaceholderText(MATERIAL_PLACEHOLDER) as HTMLTextAreaElement).value).toBe("");
    expect((screen.getByPlaceholderText("例如：2024 年秋季期末试卷") as HTMLInputElement).value).toBe("保留的标题");
    expect((screen.getByPlaceholderText("例如：听力原文放进 answer.reference；每题 2 分") as HTMLInputElement).value).toBe("保留的要求");
    expect(screen.queryByPlaceholderText(PASTE_PLACEHOLDER)).toBeNull();
    expect(screen.getByRole("tab", { name: /材料/ }).getAttribute("aria-selected")).toBe("true");
  });

  it("校验通过后离开再回来仍可确认，成功步骤返回后仍显示成功区和撤销", async () => {
    const json = '{"set":{"title":"停留卷"},"questions":[{"number":1,"qtype":"fill_blank","stem":"题"}]}';
    vi.mocked(api.previewImport).mockResolvedValueOnce(preview);
    vi.mocked(api.confirmImport).mockResolvedValueOnce(11);
    vi.mocked(api.getImportBatch).mockResolvedValue({ batch_id: 11, set_id: 55, title: "转换卷" });
    renderPage();

    fireEvent.change(screen.getByPlaceholderText(MATERIAL_PLACEHOLDER), { target: { value: json } });
    fireEvent.click(screen.getByRole("button", { name: /核对并继续/ }));
    await screen.findByText("校验结果");
    expect(api.previewImport).toHaveBeenCalledWith({ text: json, title: undefined, kind: "json" });

    fireEvent.click(screen.getByRole("button", { name: "测试：去设置" }));
    await screen.findByText("设置页占位");
    fireEvent.click(screen.getByRole("button", { name: "测试：去导入" }));
    await screen.findByText("校验结果");
    const confirmButton = screen.getByRole("button", { name: /确认导入 1 题/ }) as HTMLButtonElement;
    expect(confirmButton.disabled).toBe(false);

    fireEvent.click(confirmButton);
    await waitFor(() => expect(api.confirmImport).toHaveBeenCalledWith({ text: json, title: "转换卷" }));
    await screen.findByText("已导入 1 道题");
    expect(screen.getByRole("button", { name: /打开本次试卷/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /继续导入/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "测试：去设置" }));
    await screen.findByText("设置页占位");
    fireEvent.click(screen.getByRole("button", { name: "测试：去导入" }));
    await screen.findByText("已导入 1 道题");
    expect(screen.getByRole("button", { name: /打开本次试卷/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /撤销本次导入/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /撤销本次导入/ }));
    await screen.findByText("撤销将删除《转换卷》及本次导入的 1 道题，确定吗？");
  });

  it("新输入后旧预览响应迟到时被丢弃，不能用旧内容确认", async () => {
    const oldJson = '{"set":{"title":"旧卷"},"questions":[{"number":1,"qtype":"fill_blank","stem":"旧题"}]}';
    const newJson = '{"set":{"title":"新卷"},"questions":[{"number":1,"qtype":"fill_blank","stem":"新题"}]}';
    const oldPreview: ImportPreview = {
      ...preview,
      title: "旧卷",
      questions: preview.questions.map((q) => ({ ...q, stem: "旧题" })),
    };
    const newPreview: ImportPreview = {
      ...preview,
      title: "新卷",
      questions: preview.questions.map((q) => ({ ...q, id: 2, stem: "新题" })),
    };
    let resolveOld!: (value: ImportPreview) => void;
    const oldRequest = new Promise<ImportPreview>((resolve) => { resolveOld = resolve; });
    vi.mocked(api.previewImport).mockReturnValueOnce(oldRequest).mockResolvedValueOnce(newPreview);
    vi.mocked(api.confirmImport).mockResolvedValue(9);
    vi.mocked(api.getImportBatch).mockResolvedValue({ batch_id: 9, set_id: 99, title: "新卷" });
    renderPage();

    const materialBox = screen.getByPlaceholderText(MATERIAL_PLACEHOLDER);
    fireEvent.change(materialBox, { target: { value: oldJson } });
    fireEvent.click(screen.getByRole("button", { name: /核对并继续/ }));
    await waitFor(() => expect(api.previewImport).toHaveBeenCalledTimes(1));
    expect(api.previewImport).toHaveBeenNthCalledWith(1, { text: oldJson, title: undefined, kind: "json" });

    fireEvent.change(materialBox, { target: { value: newJson } });
    await act(async () => {
      resolveOld(oldPreview);
      await oldRequest;
    });
    await waitFor(() => expect((screen.getByRole("button", { name: /核对并继续/ }) as HTMLButtonElement).disabled).toBe(false));

    expect(screen.queryByText("校验结果")).toBeNull();
    expect(screen.queryByRole("button", { name: /确认导入/ })).toBeNull();
    expect((materialBox as HTMLTextAreaElement).value).toBe(newJson);

    fireEvent.click(screen.getByRole("button", { name: /核对并继续/ }));
    await waitFor(() => expect(api.previewImport).toHaveBeenCalledTimes(2));
    expect(api.previewImport).toHaveBeenNthCalledWith(2, { text: newJson, title: undefined, kind: "json" });
    await screen.findByText("校验结果");
    fireEvent.click(screen.getByRole("button", { name: /确认导入 1 题/ }));
    await waitFor(() => expect(api.confirmImport).toHaveBeenCalledWith({ text: newJson, title: "新卷" }));
    expect(api.confirmImport).toHaveBeenCalledTimes(1);
  });

  it("缺少批次详情时先补读再展示具体撤销影响，并用批次号撤销后清空草稿", async () => {
    sessionActions.patchImport({
      step: 2,
      reached: 2,
      text: "已确认材料",
      importText: "已确认材料",
      preview,
      batchId: 8,
      batchInfo: null,
      imported: 1,
      title: "旧标题",
    });
    vi.mocked(api.getImportBatch).mockResolvedValueOnce({ batch_id: 8, set_id: 43, title: "补读卷" });
    vi.mocked(api.undoImport).mockResolvedValueOnce(null);
    renderPage();

    fireEvent.click(screen.getByRole("button", { name: /撤销本次导入/ }));
    await waitFor(() => expect(api.getImportBatch).toHaveBeenCalledWith(8));
    await screen.findByText("撤销将删除《补读卷》及本次导入的 1 道题，确定吗？");
    fireEvent.click(screen.getByRole("button", { name: /确认撤销/ }));
    await waitFor(() => expect(api.undoImport).toHaveBeenCalledWith(8));
    await waitFor(() => expect(screen.getByRole("tab", { name: /材料/ }).getAttribute("aria-selected")).toBe("true"));
    expect((screen.getByPlaceholderText(MATERIAL_PLACEHOLDER) as HTMLTextAreaElement).value).toBe("");
    expect((screen.getByPlaceholderText("例如：2024 年秋季期末试卷") as HTMLInputElement).value).toBe("");
  });

  it("补读批次详情失败时仍可用批次号确认撤销", async () => {
    sessionActions.patchImport({
      step: 2,
      reached: 2,
      text: "已确认材料",
      importText: "已确认材料",
      preview,
      batchId: 9,
      batchInfo: null,
      imported: 2,
    });
    vi.mocked(api.getImportBatch).mockRejectedValueOnce(new Error("离线"));
    vi.mocked(api.undoImport).mockResolvedValueOnce(null);
    renderPage();

    fireEvent.click(screen.getByRole("button", { name: /撤销本次导入/ }));
    await screen.findByText("读取导入详情失败：离线");
    await screen.findByRole("button", { name: /确认撤销/ });
    expect(screen.getByText("撤销将删除本次导入的 2 道题，确定吗？")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /确认撤销/ }));
    await waitFor(() => expect(api.undoImport).toHaveBeenCalledWith(9));
  });
});
