// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import BankPage from "./BankPage";
import { api } from "../lib/api";
import { getSessionState, sessionActions } from "../lib/session";
import type { AppSettings, Question, SetSummary } from "../lib/types";

vi.mock("../lib/api", () => ({
  api: {
    listSets: vi.fn(),
    listTags: vi.fn(),
    listTagGroups: vi.fn(),
    listQtypes: vi.fn(),
    listDrafts: vi.fn(),
    listFolders: vi.fn(),
    getSettings: vi.fn(),
    listBank: vi.fn(),
    listBankIds: vi.fn(),
    getQuestions: vi.fn(),
    getSet: vi.fn(),
    createAttempt: vi.fn(),
  },
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), message: vi.fn(), info: vi.fn() },
}));

const VIEW_KEY = "tokeru.bank.filters.v1";
const settings = { timer_presets: [30, 60], default_timer: 30 } as unknown as AppSettings;

const setSummary: SetSummary = {
  id: 1,
  title: "测试卷一",
  subtitle: "",
  year: 2025,
  duration_minutes: null,
  source: "",
  audio_file: null,
  description: "",
  question_count: 2,
  section_count: 1,
  total_points: 4,
  last_attempt_at: null,
  tags: [],
  folder_id: null,
};

function makeQuestion(id: number, number: number, stem: string): Question {
  return {
    id,
    set_id: 1,
    section_id: 1,
    material_id: null,
    number,
    label: String(number),
    qtype: "fill_blank",
    stem,
    options: [],
    answer: { kind: "text", accept: ["1"] },
    explanation: "",
    points: 2,
    position: number,
    source: "",
    tags: [],
    archived: false,
  };
}

const q1 = makeQuestion(101, 1, "第一题题干");
const q2 = makeQuestion(102, 2, "第二题题干");

function DetailProbe() {
  const nav = useNavigate();
  const loc = useLocation();
  return (
    <div>
      <div>试卷详情占位 {loc.pathname}</div>
      <button type="button" onClick={() => nav(-1)}>从详情返回题库</button>
    </div>
  );
}

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={["/bank"]}>
        <Routes>
          <Route path="/bank" element={<BankPage />} />
          <Route path="/sets/:setId/answers" element={<DetailProbe />} />
          <Route path="/exam/:attemptId" element={<div>练习页占位</div>} />
          <Route path="/import" element={<div>导入页占位</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("题库选题篮", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    sessionActions.resetAll();
    sessionStorage.clear();
    localStorage.clear();
    class ResizeObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
    vi.mocked(api.listSets).mockResolvedValue([setSummary]);
    vi.mocked(api.listTags).mockResolvedValue([]);
    vi.mocked(api.listTagGroups).mockResolvedValue([]);
    vi.mocked(api.listQtypes).mockResolvedValue([{ qtype: "fill_blank", count: 2 }]);
    vi.mocked(api.listDrafts).mockResolvedValue([]);
    vi.mocked(api.listFolders).mockResolvedValue([]);
    vi.mocked(api.getSettings).mockResolvedValue(settings);
    vi.mocked(api.listBank).mockResolvedValue({ total: 2, questions: [q1, q2], matched_set_ids: [1] });
    vi.mocked(api.listBankIds).mockResolvedValue([101, 102]);
    vi.mocked(api.getQuestions).mockImplementation(async (ids: number[]) => [q1, q2].filter((q) => ids.includes(q.id)));
    vi.mocked(api.getSet).mockResolvedValue({ ...setSummary, sections: [], materials: [], questions: [q1, q2] });
  });
  afterEach(() => {
    cleanup();
    sessionActions.resetAll();
    sessionStorage.clear();
    vi.unstubAllGlobals();
  });

  it("切到按选择顺序后查看试卷再返回仍保持排序，已选题目不被清空", async () => {
    renderPage();
    await screen.findByText("第一题题干");
    await screen.findByText("第二题题干");
    let rows = screen.getAllByRole("checkbox");
    expect(rows).toHaveLength(2);
    fireEvent.click(rows[0]);
    fireEvent.click(rows[1]);
    await waitFor(() =>
      expect(screen.getAllByRole("checkbox").every((el) => el.getAttribute("aria-checked") === "true")).toBe(true),
    );
    expect(getSessionState().bankSelected).toEqual([101, 102]);
    expect(screen.getByRole("region", { name: "已选题目与开练" })).toBeTruthy();

    const orderGroup = await screen.findByRole("group", { name: "选题篮排序" });
    expect(within(orderGroup).getByRole("button", { name: "按试卷" }).getAttribute("data-on")).toBe("true");
    fireEvent.click(within(orderGroup).getByRole("button", { name: "按选择顺序" }));
    await waitFor(() =>
      expect(within(screen.getByRole("group", { name: "选题篮排序" })).getByRole("button", { name: "按选择顺序" }).getAttribute("data-on")).toBe("true"),
    );
    expect(within(screen.getByRole("group", { name: "选题篮排序" })).getByRole("button", { name: "按试卷" }).getAttribute("data-on")).toBe("false");
    expect(JSON.parse(sessionStorage.getItem(VIEW_KEY) ?? "{}").basketOrder).toBe("picked");

    // 去查看试卷：选择与排序不丢。
    const setCard = screen.getByRole("article", { name: "测试卷一" });
    fireEvent.click(within(setCard).getByRole("button", { name: /查看试卷/ }));
    await screen.findByText(/试卷详情占位/);
    expect(getSessionState().bankSelected).toEqual([101, 102]);

    // 返回题库：组件重新挂载，已选题目与「按选择顺序」都还在。
    fireEvent.click(screen.getByRole("button", { name: "从详情返回题库" }));
    await screen.findByText("第一题题干");
    rows = await screen.findAllByRole("checkbox");
    expect(rows).toHaveLength(2);
    expect(rows.every((el) => el.getAttribute("aria-checked") === "true")).toBe(true);
    expect(getSessionState().bankSelected).toEqual([101, 102]);
    expect(screen.getByRole("region", { name: "已选题目与开练" })).toBeTruthy();
    const restoredGroup = await screen.findByRole("group", { name: "选题篮排序" });
    expect(within(restoredGroup).getByRole("button", { name: "按选择顺序" }).getAttribute("data-on")).toBe("true");
    expect(within(restoredGroup).getByRole("button", { name: "按试卷" }).getAttribute("data-on")).toBe("false");
  });

  it("初始化时读取有效的选题篮排序，非法值回退为按试卷", async () => {
    sessionActions.rememberQuestions([q1, q2]);
    sessionActions.addBank([101, 102]);
    sessionStorage.setItem(VIEW_KEY, JSON.stringify({ basketOrder: "picked" }));
    const first = renderPage();
    await screen.findByText("第一题题干");
    let group = await screen.findByRole("group", { name: "选题篮排序" });
    expect(within(group).getByRole("button", { name: "按选择顺序" }).getAttribute("data-on")).toBe("true");
    expect(within(group).getByRole("button", { name: "按试卷" }).getAttribute("data-on")).toBe("false");
    first.unmount();

    sessionStorage.setItem(VIEW_KEY, JSON.stringify({ basketOrder: "unknown-order" }));
    renderPage();
    await screen.findByText("第一题题干");
    group = await screen.findByRole("group", { name: "选题篮排序" });
    expect(within(group).getByRole("button", { name: "按试卷" }).getAttribute("data-on")).toBe("true");
    expect(within(group).getByRole("button", { name: "按选择顺序" }).getAttribute("data-on")).toBe("false");
  });
});
