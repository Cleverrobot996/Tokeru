// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { toast } from "sonner";
import MistakesPage from "./MistakesPage";
import { api } from "../lib/api";
import { getSessionState, sessionActions } from "../lib/session";
import type { AppSettings, Mistake, Question } from "../lib/types";

vi.mock("../lib/api", () => ({
  api: {
    listMistakes: vi.fn(),
    getSettings: vi.fn(),
    setMistakeStatus: vi.fn(),
    createAttempt: vi.fn(),
  },
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), message: vi.fn() },
}));

const settings = { timer_presets: [30, 60], default_timer: 30 } as unknown as AppSettings;

function makeMistake(
  id: number,
  questionId: number,
  number: number,
  stem: string,
  options: { status?: "learning" | "mastered"; setTitle?: string } = {},
): Mistake {
  const question: Question = {
    id: questionId,
    set_id: 1,
    section_id: 1,
    material_id: null,
    number,
    label: String(number),
    qtype: "choice_single",
    stem,
    options: [{ key: "A", text: "甲" }, { key: "B", text: "乙" }],
    answer: { kind: "choice", correct: "A" },
    explanation: "",
    points: 2,
    position: number,
    source: "",
    tags: [],
    archived: false,
  };
  return {
    id,
    question_id: questionId,
    question,
    set_title: options.setTitle ?? "测试卷一",
    section_title: "一、选择题",
    wrong_count: 1,
    correct_streak: 0,
    last_wrong_at: null,
    last_correct_at: null,
    status: options.status ?? "learning",
    origin: "wrong",
    manual_added: false,
    due_at: null,
    note: "",
  };
}

function renderPage(initialEntry = "/mistakes") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const locRef: { current: ReturnType<typeof useLocation> | null } = { current: null };
  function Probe() {
    const loc = useLocation();
    locRef.current = loc;
    return <div data-testid="location">{loc.pathname}</div>;
  }
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route path="/mistakes" element={<><MistakesPage /><Probe /></>} />
          <Route path="/exam/:attemptId" element={<Probe />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { client, locRef };
}

function statusFilter() {
  return within(screen.getByRole("group", { name: "筛选状态" }));
}

function topReviewButton(): HTMLButtonElement {
  return screen.getByRole("button", { name: /^复练( \d+)?$/ }) as HTMLButtonElement;
}

function tileOf(stem: string): HTMLElement {
  return screen.getByText(stem).closest(".tile") as HTMLElement;
}

