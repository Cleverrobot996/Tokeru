// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { toast } from "sonner";
import StartPracticeDialog from "./StartPracticeDialog";
import { api } from "../lib/api";
import type { AppSettings, AttemptSummary } from "../lib/types";

vi.mock("../lib/api", () => ({
  api: {
    getSettings: vi.fn(),
    createAttempt: vi.fn(),
    restartAttempt: vi.fn(),
    deleteAttempt: vi.fn(),
  },
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), message: vi.fn() },
}));

const settings = { default_timer: 30, timer_presets: [30, 60], theme: "system", has_api_key: false } as AppSettings;
const set = { id: 5, title: "测试卷", duration_minutes: 120, question_count: 3, total_points: 10 };
const draft: AttemptSummary = {
  id: 9, set_id: 5, title: "测试卷", mode: "exam", status: "in_progress",
  started_at: "2026-12-17 10:00:00", finished_at: null, total_score: 0, max_score: 10,
  question_count: 3, answered_count: 1, pending_count: 0, last_saved_at: "2026-12-17 10:01:00",
};

function renderDialog(props: Partial<Parameters<typeof StartPracticeDialog>[0]> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onStarted = vi.fn();
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <StartPracticeDialog open set={set} draft={draft} onStarted={onStarted} onClose={onClose} {...props} />
    </QueryClientProvider>,
  );
  return { onStarted, onClose };
}

describe("开始练习弹窗", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getSettings).mockResolvedValue(settings);
  });
  afterEach(cleanup);

  it("有草稿时按自定义 900 分钟走重新开始，不再先新建再删除旧草稿", async () => {
    vi.mocked(api.restartAttempt).mockResolvedValue(99);
    const { onStarted } = renderDialog();
    await screen.findByText("本卷建议 120 分钟");
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    fireEvent.click(screen.getByRole("button", { name: "自定义" }));
    fireEvent.change(screen.getByLabelText("自定义分钟数"), { target: { value: "900" } });
    fireEvent.click(screen.getByRole("button", { name: /清除并重新开始/ }));
    await waitFor(() => expect(api.restartAttempt).toHaveBeenCalledWith({ attemptId: 9, setId: 5, title: "测试卷", timeLimit: 900 }));
    expect(api.createAttempt).not.toHaveBeenCalled();
    expect(api.deleteAttempt).not.toHaveBeenCalled();
    expect(onStarted).toHaveBeenCalledWith(99);
  });

  it("重新开始失败时提示错误、保留旧草稿且不进入新练习", async () => {
    vi.mocked(api.restartAttempt).mockRejectedValue(new Error("clearing failed"));
    const { onStarted } = renderDialog();
    await screen.findByText("本卷建议 120 分钟");
    fireEvent.click(screen.getByRole("button", { name: /清除并重新开始/ }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("开始失败：clearing failed"));
    expect(api.restartAttempt).toHaveBeenCalledWith({ attemptId: 9, setId: 5, title: "测试卷", timeLimit: 120 });
    expect(api.createAttempt).not.toHaveBeenCalled();
    expect(api.deleteAttempt).not.toHaveBeenCalled();
    expect(onStarted).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /清除并重新开始/ })).toHaveProperty("disabled", false);
  });
});
