// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import ImportPage from "./ImportPage";
import { api } from "../lib/api";
import type { ImportPreview } from "../lib/types";

vi.mock("../lib/api", () => ({
  api: {
    previewImport: vi.fn(),
    confirmImport: vi.fn(),
    getImportBatch: vi.fn(),
  },
}));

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

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <ImportPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("导入外部 AI 转换", () => {
  let writeText: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.clearAllMocks();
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

    const materialBox = screen.getByPlaceholderText("粘贴试卷原文或已清洗的 JSON，也可以把文件拖进来…");
    fireEvent.change(materialBox, { target: { value: material } });
    fireEvent.click(screen.getByRole("button", { name: /用外部 AI 转换/ }));
    const pasteBox = await screen.findByPlaceholderText("把 AI 返回的 JSON 粘贴到这里…");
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
});