describe("复练清单", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    sessionActions.resetAll();
    vi.mocked(api.getSettings).mockResolvedValue(settings);
    vi.mocked(api.setMistakeStatus).mockResolvedValue(null);
  });

  afterEach(() => {
    cleanup();
    sessionActions.resetAll();
  });

  it("选 2 题后切到空的已掌握分类仍保留选择，可按有效题目创建、清空选择并带来源进入练习", async () => {
    vi.mocked(api.listMistakes).mockResolvedValue([
      makeMistake(11, 101, 1, "题干一"),
      makeMistake(12, 102, 2, "题干二"),
    ]);
    vi.mocked(api.createAttempt).mockResolvedValue(99);
    const { client, locRef } = renderPage();
    await screen.findByText("2 题待复练");

    const boxes = screen.getAllByLabelText("选择这道题");
    expect(boxes).toHaveLength(2);
    fireEvent.click(boxes[0]);
    fireEvent.click(boxes[1]);
    expect(await screen.findByText("已选 2 题，含筛选外 0 题")).toBeTruthy();
    expect(topReviewButton().textContent).toContain("复练 2");

    fireEvent.click(statusFilter().getByRole("button", { name: "已掌握" }));
    expect(await screen.findByText("没有符合条件的题目。")).toBeTruthy();
    expect(screen.getByText("已选 2 题，含筛选外 2 题")).toBeTruthy();
    const button = topReviewButton();
    expect(button.textContent).toContain("复练 2");
    expect(button.disabled).toBe(false);

    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    fireEvent.click(button);
    await waitFor(() =>
      expect(api.createAttempt).toHaveBeenCalledWith({
        questionIds: [101, 102],
        mode: "review",
        title: "复练 · 2 题",
        timeLimit: 0,
      }),
    );
    await waitFor(() => expect(locRef.current?.pathname).toBe("/exam/99"));
    expect((locRef.current?.state as { from?: string } | null)?.from).toBe("/mistakes");
    expect(getSessionState().reviewSelected).toEqual([]);
    expect(invalidateSpy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: ["records"] }));
  });

  it("跨状态、试卷和搜索筛选累计选择并分别统计筛选外数量，已掌握的题可保留并参与复练", async () => {
    vi.mocked(api.listMistakes).mockResolvedValue([
      makeMistake(21, 201, 1, "待复练甲", { setTitle: "卷一" }),
      makeMistake(22, 202, 2, "待复练乙", { setTitle: "卷二" }),
      makeMistake(23, 203, 3, "已掌握丙", { status: "mastered", setTitle: "卷二" }),
    ]);
    vi.mocked(api.createAttempt).mockResolvedValue(77);
    const { locRef } = renderPage();
    await screen.findByText("2 题待复练");

    let boxes = screen.getAllByLabelText("选择这道题");
    fireEvent.click(boxes[0]);
    fireEvent.click(boxes[1]);
    expect(await screen.findByText("已选 2 题，含筛选外 0 题")).toBeTruthy();

    fireEvent.click(statusFilter().getByRole("button", { name: "已掌握" }));
    await screen.findByText("已掌握丙");
    expect(screen.getAllByLabelText("选择这道题")).toHaveLength(1);
    expect(screen.getByText("已选 2 题，含筛选外 2 题")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("选择这道题"));
    expect(await screen.findByText("已选 3 题，含筛选外 2 题")).toBeTruthy();
    expect(topReviewButton().textContent).toContain("复练 3");
    expect(topReviewButton().disabled).toBe(false);

    fireEvent.click(statusFilter().getByRole("button", { name: "全部" }));
    await screen.findAllByText(/待复练[甲乙]/);
    await waitFor(() => expect(screen.getAllByLabelText("选择这道题")).toHaveLength(3));
    expect(screen.getByText("已选 3 题，含筛选外 0 题")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("所属试卷"), { target: { value: "卷一" } });
    await waitFor(() => expect(screen.getAllByLabelText("选择这道题")).toHaveLength(1));
    expect(screen.getByText("已选 3 题，含筛选外 2 题")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("所属试卷"), { target: { value: "" } });
    await waitFor(() => expect(screen.getAllByLabelText("选择这道题")).toHaveLength(3));
    fireEvent.change(screen.getByLabelText("搜索题干"), { target: { value: "乙" } });
    await waitFor(() => expect(screen.getAllByLabelText("选择这道题")).toHaveLength(1));
    expect(screen.getByText("已选 3 题，含筛选外 2 题")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("搜索题干"), { target: { value: "" } });
    await waitFor(() => expect(screen.getAllByLabelText("选择这道题")).toHaveLength(3));
    expect(screen.getByText("已选 3 题，含筛选外 0 题")).toBeTruthy();

    fireEvent.click(topReviewButton());
    await waitFor(() =>
      expect(api.createAttempt).toHaveBeenCalledWith({
        questionIds: [201, 202, 203],
        mode: "review",
        title: "复练 · 3 题",
        timeLimit: 0,
      }),
    );
    await waitFor(() => expect(locRef.current?.pathname).toBe("/exam/77"));
  });

  it("已选清单展示题目号、题干、所属卷与筛选标记，可移除单题和清空", async () => {
    vi.mocked(api.listMistakes).mockResolvedValue([
      makeMistake(31, 301, 1, "题干甲", { setTitle: "卷一" }),
      makeMistake(32, 302, 2, "题干乙", { setTitle: "卷二" }),
      makeMistake(33, 303, 3, "已掌握丙", { status: "mastered", setTitle: "卷二" }),
    ]);
    renderPage();
    await screen.findByText("2 题待复练");
    const boxes = screen.getAllByLabelText("选择这道题");
    fireEvent.click(boxes[0]);
    fireEvent.click(boxes[1]);
    await screen.findByText("已选 2 题，含筛选外 0 题");
    fireEvent.click(statusFilter().getByRole("button", { name: "已掌握" }));
    await screen.findByText("已掌握丙");
    expect(screen.getByText("已选 2 题，含筛选外 2 题")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "查看已选清单" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("已选题目（2）")).toBeTruthy();
    expect(within(dialog).getByText("题干甲")).toBeTruthy();
    expect(within(dialog).getByText("题干乙")).toBeTruthy();
    expect(within(dialog).getByText("卷一")).toBeTruthy();
    expect(within(dialog).getByText("卷二")).toBeTruthy();
    expect(within(dialog).getAllByText("筛选外")).toHaveLength(2);
    expect(within(dialog).getByText("1")).toBeTruthy();
    expect(within(dialog).getByText("2")).toBeTruthy();

    fireEvent.click(within(dialog).getAllByRole("button", { name: "移除" })[0]);
    await waitFor(() => expect(screen.getByText("已选 1 题，含筛选外 1 题")).toBeTruthy());
    expect(within(dialog).queryByText("题干甲")).toBeNull();
    expect(within(dialog).getByText("题干乙")).toBeTruthy();
    expect(within(dialog).getByText("已选题目（1）")).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "清空已选" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(getSessionState().reviewSelected).toEqual([]);
    expect(screen.queryByText(/已选 \d+ 题/)).toBeNull();
    expect(topReviewButton().textContent?.trim()).toBe("复练");
    expect(topReviewButton().disabled).toBe(true);
  });

  it("手动标为已掌握只移除当前题的选择，其他已选题目保留", async () => {
    const a = makeMistake(41, 401, 1, "题干甲");
    const b = makeMistake(42, 402, 2, "题干乙");
    const c = makeMistake(43, 403, 3, "题干丙");
    vi.mocked(api.listMistakes)
      .mockResolvedValueOnce([a, b, c])
      .mockResolvedValueOnce([{ ...a, status: "mastered" }, b, c]);
    renderPage();
    await screen.findByText("3 题待复练");
    for (const box of screen.getAllByLabelText("选择这道题")) fireEvent.click(box);
    await screen.findByText("已选 3 题，含筛选外 0 题");

    fireEvent.click(within(tileOf("题干甲")).getByRole("button", { name: "已掌握" }));
    await waitFor(() => expect(api.setMistakeStatus).toHaveBeenCalledWith(41, "mastered"));
    await waitFor(() => expect(getSessionState().reviewSelected).toEqual([402, 403]));
    expect(await screen.findByText("已选 2 题，含筛选外 0 题")).toBeTruthy();
    expect(topReviewButton().textContent).toContain("复练 2");
    await waitFor(() => expect(screen.queryByText("题干甲")).toBeNull());
    expect(screen.getByText("题干乙")).toBeTruthy();
    expect(screen.getByText("题干丙")).toBeTruthy();
    expect(toast.success).toHaveBeenCalledWith("已标为已掌握");
  });

  it("标为已掌握失败时保留原状态与选择，错误持续显示并可重试", async () => {
    const a = makeMistake(51, 501, 1, "题干甲");
    const b = makeMistake(52, 502, 2, "题干乙");
    vi.mocked(api.listMistakes)
      .mockResolvedValueOnce([a, b])
      .mockResolvedValueOnce([{ ...a, status: "mastered" }, b]);
    vi.mocked(api.setMistakeStatus).mockRejectedValueOnce(new Error("disk full")).mockResolvedValueOnce(null);
    renderPage();
    await screen.findByText("2 题待复练");
    for (const box of screen.getAllByLabelText("选择这道题")) fireEvent.click(box);
    await screen.findByText("已选 2 题，含筛选外 0 题");

    fireEvent.click(within(tileOf("题干甲")).getByRole("button", { name: "已掌握" }));
    expect(await screen.findByText("标为已掌握失败：disk full")).toBeTruthy();
    expect(getSessionState().reviewSelected).toEqual([501, 502]);
    expect(screen.getByText("题干甲")).toBeTruthy();
    expect(screen.getByText("已选 2 题，含筛选外 0 题")).toBeTruthy();
    const actionButton = within(tileOf("题干甲")).getByRole("button", { name: "已掌握" }) as HTMLButtonElement;
    expect(actionButton.disabled).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(api.setMistakeStatus).toHaveBeenCalledTimes(2));
    expect(api.setMistakeStatus).toHaveBeenNthCalledWith(2, 51, "mastered");
    await waitFor(() => expect(getSessionState().reviewSelected).toEqual([502]));
    expect(screen.queryByText("标为已掌握失败：disk full")).toBeNull();
    expect(await screen.findByText("已选 1 题，含筛选外 0 题")).toBeTruthy();
    await waitFor(() => expect(screen.queryByText("题干甲")).toBeNull());
  });

  it("恢复待复练失败时保留已掌握状态与选择并可重试，成功后不清除其他选择", async () => {
    const mastered = makeMistake(61, 601, 1, "已掌握甲", { status: "mastered" });
    const learning = makeMistake(62, 602, 2, "待复练乙");
    vi.mocked(api.listMistakes)
      .mockResolvedValueOnce([mastered, learning])
      .mockResolvedValueOnce([{ ...mastered, status: "learning" }, learning]);
    vi.mocked(api.setMistakeStatus).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(null);
    renderPage();
    await screen.findByText("1 题待复练");
    fireEvent.click(screen.getAllByLabelText("选择这道题")[0]);
    await screen.findByText("已选 1 题，含筛选外 0 题");
    fireEvent.click(statusFilter().getByRole("button", { name: "已掌握" }));
    await screen.findByText("已掌握甲");
    fireEvent.click(screen.getAllByLabelText("选择这道题")[0]);
    await screen.findByText("已选 2 题，含筛选外 1 题");
    fireEvent.click(statusFilter().getByRole("button", { name: "全部" }));
    await screen.findByText("待复练乙");
    await waitFor(() => expect(screen.getAllByLabelText("选择这道题")).toHaveLength(2));
    expect(getSessionState().reviewSelected).toEqual([602, 601]);

    fireEvent.click(within(tileOf("已掌握甲")).getByRole("button", { name: "恢复待复练" }));
    expect(await screen.findByText("恢复待复练失败：offline")).toBeTruthy();
    expect(getSessionState().reviewSelected).toEqual([602, 601]);
    expect(within(tileOf("已掌握甲")).getByRole("button", { name: "恢复待复练" })).toBeTruthy();
    expect(screen.getByText("已选 2 题，含筛选外 0 题")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(api.setMistakeStatus).toHaveBeenCalledTimes(2));
    expect(api.setMistakeStatus).toHaveBeenNthCalledWith(2, 61, "learning");
    await waitFor(() => expect(screen.queryByText("恢复待复练失败：offline")).toBeNull());
    expect(getSessionState().reviewSelected).toEqual([602, 601]);
    expect(screen.getByText("已选 2 题，含筛选外 0 题")).toBeTruthy();
    expect(toast.success).toHaveBeenCalledWith("已恢复待复练");
  });

  it("创建复练失败时保留选择并持续显示错误，重试成功后消耗选择并进入练习", async () => {
    vi.mocked(api.listMistakes).mockResolvedValue([
      makeMistake(71, 701, 1, "题干甲"),
      makeMistake(72, 702, 2, "题干乙"),
    ]);
    vi.mocked(api.createAttempt).mockRejectedValueOnce(new Error("db locked")).mockResolvedValueOnce(88);
    const { locRef } = renderPage();
    await screen.findByText("2 题待复练");
    for (const box of screen.getAllByLabelText("选择这道题")) fireEvent.click(box);
    await screen.findByText("已选 2 题，含筛选外 0 题");

    fireEvent.click(topReviewButton());
    expect(await screen.findByText("创建复练失败：db locked")).toBeTruthy();
    expect(getSessionState().reviewSelected).toEqual([701, 702]);
    expect(screen.getByText("已选 2 题，含筛选外 0 题")).toBeTruthy();
    expect(topReviewButton().disabled).toBe(false);
    expect(locRef.current?.pathname).toBe("/mistakes");
    expect(api.createAttempt).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(api.createAttempt).toHaveBeenCalledTimes(2));
    expect(api.createAttempt).toHaveBeenNthCalledWith(2, {
      questionIds: [701, 702],
      mode: "review",
      title: "复练 · 2 题",
      timeLimit: 0,
    });
    await waitFor(() => expect(locRef.current?.pathname).toBe("/exam/88"));
    expect(getSessionState().reviewSelected).toEqual([]);
    expect(toast.error).toHaveBeenCalledWith("创建复练失败：db locked");
  });

  it("默认不限时，可选设置里的计时预设", async () => {
    vi.mocked(api.listMistakes).mockResolvedValue([makeMistake(81, 801, 1, "题干甲")]);
    vi.mocked(api.createAttempt).mockResolvedValue(61);
    const { locRef } = renderPage();
    await screen.findByText("1 题待复练");
    await screen.findByRole("option", { name: "60 分钟" });
    const select = screen.getByLabelText("计时") as HTMLSelectElement;
    expect(select.value).toBe("unlimited");
    expect(within(select).getByRole("option", { name: "不限时" })).toBeTruthy();
    expect(within(select).getByRole("option", { name: "30 分钟" })).toBeTruthy();
    expect(within(select).getByRole("option", { name: "自定义" })).toBeTruthy();

    fireEvent.click(screen.getAllByLabelText("选择这道题")[0]);
    await screen.findByText("已选 1 题，含筛选外 0 题");
    fireEvent.change(select, { target: { value: "p:60" } });
    fireEvent.click(topReviewButton());
    await waitFor(() =>
      expect(api.createAttempt).toHaveBeenCalledWith({
        questionIds: [801],
        mode: "review",
        title: "复练 · 1 题",
        timeLimit: 60,
      }),
    );
    await waitFor(() => expect(locRef.current?.pathname).toBe("/exam/61"));
  });

  it("自定义时间保留原始字符，非法值原位报错并禁用创建，合法后按精确分钟创建", async () => {
    vi.mocked(api.listMistakes).mockResolvedValue([makeMistake(91, 901, 1, "题干甲")]);
    vi.mocked(api.createAttempt).mockResolvedValue(62);
    const { locRef } = renderPage();
    await screen.findByText("1 题待复练");
    fireEvent.click(screen.getAllByLabelText("选择这道题")[0]);
    await screen.findByText("已选 1 题，含筛选外 0 题");
    const select = screen.getByLabelText("计时") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "custom" } });
    const input = (await screen.findByLabelText("自定义分钟数")) as HTMLInputElement;
    expect(input.value).toBe("30");

    fireEvent.change(input, { target: { value: "1.5" } });
    expect(input.value).toBe("1.5");
    expect(screen.getByText("请输入 1–1440 的整数")).toBeTruthy();
    expect(topReviewButton().disabled).toBe(true);
    fireEvent.click(topReviewButton());
    expect(api.createAttempt).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: " 12abc " } });
    expect(input.value).toBe(" 12abc ");
    expect(screen.getByText("请输入 1–1440 的整数")).toBeTruthy();
    expect(topReviewButton().disabled).toBe(true);

    fireEvent.change(input, { target: { value: "0" } });
    expect(input.value).toBe("0");
    expect(screen.getByText("请输入 1–1440 之间的整数")).toBeTruthy();
    expect(topReviewButton().disabled).toBe(true);

    fireEvent.change(input, { target: { value: "90" } });
    expect(input.value).toBe("90");
    expect(screen.queryByText(/请输入/)).toBeNull();
    expect(topReviewButton().disabled).toBe(false);
    fireEvent.click(topReviewButton());
    await waitFor(() =>
      expect(api.createAttempt).toHaveBeenCalledWith({
        questionIds: [901],
        mode: "review",
        title: "复练 · 1 题",
        timeLimit: 90,
      }),
    );
    await waitFor(() => expect(locRef.current?.pathname).toBe("/exam/62"));
  });

  it("加载中与确实为空分开显示，加载时不清空已有选择", async () => {
    sessionActions.toggleReview(101);
    let resolve!: (value: Mistake[]) => void;
    vi.mocked(api.listMistakes).mockImplementationOnce(
      () => new Promise<Mistake[]>((r) => { resolve = r; }),
    );
    renderPage();
    expect(screen.getByText("正在读取复练清单…")).toBeTruthy();
    expect(screen.queryByText("复练清单还是空的。")).toBeNull();
    expect(getSessionState().reviewSelected).toEqual([101]);

    resolve([]);
    expect(await screen.findByText("复练清单还是空的。")).toBeTruthy();
    expect(screen.queryByText("正在读取复练清单…")).toBeNull();
    await waitFor(() => expect(getSessionState().reviewSelected).toEqual([]));
  });

  it("读取失败时显示错误与重试按钮，不显示为空；重试成功后恢复列表", async () => {
    vi.mocked(api.listMistakes)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce([makeMistake(101, 1001, 1, "题干甲")]);
    renderPage();
    expect(await screen.findByText("复练清单读取失败")).toBeTruthy();
    expect(screen.getByText("offline")).toBeTruthy();
    expect(screen.queryByText("复练清单还是空的。")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("题干甲")).toBeTruthy();
    expect(screen.queryByText("复练清单读取失败")).toBeNull();
  });

  it("数据读取后用 pruneReview 清理不存在的选择，筛选外有效选择保留并计数", async () => {
    sessionActions.toggleReview(1101);
    sessionActions.toggleReview(9999);
    vi.mocked(api.listMistakes).mockResolvedValue([
      makeMistake(101, 1101, 1, "题干甲"),
      makeMistake(102, 1102, 2, "题干乙"),
    ]);
    renderPage();
    await screen.findByText("2 题待复练");
    await waitFor(() => expect(getSessionState().reviewSelected).toEqual([1101]));
    expect(await screen.findByText("已选 1 题，含筛选外 0 题")).toBeTruthy();
    expect(topReviewButton().textContent).toContain("复练 1");
  });
});
