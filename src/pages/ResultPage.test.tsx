// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { toast } from "sonner";
import ResultPage, {
  aiGradeTargets,
  countResultStates,
  isAiConfigured,
  nextPendingAfter,
  normalizeResultFilter,
} from "./ResultPage";
import { api } from "../lib/api";
import { answerState } from "../lib/attemptState";
import type { AppSettings, AttemptDetail, AttemptQuestion, AttemptSummary, GradeAttemptResult, Mistake, SetSummary } from "../lib/types";

vi.mock("../lib/api", () => ({
  api: {
    getAttempt: vi.fn(),
    listMistakes: vi.fn(),
    getSettings: vi.fn(),
    selfGrade: vi.fn(),
    collectMistakes: vi.fn(),
    setMistakeStatus: vi.fn(),
    aiGradeAttempt: vi.fn(),
    aiExplain: vi.fn(),
    listDrafts: vi.fn(),
    createAttempt: vi.fn(),
    restartAttempt: vi.fn(),
    deleteAttempt: vi.fn(),
  },
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), message: vi.fn() },
}));

const baseSettings: AppSettings = {
  model: "", base_url: "", provider: "", vision_model: "", vision_base_url: "", thinking: false,
  thinking_organize: false, thinking_vision: false, thinking_explain: false, has_api_key: false,
  custom_prompt: "", timer_presets: [30, 60], default_timer: 30, accent: "violet", theme: "light",
};

const configuredSettings: AppSettings = {
  ...baseSettings, provider: "deepseek", base_url: "https://api.deepseek.com", model: "deepseek-chat", has_api_key: true,
};

function makeQuestion(over: Partial<AttemptQuestion> & { id: number; label: string; number: number }): AttemptQuestion {
  return {
    set_id: 1, section_id: 10, material_id: null, qtype: "choice_single", stem: `题干${over.label}`,
    options: [], answer: { correct: "A" }, explanation: "", points: 2, position: over.number, source: "", tags: [], archived: false,
    answer_raw: "", is_correct: null, score: null, graded_by: null,
    ...over,
  };
}

function makeSet(questionCount: number, totalPoints: number): SetSummary {
  return {
    id: 1, title: "测试卷", subtitle: "", year: 2026, duration_minutes: 120, source: "", audio_file: null,
    description: "", question_count: questionCount, section_count: 1, total_points: totalPoints,
    last_attempt_at: null, tags: [], folder_id: null,
  };
}

function makeAttempt(questions: AttemptQuestion[], over: Partial<AttemptDetail> = {}): AttemptDetail {
  const pendingCount = questions.filter((q) => answerState(q).key === "pending").length;
  const zeroCount = questions.filter((q) => answerState(q).key === "zero").length;
  const totalScore = questions.reduce((sum, q) => (answerState(q).key === "pending" ? sum : sum + (q.score ?? 0)), 0);
  const maxScore = questions.reduce((sum, q) => sum + q.points, 0);
  const base: AttemptDetail = {
    id: 1, set_id: 1, title: "测试卷", mode: "exam", status: "submitted",
    started_at: "2026-12-17 10:00:00", finished_at: "2026-12-17 10:30:00",
    total_score: totalScore, max_score: maxScore, question_count: questions.length,
    answered_count: questions.filter((q) => (q.answer_raw ?? "").trim()).length,
    pending_count: pendingCount, zero_count: zeroCount, time_limit: 0, timer_deadline_ms: null,
    question_ids: questions.map((q) => q.id), questions,
    sections: [{ id: 10, set_id: 1, key: "s1", title: "一、简答题", kind: "short", position: 1, material_id: null }],
    materials: [], registered_mistake_ids: [], set: makeSet(questions.length, maxScore),
    ...over,
  };
  return base;
}

