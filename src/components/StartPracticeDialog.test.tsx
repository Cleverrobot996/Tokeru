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
    listDrafts: vi.fn(),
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
  time_limit: 120, timer_deadline_ms: null, zero_count: 0,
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
    vi.mocked(api.listDrafts).mockResolvedValue([]);
  });
  afterEach(cleanup);

  it("有草稿时按自定义 900 分钟走重新开始，不再先新建再删除旧草稿", async () => {
    vi.mocked(api.restartAttempt).mockResolvedValue(99);
    const { onStarted } = renderDialog();
    await screen.findByText("本卷建议 120 分钟");
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
    expect(screen.getByText("将清除这次练习的 1 道作答，重新开始后无法恢复。")).toBeTruthy();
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
    expect(onStarted).not.toHaveBeenCalled();
    expect((await screen.findAllByRole("alert")).some((el) => el.textContent?.includes("开始失败"))).toBe(true);
    expect(screen.getByRole("button", { name: /清除并重新开始/ })).toHaveProperty("disabled", false);
  });

  it("自定义分钟保留原始输入，1.5、负数和 1441 原位报错并禁用开始", async () => {
    vi.mocked(api.createAttempt).mockResolvedValue(100);
    renderDialog({ draft: null });
    await screen.findByText("本卷建议 120 分钟");
    fireEvent.click(screen.getByRole("button", { name: "自定义" }));
    const input = screen.getByLabelText("自定义分钟数") as HTMLInputElement;
    for (const bad of ["1.5", "-5", "1441"]) {
      fireEvent.change(input, { target: { value: bad } });
      expect(input.value).toBe(bad);
      expect(screen.getByRole("alert").textContent).toContain("整数");
      expect(screen.getByRole("button", { name: /开始练习/ })).toHaveProperty("disabled", true);
    }
    fireEvent.change(input, { target: { value: "1" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: /开始练习/ })).toHaveProperty("disabled", false);
    fireEvent.click(screen.getByRole("button", { name: /开始练习/ }));
    await waitFor(() => expect(api.createAttempt).toHaveBeenCalledWith({ setId: 5, mode: "exam", title: "测试卷", timeLimit: 1 }));
  });

  it("普通开练发现同卷草稿时先给继续或另开，另开时说明采用当前题库版本", async () => {
    vi.mocked(api.listDrafts).mockResolvedValue([draft, { ...draft, id: 10, question_count: 5, started_at: "2026-12-18 09:00:00" }]);
    vi.mocked(api.createAttempt).mockResolvedValue(101);
    renderDialog({ draft: null });
    await screen.findAllByText("继续已有练习");
    expect(screen.getAllByText(/开始于/).length).toBe(2);
    expect(screen.getByText("3 题")).toBeTruthy();
    expect(screen.getByText("5 题")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "另开一次" }));
    expect(await screen.findByText("另开一次将采用当前题库版本，并新建一份练习。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /开始练习/ }));
    await waitFor(() => expect(api.listDrafts).toHaveBeenCalledWith({ setId: 5, mode: "exam" }));
    expect(api.createAttempt).toHaveBeenCalledWith({ setId: 5, mode: "exam", title: "测试卷", timeLimit: 120 });
  });

  it("查找进度失败时显示重试并保持弹窗打开", async () => {
    vi.mocked(api.listDrafts).mockRejectedValue(new Error("读取失败"));
    renderDialog({ draft: null });
    expect(await screen.findByText(/读取未完成练习失败/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /重试/ })).toBeTruthy();
    expect(api.createAttempt).not.toHaveBeenCalled();
  });
});