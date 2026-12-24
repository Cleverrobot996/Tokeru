// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import HomePage from "./HomePage";
import { api } from "../lib/api";
import type { AttemptSummary, HomeOverview, SetSummary } from "../lib/types";
import { sessionActions } from "../lib/session";

vi.mock("../lib/api", () => ({
  api: { listSets: vi.fn(), getHomeOverview: vi.fn(), listMistakes: vi.fn(), listRecords: vi.fn() },
}));

const set: SetSummary = {
  id: 1, title: "测试卷", subtitle: "", year: null, duration_minutes: 120, source: "", audio_file: null,
  description: "", question_count: 2, section_count: 1, total_points: 5, last_attempt_at: null, tags: [], folder_id: null,
};

function summary(over: Partial<AttemptSummary> & Pick<AttemptSummary, "id" | "title" | "status">): AttemptSummary {
  return {
    set_id: 1, mode: "exam", started_at: "2026-12-17 09:00:00", finished_at: null,
    total_score: 0, max_score: 5, question_count: 2, answered_count: 1, pending_count: 0,
    last_saved_at: "2026-12-17 09:05:00", time_limit: 0, timer_deadline_ms: null, zero_count: 0,
    ...over,
  };
}

function renderHome() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter><HomePage /></MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("首页任务优先", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionActions.resetAll();
    vi.mocked(api.listSets).mockResolvedValue([set]);
    vi.mocked(api.listMistakes).mockResolvedValue([]);
  });
  afterEach(cleanup);

  it("草稿、待评与最近完成各自呈现，不扫描最近记录来凑旧待办", async () => {
    const draft = summary({ id: 10, title: "旧草稿卷", status: "in_progress" });
    const pending = summary({ id: 11, title: "旧待评卷", status: "submitted", finished_at: "2026-12-17 08:30:00", total_score: 2, pending_count: 1 });
    const done = summary({ id: 12, title: "最近完成卷", status: "submitted", finished_at: "2026-12-17 07:20:00", total_score: 5, zero_count: 1 });
    vi.mocked(api.getHomeOverview).mockResolvedValue({
      in_progress_count: 1, pending_attempt_count: 1, pending_question_count: 1,
      drafts: [draft], pending_attempts: [pending], recent_done: [done],
    } satisfies HomeOverview);
    const { container } = renderHome();
    expect((await screen.findAllByText("旧草稿卷")).length).toBeGreaterThan(0);
    expect(container.querySelector(".home-focus-card h2")?.textContent).toBe("旧草稿卷");
    expect(screen.getAllByText(/已答 1\/2/).length).toBeGreaterThan(0);
    expect((await screen.findAllByText("旧待评卷")).length).toBeGreaterThan(0);
    expect(screen.getByText(/已确认 2\/5 分 · 1 题待评/)).toBeTruthy();
    expect(screen.getByText("最近完成卷")).toBeTruthy();
    expect(screen.getByText("1 道零分题")).toBeTruthy();
    expect(screen.getByText("全部待评")).toBeTruthy();
    expect(api.getHomeOverview).toHaveBeenCalledTimes(1);
    expect(api.listRecords).not.toHaveBeenCalled();
  });

  it("到期未交卷优先，其次最早到期的限时练习，最后是最近保存的草稿", async () => {
    const now = Date.now();
    const overdue = summary({ id: 21, title: "已到时卷", status: "in_progress", timer_deadline_ms: now - 60_000 });
    const futureLater = summary({ id: 22, title: "较晚到期卷", status: "in_progress", timer_deadline_ms: now + 15 * 60_000 });
    const futureSoon = summary({ id: 23, title: "最早到期卷", status: "in_progress", timer_deadline_ms: now + 5 * 60_000 });
    const unlimited = summary({ id: 24, title: "最近草稿卷", status: "in_progress", last_saved_at: "2026-12-24 10:00:00" });
    vi.mocked(api.getHomeOverview).mockResolvedValue({
      in_progress_count: 4, pending_attempt_count: 0, pending_question_count: 0,
      drafts: [unlimited, futureLater, overdue, futureSoon], pending_attempts: [], recent_done: [],
    });
    const { container } = renderHome();
    await screen.findAllByText("已到时卷");
    expect(container.querySelector(".home-focus-card h2")?.textContent).toBe("已到时卷");
    expect(container.querySelector(".home-focus-card")?.textContent).toContain("已到时 · 等待交卷");
    const others = container.querySelector(".home-sec");
    expect(others?.querySelector(".home-sec-title")?.textContent).toBe("其他进行中");
    const titles = Array.from(others?.querySelectorAll(".recent-title") ?? []).map((x) => x.textContent);
    expect(titles).toEqual(["最早到期卷", "较晚到期卷", "最近草稿卷"]);
  });

  it("无草稿时先突出待评，并能直达全部待评", async () => {
    const pending = summary({ id: 31, title: "待评优先卷", status: "submitted", finished_at: "2026-12-17 08:30:00", total_score: 2, pending_count: 1 });
    vi.mocked(api.getHomeOverview).mockResolvedValue({
      in_progress_count: 0, pending_attempt_count: 1, pending_question_count: 1,
      drafts: [], pending_attempts: [pending], recent_done: [],
    });
    const { container } = renderHome();
    await screen.findAllByText("待评优先卷");
    expect(container.querySelector(".home-focus-card h2")?.textContent).toBe("待评优先卷");
    expect(container.querySelector(".home-focus-card")?.textContent).toContain("去评分");
    expect(screen.getByText("全部待评").getAttribute("href")).toBe("/records?status=pending");
  });

  it("试卷读取失败时仍保留已有的练习任务并可重试", async () => {
    vi.mocked(api.listSets).mockRejectedValue(new Error("sets down"));
    const draft = summary({ id: 41, title: "仍可见的草稿", status: "in_progress" });
    vi.mocked(api.getHomeOverview).mockResolvedValue({
      in_progress_count: 1, pending_attempt_count: 0, pending_question_count: 0,
      drafts: [draft], pending_attempts: [], recent_done: [],
    });
    const { container } = renderHome();
    await screen.findAllByText("仍可见的草稿");
    expect(container.querySelector(".home-focus-card h2")?.textContent).toBe("仍可见的草稿");
    expect(screen.getByText("试卷读取失败")).toBeTruthy();
    expect(screen.getByText("重试")).toBeTruthy();
  });

  it("练习记录读取失败时独立提示，复练清单仍可进入", async () => {
    vi.mocked(api.getHomeOverview).mockRejectedValue(new Error("db busy"));
    vi.mocked(api.listMistakes).mockResolvedValue([{
      id: 1, question_id: 1, question: { id: 1, set_id: 1, section_id: 1, material_id: null, number: 1, label: "1", qtype: "fill_blank", stem: "题", options: [], answer: {}, explanation: "", points: 1, position: 0, source: "", tags: [], archived: false },
      set_title: "测试卷", section_title: "", wrong_count: 1, correct_streak: 0, last_wrong_at: null, last_correct_at: null, status: "learning", origin: "", manual_added: false, due_at: null, note: "",
    }]);
    renderHome();
    expect(await screen.findByText("练习记录读取失败")).toBeTruthy();
    expect(await screen.findByText("全部复练")).toBeTruthy();
    expect(screen.getByText("1 道题")).toBeTruthy();
  });
});