function makeMistake(question: AttemptQuestion): Mistake {
  return {
    id: question.id + 1000, question_id: question.id, question, set_title: "测试卷", section_title: "一、简答题",
    wrong_count: 1, correct_streak: 0, last_wrong_at: "2026-12-17 10:30:00", last_correct_at: null,
    status: "learning", origin: "result", manual_added: false, due_at: null, note: "",
  };
}

function makeDraft(id: number, startedAt: string, over: Partial<AttemptSummary> = {}): AttemptSummary {
  return {
    id, set_id: 1, title: "测试卷", mode: "exam", status: "in_progress", started_at: startedAt,
    finished_at: null, total_score: 0, max_score: 10, question_count: 2, answered_count: 1,
    pending_count: 0, last_saved_at: startedAt, time_limit: 0, timer_deadline_ms: null, zero_count: 0,
    ...over,
  };
}

function renderPage(initialEntry = "/attempts/1") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const location = { current: "" };
  function Probe() {
    const loc = useLocation();
    location.current = loc.pathname + loc.search;
    return null;
  }
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Probe />
        <Routes>
          <Route path="/attempts/:attemptId" element={<ResultPage />} />
          <Route path="/exam/:attemptId" element={<div>练习页</div>} />
          <Route path="/settings" element={<div>设置页</div>} />
          <Route path="/records" element={<div>记录页</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { client, location };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.listMistakes).mockResolvedValue([]);
  vi.mocked(api.getSettings).mockResolvedValue(baseSettings);
  vi.mocked(api.selfGrade).mockResolvedValue(null);
  vi.mocked(api.collectMistakes).mockResolvedValue(null);
  vi.mocked(api.aiExplain).mockResolvedValue({ content: "", reasoning: "", model: "m", cached: false });
  vi.mocked(api.listDrafts).mockResolvedValue([]);
  vi.mocked(api.createAttempt).mockResolvedValue(99);
  vi.mocked(api.restartAttempt).mockResolvedValue(99);
  vi.mocked(api.deleteAttempt).mockResolvedValue(null);
  vi.stubGlobal("confirm", vi.fn(() => true));
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, writable: true, value: vi.fn() });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("结果筛选规则", () => {
  it("旧参数 wrong 映射到已评零分，无效参数回退到全部", () => {
    expect(normalizeResultFilter("wrong")).toBe("zero");
    expect(normalizeResultFilter("nonsense")).toBe("all");
    expect(normalizeResultFilter(null)).toBe("all");
    for (const f of ["all", "zero", "partial", "pending", "unanswered", "full"]) {
      expect(normalizeResultFilter(f)).toBe(f);
    }
  });

  it("五类状态各计一次，五项之和等于总题数", () => {
    const counts = countResultStates([
      { answer_raw: "", is_correct: null, graded_by: null },
      { answer_raw: "作答", is_correct: null, graded_by: "pending" },
      { answer_raw: "作答", is_correct: 1, graded_by: "ai" },
      { answer_raw: "作答", is_correct: -1, graded_by: "self" },
      { answer_raw: "作答", is_correct: 0, graded_by: "self" },
    ]);
    expect(counts).toEqual({ all: 5, zero: 1, partial: 1, pending: 1, unanswered: 1, full: 1 });
    const sum = counts.zero + counts.partial + counts.pending + counts.unanswered + counts.full;
    expect(sum).toBe(counts.all);
  });

  it("下一道待评按当前顺序取，评完最后一道返回空", () => {
    const questions = [
      makeQuestion({ id: 1, label: "1", number: 1, answer_raw: "答", graded_by: "pending" }),
      makeQuestion({ id: 2, label: "2", number: 2, answer_raw: "答", graded_by: "self", is_correct: 0, score: 0 }),
      makeQuestion({ id: 3, label: "3", number: 3, answer_raw: "答", graded_by: "pending" }),
    ];
    expect(nextPendingAfter(questions, 1)?.id).toBe(3);
    expect(nextPendingAfter(questions, 3)?.id).toBe(1);
    expect(nextPendingAfter([questions[0]], 1)).toBeNull();
    expect(aiGradeTargets(questions, true).map((q) => q.id)).toEqual([1, 3]);
    expect(isAiConfigured(baseSettings)).toBe(false);
    expect(isAiConfigured(configuredSettings)).toBe(true);
    expect(isAiConfigured({ ...baseSettings, base_url: "http://localhost:11434", model: "qwen" })).toBe(true);
    expect(isAiConfigured({ ...baseSettings, provider: "deepseek", model: "" })).toBe(false);
  });
});

