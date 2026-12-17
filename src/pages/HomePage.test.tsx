// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import HomePage from "./HomePage";
import { api } from "../lib/api";
import type { AttemptSummary, HomeOverview, SetSummary } from "../lib/types";

vi.mock("../lib/api", () => ({
  api: { listSets: vi.fn(), getHomeOverview: vi.fn(), listMistakes: vi.fn(), listRecords: vi.fn() },
}));

const set: SetSummary = {
  id: 1, title: "测试卷", subtitle: "", year: null, duration_minutes: 120, source: "", audio_file: null,
  description: "", question_count: 2, section_count: 1, total_points: 5, last_attempt_at: null, tags: [], folder_id: null,
};
const draft: AttemptSummary = {
  id: 10, set_id: 1, title: "旧草稿卷", mode: "exam", status: "in_progress", started_at: "2026-12-17 09:00:00",
  finished_at: null, total_score: 0, max_score: 5, question_count: 2, answered_count: 1, pending_count: 0,
  last_saved_at: "2026-12-17 09:05:00",
};
const pending: AttemptSummary = {
  id: 11, set_id: 1, title: "旧待评卷", mode: "exam", status: "submitted", started_at: "2026-12-17 08:00:00",
  finished_at: "2026-12-17 08:30:00", total_score: 2, max_score: 5, question_count: 2, answered_count: 2, pending_count: 1,
  last_saved_at: "2026-12-17 08:30:00",
};
const done: AttemptSummary = {
  id: 12, set_id: 1, title: "最近完成卷", mode: "exam", status: "submitted", started_at: "2026-12-17 07:00:00",
  finished_at: "2026-12-17 07:20:00", total_score: 5, max_score: 5, question_count: 2, answered_count: 2, pending_count: 0,
  last_saved_at: "2026-12-17 07:20:00",
};

describe("首页待办", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.listSets).mockResolvedValue([set]);
    vi.mocked(api.listMistakes).mockResolvedValue([]);
    vi.mocked(api.getHomeOverview).mockResolvedValue({
      in_progress_count: 1, pending_attempt_count: 1, pending_question_count: 1,
      drafts: [draft], pending_attempts: [pending], recent_done: [done],
    } satisfies HomeOverview);
  });
  afterEach(cleanup);

  it("直接使用后端按状态统计的旧草稿与待评，不扫描最近记录", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter><HomePage /></MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByText("1 份草稿")).toBeTruthy();
    expect(screen.getAllByText("旧草稿卷").length).toBeGreaterThan(0);
    expect(screen.getAllByText("旧待评卷").length).toBeGreaterThan(0);
    expect(screen.getByText("最近完成卷")).toBeTruthy();
    expect(api.getHomeOverview).toHaveBeenCalledTimes(1);
    expect(api.listRecords).not.toHaveBeenCalled();
  });
});