describe("结果页交互", () => {
  function filterFixture() {
    return makeAttempt([
      makeQuestion({ id: 101, number: 1, label: "1", points: 2, answer_raw: "A", is_correct: 0, graded_by: "auto", score: 0 }),
      makeQuestion({ id: 102, number: 2, label: "2", points: 2, answer_raw: "B", is_correct: 1, graded_by: "auto", score: 2, answer: { correct: "B" } }),
      makeQuestion({ id: 103, number: 3, label: "3", points: 3, qtype: "short_answer", answer_raw: "作答三", graded_by: "pending", answer: { reference: "参考" } }),
    ]);
  }

  it("旧链接 wrong 只看零分；点未渲染题号切到全部并聚焦，可返回原筛选", async () => {
    vi.mocked(api.getAttempt).mockResolvedValue(filterFixture());
    renderPage("/attempts/1?filter=wrong");
    await waitFor(() => expect(document.getElementById("rq-101")).toBeTruthy());
    expect(document.getElementById("rq-102")).toBeNull();
    expect(document.getElementById("rq-103")).toBeNull();
    expect(screen.getByRole("button", { name: "全部 3" }).getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByRole("button", { name: "已评零分 1" }).getAttribute("aria-pressed")).toBe("true");
    const zeroStats = screen.getByRole("button", { name: "部分得分 0" }) as HTMLButtonElement;
    expect(zeroStats.disabled).toBe(true);
    expect((screen.getByTitle("筛选未答") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTitle("筛选部分得分") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTitle("筛选待评") as HTMLButtonElement).disabled).toBe(false);
    // 未配置 AI 时没有批量按钮，单题面板仍引导去设置
    expect(screen.queryByRole("button", { name: /AI 判卷/ })).toBeNull();
    expect(screen.getAllByRole("button", { name: "去设置" }).length).toBeGreaterThan(0);

    const overview = document.querySelector(".result-overview") as HTMLElement;
    const scrollMock = HTMLElement.prototype.scrollIntoView as unknown as ReturnType<typeof vi.fn>;
    // 点当前已渲染的题号：直接聚焦，不出现返回原筛选
    fireEvent.click(within(overview).getByRole("button", { name: "1" }));
    expect(document.activeElement).toBe(document.getElementById("rq-101"));
    expect(screen.queryByRole("button", { name: /返回原筛选/ })).toBeNull();

    // 点当前筛选下未渲染的题号：先切全部，再滚动并聚焦
    fireEvent.click(within(overview).getByRole("button", { name: "2" }));
    await waitFor(() => expect(document.getElementById("rq-102")).toBeTruthy());
    expect(document.activeElement).toBe(document.getElementById("rq-102"));
    expect(document.getElementById("rq-101")).toBeTruthy();
    expect(screen.getByRole("button", { name: "全部 3" }).getAttribute("aria-pressed")).toBe("true");
    expect(scrollMock).toHaveBeenCalled();
    const backButton = screen.getByRole("button", { name: /返回原筛选（已评零分）/ });
    expect(backButton).toBeTruthy();

    fireEvent.click(backButton);
    await waitFor(() => expect(document.getElementById("rq-102")).toBeNull());
    expect(document.getElementById("rq-101")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /返回原筛选/ })).toBeNull();

    // 点统计按钮直接切换筛选
    fireEvent.click(screen.getByTitle("筛选满分"));
    await waitFor(() => expect(document.getElementById("rq-102")).toBeTruthy());
    expect(document.getElementById("rq-101")).toBeNull();
    expect(screen.getByRole("button", { name: "满分 1" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("手动评分失败保留筛选和输入并持续显示错误；成功定位下一道，最后一道显示新总分", async () => {
    let current = makeAttempt([
      makeQuestion({ id: 101, number: 1, label: "1", points: 5, qtype: "short_answer", answer_raw: "作答一", graded_by: "pending", answer: { reference: "参考" } }),
      makeQuestion({ id: 102, number: 2, label: "2", points: 5, qtype: "short_answer", answer_raw: "作答二", graded_by: "pending", answer: { reference: "参考" } }),
    ]);
    vi.mocked(api.getAttempt).mockImplementation(async () => current);
    vi.mocked(api.selfGrade).mockRejectedValueOnce("数据库忙");
    const { client } = renderPage();
    await waitFor(() => expect(document.getElementById("rq-101")).toBeTruthy());
    const card1 = document.getElementById("rq-101") as HTMLElement;
    const card2 = document.getElementById("rq-102") as HTMLElement;
    const select1 = within(card1).getByLabelText("评分") as HTMLSelectElement;
    fireEvent.change(select1, { target: { value: "3" } });
    const alert = await within(card1).findByRole("alert");
    expect(alert.textContent).toContain("数据库忙");
    expect(alert.textContent).toContain("已保留你的选择");
    expect(select1.value).toBe("3");
    expect(document.activeElement).not.toBe(card2);
    expect(screen.getByRole("button", { name: "全部 2" }).getAttribute("aria-pressed")).toBe("true");
    expect(toast.error).toHaveBeenCalledWith("评分失败：数据库忙");

    vi.mocked(api.selfGrade).mockImplementation(async (_aid, questionId, score) => {
      const nextQuestions = current.questions.map((q) =>
        q.id === questionId
          ? { ...q, score, is_correct: score >= q.points ? 1 : score > 0 ? -1 : 0, graded_by: "self" }
          : q,
      );
      current = makeAttempt(nextQuestions);
      return null;
    });
    await waitFor(() => expect(select1.disabled).toBe(false));
    fireEvent.change(select1, { target: { value: "4" } });
    await waitFor(() => expect(document.activeElement).toBe(card2));
    await waitFor(() => expect(within(card1).queryByRole("alert")).toBeNull());
    expect((client.getQueryData(["attempt", 1]) as AttemptDetail).questions[0].score).toBe(4);
    expect(select1.value).toBe("4");

    const select2 = within(card2).getByLabelText("评分") as HTMLSelectElement;
    fireEvent.change(select2, { target: { value: "5" } });
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(expect.stringContaining("待评已全部完成，最新总分 9.0 / 10 分")),
    );
    expect(screen.getByText("待评已全部完成，最新总分 9.0 / 10 分")).toBeTruthy();
    expect(document.querySelector(".score-big")?.textContent).toBe("9.0");
    const cached = client.getQueryData(["attempt", 1]) as AttemptDetail;
    expect(cached.total_score).toBe(9);
    expect(cached.questions[1].score).toBe(5);
  });

  it("复练区分本次已登记与已在清单；主按钮只收录未登记零分题，手动勾选不带 attemptId", async () => {
    const questions = [
      makeQuestion({ id: 101, number: 1, label: "1", points: 2, answer_raw: "A", is_correct: 0, graded_by: "auto", score: 0 }),
      makeQuestion({ id: 102, number: 2, label: "2", points: 2, answer_raw: "B", is_correct: 0, graded_by: "self", score: 0, answer: { correct: "B" } }),
      makeQuestion({ id: 103, number: 3, label: "3", points: 5, qtype: "short_answer", answer_raw: "部分", is_correct: -1, graded_by: "self", score: 2, answer: { reference: "参考" } }),
      makeQuestion({ id: 104, number: 4, label: "4", points: 3, qtype: "short_answer", answer_raw: "", answer: { reference: "参考" } }),
      makeQuestion({ id: 105, number: 5, label: "5", points: 5, qtype: "short_answer", answer_raw: "满分", is_correct: 1, graded_by: "self", score: 5, answer: { reference: "参考" } }),
    ];
    const attempt = makeAttempt(questions, { registered_mistake_ids: [102] });
    vi.mocked(api.getAttempt).mockResolvedValue(attempt);
    vi.mocked(api.listMistakes).mockResolvedValue(questions.filter((q) => [101, 102, 103].includes(q.id)).map(makeMistake));
    const { client } = renderPage();
    await waitFor(() => expect(document.getElementById("rq-105")).toBeTruthy());
    expect(api.listMistakes).toHaveBeenCalled();

    const card = (id: number) => document.getElementById(`rq-${id}`) as HTMLElement;
    expect(within(card(101)).queryByText("本次已登记")).toBeNull();
    expect(within(card(101)).getByText("已经在复练清单")).toBeTruthy();
    expect(within(card(102)).getByText("本次已登记")).toBeTruthy();
    expect(within(card(102)).getByText("已经在复练清单")).toBeTruthy();
    expect(within(card(103)).getByText("已经在复练清单")).toBeTruthy();
    expect(within(card(103)).queryByText("本次已登记")).toBeNull();
    expect(screen.getByRole("button", { name: "全部 5" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "已评零分 2" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "部分得分 1" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "未答 1" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "满分 1" })).toBeTruthy();

    // 已登记的 102 与部分得分/未答/满分都不算入主按钮，只剩未登记的零分题 101
    vi.mocked(api.collectMistakes).mockResolvedValue(null);
    const collectButton = screen.getByRole("button", { name: /收录本次错题 1/ });
    fireEvent.click(collectButton);
    await waitFor(() => expect(api.collectMistakes).toHaveBeenCalledWith([101], "result", 1));
    const doneButton = await screen.findByRole("button", { name: "本次错题已登记" }) as HTMLButtonElement;
    expect(doneButton.disabled).toBe(true);
    expect((client.getQueryData(["attempt", 1]) as AttemptDetail).registered_mistake_ids).toEqual(expect.arrayContaining([101, 102]));
    await waitFor(() => expect(within(card(101)).getByText("本次已登记")).toBeTruthy());
    expect(screen.queryByRole("button", { name: /收录本次错题/ })).toBeNull();

    // 手动勾选部分得分与满分题：走 manual，不传 attemptId，不增加本次已登记
    fireEvent.click(within(card(103)).getByRole("checkbox"));
    fireEvent.click(within(card(105)).getByRole("checkbox"));
    expect(screen.getByText("已选 2 题")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /加入复练清单/ }));
    await waitFor(() => expect(api.collectMistakes).toHaveBeenCalledTimes(2));
    const lastCall = vi.mocked(api.collectMistakes).mock.calls.at(-1);
    expect(lastCall?.length).toBe(2);
    expect(lastCall?.[1]).toBe("manual");
    expect(lastCall?.[0]).toEqual(expect.arrayContaining([103, 105]));
    expect(screen.queryByText("已选 2 题")).toBeNull();
    expect((client.getQueryData(["attempt", 1]) as AttemptDetail).registered_mistake_ids).not.toContain(103);
    expect((client.getQueryData(["attempt", 1]) as AttemptDetail).registered_mistake_ids).not.toContain(105);
  });

  it("AI 反馈持久显示未返回、跳过、失败及对应题号；重判确认说明覆盖题数", async () => {
    vi.mocked(api.getSettings).mockResolvedValue(configuredSettings);
    let current = makeAttempt([
      makeQuestion({ id: 101, number: 1, label: "1", points: 2, answer_raw: "A", is_correct: 0, graded_by: "auto", score: 0 }),
      makeQuestion({ id: 102, number: 2, label: "二", points: 5, qtype: "short_answer", answer_raw: "作答二", is_correct: -1, graded_by: "self", score: 2, answer: { reference: "参考" } }),
      makeQuestion({ id: 103, number: 3, label: "三", points: 5, qtype: "short_answer", answer_raw: "作答三", is_correct: -1, graded_by: "self", score: 2, answer: { reference: "参考" } }),
    ]);
    vi.mocked(api.getAttempt).mockImplementation(async () => current);
    const { client } = renderPage();
    await waitFor(() => expect(screen.getByRole("button", { name: "AI 重判 2" })).toBeTruthy());
    vi.mocked(window.confirm).mockReturnValueOnce(false);
    fireEvent.click(screen.getByRole("button", { name: "AI 重判 2" }));
    const confirmText = vi.mocked(window.confirm).mock.calls[0]?.[0] as string;
    expect(confirmText).toContain("2 道已作答的主观题");
    expect(confirmText).toContain("覆盖这 2 道题");
    expect(api.aiGradeAttempt).not.toHaveBeenCalled();

    vi.mocked(window.confirm).mockReturnValue(true);
    vi.mocked(api.aiGradeAttempt).mockRejectedValueOnce(new Error("网关超时"));
    fireEvent.click(screen.getByRole("button", { name: "AI 重判 2" }));
    const failAlert = await screen.findByRole("alert");
    expect(failAlert.textContent).toContain("本次判卷没有完成：网关超时");
    expect(within(failAlert).getByText("二")).toBeTruthy();
    expect(within(failAlert).getByText("三")).toBeTruthy();
    expect(api.aiGradeAttempt).toHaveBeenLastCalledWith(1, false);
    expect(screen.getByRole("button", { name: "AI 重判 2" })).toBeTruthy();

    current = makeAttempt([
      questionsOf(current)[0],
      { ...questionsOf(current)[1], score: 4, is_correct: -1, graded_by: "ai", comment: "不错" },
      questionsOf(current)[2],
    ]);
    const report: GradeAttemptResult = {
      attempt_id: 1, graded: 1, total_score: 6, max_score: 12, model: "deepseek-chat",
      items: [{ question_id: 102, number: 2, label: "二", score: 4, max_score: 5, comment: "不错" }],
      missing: [2],
      skipped: [{ question_id: 103, number: 3, label: "三", reason: "评分版本已变化，保留原分" }],
    };
    vi.mocked(api.aiGradeAttempt).mockResolvedValueOnce(report);
    fireEvent.click(screen.getByRole("button", { name: "AI 重判 2" }));
    await screen.findByRole("button", { name: "AI 重判 2" });
    const panel = screen.getByRole("region", { name: "AI 判卷反馈" });
    expect(within(panel).getByText("AI 已判 1 题 · 当前总分 6 / 12 分 · 未返回 1 题 · 跳过 1 题")).toBeTruthy();
    expect(within(panel).getAllByText("二").length).toBeGreaterThan(0);
    expect(within(panel).getByText(/未返回评分，保留原状态，可重试/)).toBeTruthy();
    expect(within(panel).getByText(/评分版本已变化，保留原分/)).toBeTruthy();
    expect(within(panel).getByText("已判 1 题明细")).toBeTruthy();
    await waitFor(() => expect((client.getQueryData(["attempt", 1]) as AttemptDetail).total_score).toBe(6));
  });

  it("未配置 AI 时隐藏批量按钮，但单题 AI 面板保留", async () => {
    vi.mocked(api.getAttempt).mockResolvedValue(makeAttempt([
      makeQuestion({ id: 101, number: 1, label: "1", points: 2, answer_raw: "A", is_correct: 0, graded_by: "auto", score: 0 }),
      makeQuestion({ id: 102, number: 2, label: "二", points: 5, qtype: "short_answer", answer_raw: "作答", is_correct: -1, graded_by: "self", score: 2, answer: { reference: "参考" } }),
    ]));
    renderPage();
    await waitFor(() => expect(document.getElementById("rq-102")).toBeTruthy());
    expect(screen.queryByRole("button", { name: /AI 重判/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /AI 判卷/ })).toBeNull();
    expect(screen.getAllByRole("button", { name: "解释题目" }).length).toBe(2);
    expect(screen.getAllByRole("button", { name: "去设置" }).length).toBeGreaterThan(0);
  });

  it("再做一次发现多份草稿时列出题数与开始时间，可继续已有练习", async () => {
    vi.mocked(api.getAttempt).mockResolvedValue(makeAttempt([
      makeQuestion({ id: 101, number: 1, label: "1", answer_raw: "A", is_correct: 1, graded_by: "auto", score: 2 }),
    ]));
    vi.mocked(api.listDrafts).mockResolvedValue([
      makeDraft(11, "2026-12-17 09:00:00", { question_count: 2, answered_count: 1 }),
      makeDraft(12, "2026-12-16 15:30:00", { question_count: 4, answered_count: 3 }),
    ]);
    const { location } = renderPage();
    await waitFor(() => expect(screen.getByRole("button", { name: /再做一次/ })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /再做一次/ }));
    await screen.findByRole("heading", { name: "发现未完成的同卷练习" });
    expect(api.listDrafts).toHaveBeenCalledWith({ setId: 1, mode: "exam" });
    expect(screen.getByText("2 题 · 已答 1 题 · 开始于 2026-12-17 09:00")).toBeTruthy();
    expect(screen.getByText("4 题 · 已答 3 题 · 开始于 2026-12-16 15:30")).toBeTruthy();
    expect(screen.getByText(/将采用当前题库版本/)).toBeTruthy();
    const continueButtons = screen.getAllByRole("button", { name: "继续已有练习" });
    expect(continueButtons.length).toBe(2);
    fireEvent.click(continueButtons[0]);
    await waitFor(() => expect(location.current).toBe("/exam/11"));
  });

  it("草稿弹窗选择另开一次会进入开始练习，并说明采用当前题库版本", async () => {
    vi.mocked(api.getAttempt).mockResolvedValue(makeAttempt([
      makeQuestion({ id: 101, number: 1, label: "1", answer_raw: "A", is_correct: 1, graded_by: "auto", score: 2 }),
    ]));
    vi.mocked(api.listDrafts).mockResolvedValue([makeDraft(11, "2026-12-17 09:00:00")]);
    renderPage();
    await waitFor(() => expect(screen.getByRole("button", { name: /再做一次/ })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /再做一次/ }));
    await screen.findByRole("heading", { name: "发现未完成的同卷练习" });
    expect(screen.getByText(/另开一次将采用当前题库版本/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "另开一次" }).getAttribute("aria-describedby")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "另开一次" }));
    await screen.findByRole("heading", { name: "开始练习" });
    expect(screen.queryByRole("heading", { name: "发现未完成的同卷练习" })).toBeNull();
    expect(api.createAttempt).not.toHaveBeenCalled();
  });

  it("没有草稿时再做一次直接进入开始练习弹窗", async () => {
    vi.mocked(api.getAttempt).mockResolvedValue(makeAttempt([
      makeQuestion({ id: 101, number: 1, label: "1", answer_raw: "A", is_correct: 1, graded_by: "auto", score: 2 }),
    ]));
    vi.mocked(api.listDrafts).mockResolvedValue([]);
    renderPage();
    await waitFor(() => expect(screen.getByRole("button", { name: /再做一次/ })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /再做一次/ }));
    await screen.findByRole("heading", { name: "开始练习" });
    expect(screen.queryByRole("heading", { name: "发现未完成的同卷练习" })).toBeNull();
  });
});

function questionsOf(attempt: AttemptDetail): AttemptQuestion[] {
  return attempt.questions;
}
